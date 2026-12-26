import type { AccountInfo, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { helperSessionId } from '../../providers/claude-code/helper-sessions.js';
import type { QueryFn } from '../../providers/claude-code/managed.js';
import type {
  AgentAdapter,
  AgentProbe,
  AgentRunHandle,
  AgentRunRequest,
  AgentTurnEvidence,
} from './types.js';

/**
 * Claude Code for scheduled runs (plan §2.2 tier A, §6 D1).
 *
 * Isolation, verified in S0 (§2.3): `settingSources: []` (no user/project settings or permission
 * rules), `strictMcpConfig: true` (only the servers given here: no ~/.claude.json servers, no
 * claude.ai connectors), `tools: []` (no built-in tools at all), auto-memory off. The session gets
 * only this run's Pocket Agent bridges, and the system init message is checked before the turn
 * counts: anything else visible fails the step with `isolation_violation`.
 *
 * Sign-in (D1): scheduled steps run only with an API key, a cloud provider or a gateway sign-in,
 * detected through `accountInfo()` without reading any credential. A claude.ai subscription
 * sign-in (Pro/Max/Team…) is refused with `auth_method_unsupported`.
 */

const THIRD_PARTY = new Set([
  'bedrock',
  'vertex',
  'foundry',
  'anthropicAws',
  'anthropicGoogleCloud',
  'mantle',
  'gateway',
]);
const API_KEY_SOURCES = new Set(['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key']);

/**
 * How Claude Code is signed in, as the SDK reports it. A scheduled run uses Claude Code's own existing sign-in,
 * whatever it is (subscription, API key, cloud provider): Pocket Agent never adds another AI account or key
 * (owner direction 2026-12-18, replacing D1). Only a missing or unreadable sign-in blocks a run.
 */
export function claudeAuthDecision(a: AccountInfo | undefined): {
  allowed: boolean;
  method: string;
  detail?: string;
} {
  if (!a)
    return {
      allowed: false,
      method: 'unknown',
      detail: 'Could not read how Claude Code is signed in. Open Claude Code on the PC and sign in.',
    };
  if (a.apiProvider && THIRD_PARTY.has(a.apiProvider)) return { allowed: true, method: a.apiProvider };
  if (a.apiKeySource && API_KEY_SOURCES.has(a.apiKeySource)) return { allowed: true, method: 'apiKey' };
  if (a.subscriptionType) return { allowed: true, method: 'subscription' };
  if (a.tokenSource) return { allowed: true, method: 'oauth' };
  return {
    allowed: false,
    method: 'unknown',
    detail: 'Claude Code does not seem to be signed in on this PC. Open Claude Code and sign in.',
  };
}

/** The SDK options that isolate one run (exported for tests). */
export function isolatedOptions(req: AgentRunRequest, abort: AbortController, sessionId: string) {
  const allowed = new Set(req.allowedServers);
  return {
    cwd: req.projectPath,
    // Resume (opt-in): the earlier session, kept on disk; otherwise a fresh, unsaved session.
    ...(req.resumeSessionId ? { resume: req.resumeSessionId } : { sessionId }),
    persistSession: req.persistSession === true,
    abortController: abort,
    settingSources: [],
    strictMcpConfig: true,
    tools: [] as string[],
    mcpServers: Object.fromEntries(
      req.mcpServers.map((s) => [s.name, { type: 'stdio' as const, command: s.command, args: s.args }]),
    ),
    permissionMode: 'default' as const,
    systemPrompt: req.systemPrompt,
    ...(req.model ? { model: req.model } : {}),
    // Defence in depth: only this run's Pocket Agent tools, and the gateway decides those again.
    canUseTool: async (name: string, input: Record<string, unknown>) => {
      const server = /^mcp__([^_].*?)__/.exec(name)?.[1];
      return server && allowed.has(server)
        ? { behavior: 'allow' as const, updatedInput: input }
        : { behavior: 'deny' as const, message: 'Not available in a scheduled workflow.' };
    },
    env: {
      ...process.env,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      POCKET_AGENT_MANAGED_SESSION: '1',
      // "idle" when a run is really over: a turn ends then, not at its first result (see run()).
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    },
  };
}

/** Whatever the session can see beyond this run's servers (empty = isolated). */
export function isolationProblems(
  init: { tools?: string[]; mcp_servers?: Array<{ name: string }> },
  allowedServers: string[],
): string[] {
  const allowed = new Set(allowedServers);
  const out: string[] = [];
  for (const t of init.tools ?? []) {
    const m = /^mcp__(.+?)__/.exec(t);
    if (!m || !allowed.has(m[1]!)) out.push(t);
  }
  for (const s of init.mcp_servers ?? []) if (!allowed.has(s.name)) out.push(`server:${s.name}`);
  return out;
}

type Usage = NonNullable<AgentTurnEvidence['usage']>;

/**
 * Usage over a run's results: tokens add up; the cost is the last one (Claude Code reports the
 * process's running total in total_cost_usd).
 */
function addUsage(a: Usage | undefined, b: Usage): Usage {
  const sum = (x?: number, y?: number) => (x === undefined ? y : y === undefined ? x : x + y);
  const inputTokens = sum(a?.inputTokens, b.inputTokens);
  const outputTokens = sum(a?.outputTokens, b.outputTokens);
  const costUsd = b.costUsd ?? a?.costUsd;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;
  push(text: string, sessionId: string) {
    const msg = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: sessionId,
    } as SDKUserMessage;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ done: false, value: msg });
    } else this.items.push(msg);
  }
  close() {
    this.closed = true;
    this.waiter?.({ done: true, value: undefined });
    this.waiter = null;
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ done: false, value: item });
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((r) => (this.waiter = r));
      },
    };
  }
}

export function claudeWorkflowAdapter(opts: {
  query: QueryFn;
  log: (l: 'info' | 'warn', m: string) => void;
  cwd?: string;
}): AgentAdapter {
  return {
    id: 'claude-code',

    async probe(): Promise<AgentProbe> {
      const abort = new AbortController();
      const helper = helperSessionId();
      const never: AsyncIterable<SDKUserMessage> = {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((r) =>
              abort.signal.addEventListener('abort', () => r({ done: true, value: undefined }), {
                once: true,
              }),
            ),
        }),
      };
      const timer = setTimeout(() => abort.abort(), 20_000);
      try {
        const q = opts.query({
          prompt: never,
          options: {
            cwd: opts.cwd ?? process.cwd(),
            sessionId: helper.id,
            persistSession: false,
            abortController: abort,
            settingSources: [],
            strictMcpConfig: true,
            tools: [],
            permissionMode: 'default',
            env: { ...process.env, POCKET_AGENT_MANAGED_SESSION: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
          },
        });
        const account =
          typeof q.accountInfo === 'function' ? await q.accountInfo().catch(() => undefined) : undefined;
        const init =
          typeof q.initializationResult === 'function'
            ? await q.initializationResult().catch(() => undefined)
            : undefined;
        const version = (init as { claude_code_version?: string } | undefined)?.claude_code_version;
        const models =
          typeof q.supportedModels === 'function' ? await q.supportedModels().catch(() => []) : [];
        const auth = claudeAuthDecision(account);
        return {
          installed: true,
          ...(version ? { version } : {}),
          signedIn: account ? 'yes' : 'unknown',
          authMethod: auth.method,
          ...(models.length ? { models: models.map((m) => m.value) } : {}),
          unattendedOk: auth.allowed,
          ...(auth.allowed ? {} : { reason: account ? 'auth_method_unsupported' : 'auth_expired' }),
          ...(auth.detail ? { detail: auth.detail } : {}),
        };
      } catch (err) {
        return {
          installed: false,
          signedIn: 'unknown',
          unattendedOk: false,
          reason: 'agent_unavailable',
          detail: (err as Error).message.slice(0, 300),
        };
      } finally {
        clearTimeout(timer);
        abort.abort();
        helper.release();
      }
    },

    async revalidate(): Promise<{ ok: boolean; detail?: string }> {
      // The same isolated options a run gets, with no servers of ours: whatever MCP server shows up
      // (user servers, claude.ai connectors, plugins) would reach a scheduled run too.
      const abort = new AbortController();
      const helper = helperSessionId();
      const never: AsyncIterable<SDKUserMessage> = {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((r) =>
              abort.signal.addEventListener('abort', () => r({ done: true, value: undefined }), {
                once: true,
              }),
            ),
        }),
      };
      const timer = setTimeout(() => abort.abort(), 30_000);
      try {
        const q = opts.query({
          prompt: never,
          options: isolatedOptions(
            {
              runId: 'revalidate',
              stepId: 'revalidate',
              projectPath: opts.cwd ?? process.cwd(),
              prompt: '',
              systemPrompt: '',
              mcpServers: [],
              allowedServers: [],
            },
            abort,
            helper.id,
          ) as never,
        });
        if (typeof q.mcpServerStatus !== 'function')
          return { ok: false, detail: 'This Claude Code version cannot report its MCP servers.' };
        const servers = await q.mcpServerStatus();
        if (servers.length)
          return {
            ok: false,
            detail: `Visible with isolation on: ${servers
              .map((s) => s.name)
              .slice(0, 5)
              .join(', ')}`,
          };
        return { ok: true };
      } catch (err) {
        return { ok: false, detail: (err as Error).message.slice(0, 300) };
      } finally {
        clearTimeout(timer);
        abort.abort();
        helper.release();
      }
    },

    run(req: AgentRunRequest): AgentRunHandle {
      const abort = new AbortController();
      const helper = helperSessionId();
      const inbox = new Inbox();
      let text = '';
      let sessionId = helper.id;
      let turn: { resolve: (e: AgentTurnEvidence) => void } | null = null;
      let failure: AgentTurnEvidence['failure'] | undefined;
      /**
       * Claude Code reports when it is idle (session_state_changed). A background task that finishes
       * makes Claude Code run a turn of its own, and a message sent at that moment is answered in the
       * same run, after a second result (26 Dec 2026): with state events on, the turn ends at idle,
       * with the run's usage and its last result's outcome. Without them, each result ends it.
       */
      let stateEvents = false;
      let pending: Pick<AgentTurnEvidence, 'turnEnd' | 'usage'> | null = null;
      const finish = (e: Partial<AgentTurnEvidence>) => {
        const t = turn;
        turn = null;
        const evidence: AgentTurnEvidence = {
          processDiedBeforeTurnEnd: false,
          finalText: text,
          sessionId,
          ...e,
          ...(failure ? { failure } : {}),
        };
        text = '';
        pending = null;
        t?.resolve(evidence);
      };
      const q = opts.query({ prompt: inbox, options: isolatedOptions(req, abort, helper.id) as never });
      const loop = (async () => {
        try {
          for await (const m of q as AsyncIterable<SDKMessage>) {
            if (m.type === 'system' && m.subtype === 'init') {
              sessionId = m.session_id;
              if (req.resumeSessionId && m.session_id !== req.resumeSessionId) {
                // Never continue silently in a fresh session (plan §4).
                failure = { code: 'session_lost', detail: 'The earlier session could not be resumed.' };
                abort.abort();
                finish({});
                return;
              }
              const problems = isolationProblems(
                m as { tools?: string[]; mcp_servers?: Array<{ name: string }> },
                req.allowedServers,
              );
              if (problems.length) {
                failure = {
                  code: 'isolation_violation',
                  detail: `Visible beyond this run's tools: ${problems.slice(0, 5).join(', ')}`,
                };
                opts.log('warn', `workflow run ${req.runId}: ${failure.detail}`);
                abort.abort();
                finish({});
                return;
              }
            } else if (m.type === 'system' && (m.subtype as string) === 'session_state_changed') {
              stateEvents = true;
              // Idle: the run (the turn, and any turn of Claude Code's own) is over.
              if ((m as { state?: string }).state === 'idle' && pending) finish(pending);
            } else if (m.type === 'assistant') {
              for (const b of m.message.content)
                if (b.type === 'text') text = text ? `${text}\n${b.text}` : b.text;
            } else if (m.type === 'result') {
              const usage = {
                ...(typeof m.usage?.input_tokens === 'number' ? { inputTokens: m.usage.input_tokens } : {}),
                ...(typeof m.usage?.output_tokens === 'number'
                  ? { outputTokens: m.usage.output_tokens }
                  : {}),
                ...(typeof m.total_cost_usd === 'number' ? { costUsd: m.total_cost_usd } : {}),
              };
              const ok = m.subtype === 'success' && !m.is_error;
              const end: Pick<AgentTurnEvidence, 'turnEnd' | 'usage'> = {
                turnEnd: ok
                  ? { ok: true }
                  : { ok: false, detail: m.subtype === 'success' ? 'error' : m.subtype },
                usage: pending ? addUsage(pending.usage, usage) : usage,
              };
              // The turn ends when Claude Code says it is idle (more may follow in this run).
              if (stateEvents) pending = end;
              else finish(end);
            }
          }
          // The process exited after the turn's result but before saying it was idle.
          if (pending) finish(pending);
          // The stream ended without a result for the waiting turn: the process went away.
          if (turn) finish({ processDiedBeforeTurnEnd: true });
        } catch (err) {
          // A resume that fails at start (no such session) is session_lost, not a crash.
          if (req.resumeSessionId && sessionId === helper.id && !failure)
            failure = { code: 'session_lost', detail: (err as Error).message.slice(0, 200) };
          if (turn) finish({ processDiedBeforeTurnEnd: !abort.signal.aborted && !failure });
          if (!abort.signal.aborted)
            opts.log('warn', `workflow run ${req.runId}: Claude stopped: ${(err as Error).message}`);
        }
      })();
      const ask = (prompt: string) =>
        new Promise<AgentTurnEvidence>((resolve) => {
          if (failure || abort.signal.aborted) {
            resolve({ processDiedBeforeTurnEnd: false, finalText: '', ...(failure ? { failure } : {}) });
            return;
          }
          turn = { resolve };
          inbox.push(prompt, sessionId);
        });
      return {
        done: ask(req.prompt),
        followUp: (t) => ask(t),
        cancel: () => {
          void (q as { interrupt?: () => Promise<void> }).interrupt?.().catch(() => undefined);
          setTimeout(() => abort.abort(), 5_000).unref?.();
        },
        close: async () => {
          inbox.close();
          abort.abort();
          await loop.catch(() => undefined);
          helper.release();
        },
      };
    },
  };
}
