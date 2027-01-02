import { APPROVAL_WAIT_MS, CLAUDE_CODE_CAPABILITIES } from '@pocket-agent/protocol';
import type { ApprovalBroker } from '../../approvals.js';
import type { ApprovalAsks } from '../../approval-journal.js';
import { answeredQuestionInput } from '../../approvals.js';
import { appSystemPrompt } from './app-context.js';
import type { TurnEffort, TurnMode } from '@pocket-agent/protocol';
import { messageContent, type LocalFile } from '../../attachments.js';
import type { CanUseTool, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pidAlive } from '../../session-host/protocol.js';
import path from 'node:path';
import { truncate, truncateMessage, type SessionRegistry } from '../../sessions/registry.js';
import type { CommandAck } from './instructions.js';
import { summarizeToolInput, summarizeToolOutput } from './summarize.js';
import { describeRules, sessionRules } from './session-rules.js';
import { reportTurnUsage } from '../../sessions/turn-usage.js';
import { SdkTurnTokens } from './turn-tokens.js';
import { shellOwnerEnv } from '../../shell-owner-env.js';
import { HostedProcess, IncompatibleHostError, type HostConnection } from '../../session-host/client.js';
import type { HostInfo, HostSpec } from '../../session-host/protocol.js';
import {
  claudeServers,
  isClaudeBridgeTool,
  type AgentIntegrations,
  type ChatServers,
} from '../../integrations/agent-servers.js';

export type QueryFn = (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

/** Message shown to Claude when remote approval is turned off on the PC. */
export const NO_APPROVAL_CHANNEL =
  'Pocket Agent denied this action: remote approval is turned off on this PC, and Pocket Agent never approves ' +
  'actions on its own. Continue without it, or ask the user to run this step themselves.';

/** Message shown to Claude when nobody decided in time. */
export const NO_DECISION_IN_TIME =
  'Pocket Agent denied this action: nobody approved it in time. Continue without it, or ask again later.';

export interface ManagedApprovalOptions {
  broker: ApprovalBroker;
  /** PC owner allowed remote approval (`pocket-agent approvals enable`). */
  enabled: () => boolean;
  waitMs?: number;
  /** The runtime is letting go of its chats (a restart with session hosts). */
  detaching?: () => boolean;
  /** When a request was first asked (kept across restarts); see ApprovalAsks. */
  asks?: Pick<ApprovalAsks, 'firstAsked' | 'done'>;
}

const hostPidAlive = (info: HostInfo) => pidAlive(info.pid);

/** Session hosts for Claude Code chats (Phase 4c): Claude Code runs in a host outside the runtime. */
export interface ClaudeHosts {
  /** The chat's host: the running one, or a new one running this command. */
  connect: (name: string, spec: HostSpec, env: NodeJS.ProcessEnv) => Promise<HostConnection>;
  /** The chat's host if it is running (never starts one). */
  existing: (name: string) => Promise<HostConnection | null>;
  /** Hosts that ran before this runtime (to pick up chats missing from the saved state). */
  list: () => HostInfo[];
  /** Whether a host's process still runs (it may not answer in time on a PC short of memory). */
  alive?: (info: HostInfo) => boolean;
  stateFile: string;
}

/** What a Claude Code chat needs to be taken over by the next runtime. */
interface SavedChat {
  id: string;
  projectPath: string;
  model?: string;
  effort?: TurnEffort;
  permissionMode?: TurnMode;
  turnActive: boolean;
  commandId?: string;
  app?: boolean;
  mcp?: ChatServers | null;
  stateEvents?: boolean;
}

export const claudeHostName = (id: string) => `claude-${id}`;

/** Told in a chat when its session host had to drop updates (memory and disk limits reached). */
export const GAP_NOTE =
  "Some updates from this chat could not be kept while Pocket Agent was away (the PC ran out of room for them). The chat goes on; what is missing is in the agent's own history on the PC.";

interface Instruction {
  text: string;
  /** The command it came from (absent for local `pocket-agent run`). */
  commandId?: string;
  expiresAt?: number;
  /** Switch the session to this model before running the instruction. */
  model?: string;
  /** And to this permission mode (never "bypass"). */
  permissionMode?: TurnMode;
  /** Files sent with the message. */
  files?: LocalFile[];
}

interface Managed {
  inbox: Instruction[];
  /** The instruction Claude is working on now (one turn at a time). */
  current: Instruction | null;
  turnActive: boolean;
  wake: (() => void) | null;
  closed: boolean;
  interrupted: boolean;
  abort: AbortController;
  query: Query | null;
  /** Pocket Agent integration bridges this chat was given (MCP servers pa_<id>). */
  mcp?: ChatServers | null;
  toolNames: Map<string, string>;
  /** Each turn's tokens (main agent, sub-agents and side calls), counted once. */
  tokens: SdkTurnTokens;
  /** Claude Code in a session host (Phase 4c). */
  proc?: HostedProcess;
  projectPath?: string;
  model?: string;
  effort?: TurnEffort;
  permissionMode?: TurnMode;
  /** Started from the app (the app's system prompt). */
  app?: boolean;
  /**
   * Claude Code reports when it is idle (session_state_changed): a turn ends then, not at its first
   * result. A background task that finishes makes Claude Code run a turn of its own, and a message
   * sent at that moment is answered in the same run, after a second result (26 Dec 2026).
   */
  stateEvents?: boolean;
  /** How the run ends, from its last result (applied when Claude Code is idle). */
  outcome?: TurnOutcome;
}

type TurnOutcome = { kind: 'completed' } | { kind: 'interrupted' } | { kind: 'failed'; subtype: string };

/**
 * Sessions Pocket Agent starts itself with the Claude Agent SDK: full control (instructions at any
 * time, interrupt, stop), and their events come from the SDK stream rather than hooks.
 * Claude Code's own settings (user/project/local) still apply — permission rules included.
 *
 * One instruction per turn: an instruction sent while Claude is idle starts a turn at once; one sent
 * mid-turn waits for that turn to finish (or for an interrupt). That keeps "this instruction
 * completed" meaningful.
 */
/**
 * Permission gate for turns Pocket Agent runs through the SDK (managed sessions and woken idle
 * sessions). Claude Code's own permission rules apply first; anything that would ask goes to
 * Pocket Agent only if the PC owner enabled remote approval — otherwise it is denied, never allowed.
 */
export function approvalGate(
  registry: SessionRegistry,
  id: string,
  approvals: ManagedApprovalOptions | undefined,
  now: () => number,
): CanUseTool {
  return async (toolName, toolInput, { toolUseID, signal, suggestions }) => {
    const inputSummary = summarizeToolInput(toolName, toolInput);
    // What "Allow for this session" may add (narrow, session-only), and its words for the phone.
    const rules = sessionRules(suggestions);
    const remember = describeRules(rules);
    const remote = !!approvals?.enabled();
    const waitMs = approvals?.waitMs ?? APPROVAL_WAIT_MS.managed;
    // Keyed by Claude's own request id: asked again after a restart (session hosts), it is the
    // same request, so the phone gets it once.
    const key = `perm:${id}:${toolUseID}`;
    // Asked again after a restart: the same request keeps its first deadline. Expired meanwhile:
    // denied now, never asked on the phone a second time.
    const firstAt = remote ? (approvals?.asks?.firstAsked(key) ?? now()) : now();
    const left = firstAt + waitMs - now();
    if (remote && left <= 0) {
      registry.withEventKey(`${key}:resolved`, () =>
        registry.event(id, 'agent.permission.resolved', { requestId: toolUseID, outcome: 'timeout' }),
      );
      approvals?.asks?.done(key);
      return { behavior: 'deny', message: NO_DECISION_IN_TIME };
    }
    registry.withEventKey(`${key}:asked`, () => {
      registry.event(id, 'agent.permission.requested', {
        toolUseId: toolUseID,
        toolName,
        input: inputSummary,
        requestId: toolUseID,
        ...(remote ? { awaitingRemote: true, expiresAt: new Date(firstAt + waitMs).toISOString() } : {}),
        ...(remote && remember ? { remember } : {}),
      });
    });
    if (!remote) {
      // No approval channel: deny, never allow.
      registry.withEventKey(`${key}:resolved`, () =>
        registry.event(id, 'agent.permission.resolved', { requestId: toolUseID, outcome: 'auto_denied' }),
      );
      return { behavior: 'deny', message: NO_APPROVAL_CHANNEL };
    }
    registry.setStatus(id, 'WaitingForPermission');
    const broker = approvals!.broker;
    const onAbort = () => broker.cancel(toolUseID); // interrupted / stopped
    signal.addEventListener('abort', onAbort, { once: true });
    const decision = await broker.wait(toolUseID, left);
    // The runtime is letting go (a restart): Claude Code keeps waiting in its host, and the next
    // runtime asks again. Nothing is answered from here.
    if (approvals?.detaching?.()) return new Promise<never>(() => undefined);
    signal.removeEventListener('abort', onAbort);
    approvals?.asks?.done(key);
    if (!decision) {
      const outcome = signal.aborted ? 'cancelled' : 'timeout';
      registry.withEventKey(`${key}:resolved`, () =>
        registry.event(id, 'agent.permission.resolved', { requestId: toolUseID, outcome }),
      );
      return { behavior: 'deny', message: NO_DECISION_IN_TIME };
    }
    registry.withEventKey(`${key}:resolved`, () =>
      registry.event(id, 'agent.permission.resolved', { requestId: toolUseID, outcome: 'remote' }),
    );
    registry.setStatus(id, 'Running');
    if (decision.behavior !== 'allow') return { behavior: 'deny', message: decision.message };
    // Exactly what Claude asked for: the input is passed back unchanged, never modified. The one
    // exception is Claude's own question to the user, which gets the user's answers added.
    const answered = answeredQuestionInput(toolName, toolInput, decision.answers);
    return {
      behavior: 'allow',
      updatedInput: answered ?? toolInput,
      ...(decision.remember && rules.length ? { updatedPermissions: rules } : {}),
    };
  };
}

/** Reports Claude's text and tool calls/results from an SDK stream as session events. */
export function reportSdkMessage(
  registry: SessionRegistry,
  id: string,
  toolNames: Map<string, string>,
  msg: SDKMessage,
): void {
  // Claude's words as they are written (includePartialMessages): the reply's draft for the app.
  // A sub-agent's are left out: its work shows in its own view.
  if (msg.type === 'stream_event') {
    if (msg.parent_tool_use_id) return;
    const e = msg.event;
    if (e.type === 'message_start' || (e.type === 'content_block_start' && e.content_block.type === 'text'))
      registry.resetDraft(id);
    else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta')
      registry.appendDraft(id, e.delta.text);
    return;
  }
  if (msg.type === 'assistant') {
    for (const block of msg.message.content) {
      if (block.type === 'text' && block.text.trim()) {
        registry.event(id, 'agent.output', { role: 'assistant', text: truncateMessage(block.text) });
      } else if (block.type === 'tool_use') {
        toolNames.set(block.id, block.name);
        registry.event(id, 'agent.tool.started', {
          toolUseId: block.id,
          toolName: block.name,
          input: summarizeToolInput(block.name, block.input),
        });
      }
    }
    return;
  }
  if (msg.type !== 'user') return;
  const content = msg.message.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (typeof block !== 'object' || block.type !== 'tool_result') continue;
    const toolName = toolNames.get(block.tool_use_id) ?? 'unknown';
    const text =
      typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? block.content.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : '')).join('\n')
          : '';
    const base = { toolUseId: block.tool_use_id, toolName, input: '{}' };
    if (block.is_error) {
      registry.event(id, 'agent.tool.failed', { ...base, error: truncate(text || 'Tool failed', 2000) });
    } else {
      // The user's answers to Claude's question come as the structured result (shown in the chat).
      const structured = (msg as { tool_use_result?: unknown }).tool_use_result;
      registry.event(id, 'agent.tool.completed', {
        ...base,
        output: summarizeToolOutput(
          toolName,
          toolName === 'AskUserQuestion' && structured && typeof structured === 'object'
            ? structured
            : { stdout: text },
        ),
      });
    }
  }
}

export class ManagedSessions {
  private readonly sessions = new Map<string, Managed>();
  /** Session hosts (null: Claude Code runs as the SDK's own child, as before). */
  hosts: ClaudeHosts | null = null;
  /** Letting go of the chats (a restart): they go on in their hosts. */
  private detaching = false;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly query: QueryFn,
    private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => undefined,
    private readonly ack: CommandAck = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly approvals?: ManagedApprovalOptions,
  ) {}

  /** Managed capabilities: remote approval only if the PC owner enabled it. */
  capabilities() {
    return { ...CLAUDE_CODE_CAPABILITIES.managed, remoteApproval: this.approvals?.enabled() ?? false };
  }

  /** Re-announces managed sessions after the PC's policy changed. */
  refreshCapabilities(): void {
    for (const t of this.registry.live()) {
      // Claude Code's own chats only (another agent's chats keep theirs).
      if (t.mode === 'managed' && t.provider === 'claude-code')
        this.registry.announce({ ...t, capabilities: this.capabilities() }, 'managed');
    }
  }

  /** Where files sent with messages are saved: readable by sessions started here. */
  filesRoot: string | undefined;

  /** This PC's MCP integrations, given to each chat as stdio bridges (none: no integrations). */
  integrations: AgentIntegrations | null = null;

  isManaged = (id: string) => this.sessions.has(id);

  ids(): string[] {
    return [...this.sessions.keys()];
  }

  /** Starts a session. The first instruction may carry the session.start command id. */
  async start(input: {
    projectPath: string;
    prompt: string;
    model?: string;
    permissionMode?: TurnMode;
    effort?: TurnEffort;
    commandId?: string;
    /** Continue this ended session (same id, full history) instead of starting a new one. */
    resumeSessionId?: string;
    /** Files sent with the first message. */
    files?: LocalFile[];
  }): Promise<string> {
    const projectPath = path.resolve(input.projectPath);
    const st = await stat(projectPath).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`Not a directory: ${projectPath}`);

    // We choose the id up front so hooks and discovery recognise it as managed immediately.
    const id = input.resumeSessionId ?? randomUUID();
    if (this.sessions.has(id)) throw new Error('session_running');
    const m: Managed = {
      inbox: [],
      current: null,
      turnActive: false,
      wake: null,
      closed: false,
      interrupted: false,
      abort: new AbortController(),
      query: null,
      toolNames: new Map(),
      tokens: new SdkTurnTokens(id, !!input.resumeSessionId),
    };
    this.sessions.set(id, m);

    this.registry.announce(
      {
        externalSessionId: id,
        provider: 'claude-code',
        mode: 'managed',
        projectPath,
        status: 'Starting',
        capabilities: this.capabilities(),
        metadata: {
          entrypoint: 'pocket-agent',
          ...(input.resumeSessionId ? { startSource: 'resume' } : {}),
          ...(input.model ? { model: input.model } : {}),
        },
      },
      'managed',
    );

    m.mcp = this.integrations?.forChat('claude-code', id) ?? null;
    m.projectPath = projectPath;
    if (input.model) m.model = input.model;
    if (input.effort) m.effort = input.effort;
    if (input.permissionMode) m.permissionMode = input.permissionMode;
    m.app = !!input.commandId;
    m.query = this.query({
      prompt: this.messages(id, m),
      options: this.options(id, m, input.resumeSessionId ? 'resume' : 'new', null),
    });

    // The session.start command is already reported Executing by the caller (with the new id).
    this.enqueue(
      id,
      m,
      {
        text: input.prompt,
        ...(input.commandId ? { commandId: input.commandId } : {}),
        ...(input.files?.length ? { files: input.files } : {}),
      },
      false,
    );
    void this.consume(id, m, m.query);
    return id;
  }

  /**
   * The SDK options of a chat. `attach`: the chat's Claude Code already runs in its host (it
   * outlived the last runtime): the SDK talks to it as it is, no new process.
   */
  private options(id: string, m: Managed, how: 'new' | 'resume', attach: HostConnection | null): Options {
    const gate = approvalGate(this.registry, id, this.approvals, this.now);
    const servers = m.mcp?.servers ?? [];
    // Only this chat's Pocket Agent bridge tools (mcp__pa_<id>__*) are pre-approved: the gateway
    // asks the user itself for anything that needs it. Every other tool goes through the gate.
    const canUseTool: typeof gate = (toolName, toolInput, opts) =>
      servers.length && isClaudeBridgeTool(toolName, servers)
        ? Promise.resolve({ behavior: 'allow', updatedInput: toolInput })
        : gate(toolName, toolInput, opts);
    const hosts = this.hosts;
    return {
      cwd: m.projectPath!,
      // Resuming keeps the session id and loads its conversation from this PC.
      ...(how === 'resume' ? { resume: id } : { sessionId: id }),
      canUseTool,
      permissionMode: m.permissionMode ?? 'default',
      abortController: m.abort,
      // Claude's words as they are written, shown in the app as a draft of the reply.
      includePartialMessages: true,
      ...(m.model ? { model: m.model } : {}),
      ...(m.effort ? { effort: m.effort } : {}),
      ...(this.filesRoot ? { additionalDirectories: [this.filesRoot] } : {}),
      ...(servers.length ? { mcpServers: claudeServers(servers) } : {}),
      // Tests: another Claude Code (a stand-in speaking the same protocol).
      ...(process.env['POCKET_AGENT_CLAUDE_PATH']
        ? { pathToClaudeCodeExecutable: process.env['POCKET_AGENT_CLAUDE_PATH'] }
        : {}),
      // Started from the app: Claude is told the user is on their phone, away from this PC.
      ...(m.app ? { systemPrompt: appSystemPrompt } : {}),
      // Lets the hook relay skip this session (its events come from this stream).
      env: {
        ...shellOwnerEnv({ providerId: 'claude-code', sessionId: id }),
        POCKET_AGENT_MANAGED_SESSION: '1',
        // "idle" when a run is really over (see Managed.stateEvents).
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
      },
      ...(hosts
        ? {
            // Claude Code runs in a session host, so it outlives this runtime (Phase 4c).
            spawnClaudeCodeProcess: (o) => {
              const connecting = attach
                ? Promise.resolve(attach)
                : hosts.connect(
                    claudeHostName(id),
                    {
                      kind: 'claude',
                      command: o.command,
                      args: o.args,
                      shell: false,
                      ...(o.cwd ? { cwd: o.cwd } : {}),
                      meta: { provider: 'claude-code', chatId: id, projectPath: m.projectPath! },
                    },
                    o.env as NodeJS.ProcessEnv,
                  );
              const proc = new HostedProcess(connecting, (c) =>
                c.transport.onGap((from, to) =>
                  this.registry.withEventKey(`gap:${id}:${from}-${to}`, () =>
                    this.registry.event(id, 'agent.error', { message: GAP_NOTE }),
                  ),
                ),
              );
              m.proc = proc;
              return proc;
            },
          }
        : {}),
    };
  }

  /** Saves the chats for the next runtime (with session hosts only). */
  private save(): void {
    if (!this.hosts || this.detaching) return;
    const saved: SavedChat[] = [...this.sessions].map(([id, m]) => ({
      id,
      projectPath: m.projectPath ?? '',
      ...(m.model ? { model: m.model } : {}),
      ...(m.effort ? { effort: m.effort } : {}),
      ...(m.permissionMode ? { permissionMode: m.permissionMode } : {}),
      turnActive: m.turnActive,
      ...(m.current?.commandId ? { commandId: m.current.commandId } : {}),
      ...(m.app ? { app: true } : {}),
      ...(m.mcp ? { mcp: m.mcp } : {}),
      ...(m.stateEvents ? { stateEvents: true } : {}),
    }));
    try {
      mkdirSync(path.dirname(this.hosts.stateFile), { recursive: true });
      writeFileSync(`${this.hosts.stateFile}.tmp`, JSON.stringify(saved));
      renameSync(`${this.hosts.stateFile}.tmp`, this.hosts.stateFile);
    } catch (err) {
      this.log('warn', `could not save the Claude Code chats: ${(err as Error).message}`);
    }
  }

  /**
   * After a runtime restart: Claude Code chats whose host is still running are taken over as they
   * are (a running turn finishes, an approval it waits for is asked again). Chats in the saved
   * state, and chats of hosts that ran without one (state lost), are picked up. Returns the chats
   * and the commands still running in them.
   */
  /**
   * Chats whose session host still runs, claimed before anything else looks at this PC's sessions
   * (from the hosts' info files and the saved state: no pipe, no waiting). A claimed chat counts as
   * this PC's own (isOwned) while it is being picked up, however slow that is: a process scan never
   * takes it for an editor session and never ends it (incident 27 Dec 2026).
   */
  private readonly claimed = new Map<string, SavedChat>();

  claimHosted(): string[] {
    const hosts = this.hosts;
    if (!hosts) return [];
    let saved: SavedChat[] = [];
    try {
      saved = JSON.parse(readFileSync(hosts.stateFile, 'utf8')) as SavedChat[];
    } catch {
      /* none */
    }
    const byId = new Map(saved.map((c) => [c.id, c]));
    const live = new Set<string>();
    for (const info of hosts.list()) {
      const chatId = info.meta?.provider === 'claude-code' ? info.meta.chatId : undefined;
      if (!chatId || !(hosts.alive ?? hostPidAlive)(info)) continue;
      live.add(chatId);
      if (!byId.has(chatId) && info.meta?.projectPath)
        byId.set(chatId, { id: chatId, projectPath: info.meta.projectPath, turnActive: false });
    }
    for (const c of byId.values())
      if (live.has(c.id) && !this.sessions.has(c.id) && !this.claimed.has(c.id)) this.claimed.set(c.id, c);
    return [...this.claimed.keys()];
  }

  claimedIds(): string[] {
    return [...this.claimed.keys()];
  }

  /** A chat whose host runs and that is being picked up (not yet driven by this runtime). */
  isClaimed = (id: string) => this.claimed.has(id);

  /** This runtime runs the chat, or is picking it up. */
  isOwned = (id: string) => this.sessions.has(id) || this.claimed.has(id);

  /**
   * After a runtime restart: Claude Code chats whose host is still running are taken over as they
   * are (a running turn finishes, an approval it waits for is asked again). Chats in the saved
   * state, and chats of hosts that ran without one (state lost), are picked up. Returns the chats
   * and the commands still running in them. A chat that could not be picked up now stays claimed
   * and is tried again by reconcile().
   */
  async reattach(
    running: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ chats: string[]; running: string[] }> {
    const out = { chats: [] as string[], running: [] as string[] };
    if (!this.hosts) return out;
    this.claimHosted();
    for (const id of [...this.claimed.keys()]) {
      const r = await this.reattachOne(id, running);
      if (r === 'gone' || r === 'taken') continue;
      if (r === 'kept') continue;
      out.chats.push(id);
      if (r.running) out.running.push(r.running);
    }
    if (out.chats.length)
      this.log(
        'info',
        `picked up ${out.chats.length} Claude Code chat(s) that kept running (${out.running.length} turn(s) in progress)`,
      );
    this.save();
    return out;
  }

  /**
   * Tries again to pick up claimed chats (a host that did not answer in time, a slow start). Runs
   * nothing twice: a chat is driven by at most one runtime query, and a command that was running is
   * only watched for its outcome, never sent again. Returns the chats picked up now.
   */
  async reconcile(
    running: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ picked: string[]; gone: string[] }> {
    const out = { picked: [] as string[], gone: [] as string[] };
    if (!this.hosts || this.detaching) return out;
    this.claimHosted();
    for (const id of [...this.claimed.keys()]) {
      const r = await this.reattachOne(id, running);
      if (typeof r === 'object') out.picked.push(id);
      else if (r === 'gone') out.gone.push(id);
    }
    if (out.picked.length) {
      this.log('info', `picked up ${out.picked.length} more Claude Code chat(s) that kept running`);
      this.save();
    }
    return out;
  }

  /**
   * Picks up one claimed chat. 'gone': its host ended (the chat ended with it); 'kept': its host
   * did not answer, it stays claimed for the next try; 'taken': already driven here.
   */
  private async reattachOne(
    id: string,
    running: ReadonlyMap<string, string>,
  ): Promise<'gone' | 'kept' | 'taken' | { running?: string }> {
    const hosts = this.hosts!;
    const c = this.claimed.get(id);
    if (!c) return 'taken';
    if (this.sessions.has(id)) {
      this.claimed.delete(id);
      return 'taken';
    }
    let conn: HostConnection | null;
    try {
      conn = await hosts.existing(claudeHostName(c.id));
    } catch (err) {
      if (err instanceof IncompatibleHostError) {
        // A host of another protocol: left to its current conversation, as before (not ours).
        this.log('warn', `Claude Code chat ${c.id}: ${err.message}; left as it is`);
        this.claimed.delete(id);
        return 'gone';
      }
      this.log('warn', `Claude Code chat ${c.id}: ${(err as Error).message}; tried again shortly`);
      return 'kept';
    }
    // The pick-up may have raced another (reconcile and a command): one query per chat, ever.
    if (this.sessions.has(id) || !this.claimed.has(id)) {
      conn?.transport.close();
      return 'taken';
    }
    if (!conn) {
      // Not answering is not gone: a host whose process still runs is tried again (a PC short of
      // memory can take longer than the pipe's timeout). Only a host that is no more ends the chat.
      const info = hosts.list().find((i) => i.name === claudeHostName(c.id));
      if (info && (hosts.alive ?? hostPidAlive)(info)) {
        this.log('warn', `Claude Code chat ${c.id}: its session host did not answer; tried again shortly`);
        return 'kept';
      }
      this.claimed.delete(id);
      return 'gone'; // its host is gone: the chat ended with it (reported interrupted)
    }
    if (conn.fresh) {
      // A host nobody drove yet cannot carry an earlier conversation: end it.
      conn.transport.close();
      this.claimed.delete(id);
      return 'gone';
    }
    // The command the server still considers running in this chat (its outcome may be in what
    // the host replays) wins over the saved state.
    const commandId = running.get(c.id) ?? c.commandId;
    const m: Managed = {
      inbox: [],
      current: commandId ? { text: '', commandId } : null,
      turnActive: c.turnActive || running.has(c.id),
      wake: null,
      closed: false,
      interrupted: false,
      abort: new AbortController(),
      query: null,
      toolNames: new Map(),
      tokens: new SdkTurnTokens(c.id, true),
      projectPath: c.projectPath,
      ...(c.model ? { model: c.model } : {}),
      ...(c.effort ? { effort: c.effort } : {}),
      ...(c.permissionMode ? { permissionMode: c.permissionMode } : {}),
      ...(c.app ? { app: true } : {}),
      ...(c.stateEvents ? { stateEvents: true } : {}),
      mcp: c.mcp ?? null,
    };
    if (c.mcp) this.integrations?.restore(c.mcp.ref, 'claude-code', c.id);
    this.sessions.set(c.id, m);
    this.claimed.delete(c.id);
    this.registry.announce(
      {
        externalSessionId: c.id,
        provider: 'claude-code',
        mode: 'managed',
        projectPath: c.projectPath,
        status: m.turnActive ? 'Running' : 'WaitingForInput',
        capabilities: this.capabilities(),
        metadata: { entrypoint: 'pocket-agent', ...(c.model ? { model: c.model } : {}) },
      },
      'managed',
    );
    m.query = this.query({ prompt: this.messages(c.id, m), options: this.options(c.id, m, 'new', conn) });
    void this.consume(c.id, m, m.query);
    return commandId && m.turnActive ? { running: commandId } : {};
  }

  /**
   * A chat that is running here was asked to start again (the server thought it ended: a stale
   * "busy"). It is announced again, so the server shows it live, and the message goes to it like
   * any other: queued, run once. False when the chat isn't running here.
   */
  async deliverToLive(
    id: string,
    text: string,
    command: { commandId: string; expiresAt: number; model?: string; permissionMode?: TurnMode; effort?: TurnEffort; files?: LocalFile[] },
  ): Promise<boolean> {
    if (!this.sessions.has(id) && this.claimed.has(id)) await this.reattachOne(id, new Map());
    const m = this.sessions.get(id);
    if (!m || m.closed) return false;
    this.reannounce(id, m);
    this.enqueue(id, m, { text, ...command }, true);
    return true;
  }

  /** Announces a running chat again (the server, or the registry, lost it). */
  reannounce(id: string, m = this.sessions.get(id)): void {
    if (!m || m.closed) return;
    if (this.registry.reannounce(id, m.turnActive ? 'Running' : 'WaitingForInput')) return;
    this.registry.announce(
      {
        externalSessionId: id,
        provider: 'claude-code',
        mode: 'managed',
        projectPath: m.projectPath ?? '',
        status: m.turnActive ? 'Running' : 'WaitingForInput',
        capabilities: this.capabilities(),
        metadata: { entrypoint: 'pocket-agent', ...(m.model ? { model: m.model } : {}) },
      },
      'managed',
    );
  }


  /** The runtime is restarting: chats in session hosts keep running for the next runtime. */
  detachAll(): boolean {
    if (!this.hosts) return false;
    this.save();
    this.detaching = true;
    for (const m of this.sessions.values()) m.proc?.detach();
    return true;
  }

  get isDetaching(): boolean {
    return this.detaching;
  }

  /** Queues an instruction; it runs as soon as Claude isn't busy with another one. */
  send(
    id: string,
    text: string,
    command?: {
      commandId: string;
      expiresAt: number;
      model?: string;
      permissionMode?: TurnMode;
      effort?: TurnEffort;
      files?: LocalFile[];
    },
  ): boolean {
    const m = this.sessions.get(id);
    if (!m || m.closed) return false;
    this.enqueue(id, m, { text, ...command }, true);
    return true;
  }

  /**
   * A new mode or model, at once: the turn that is running uses it from its next step (a mode
   * switched to Auto stops asking for what Auto allows), and so do the turns after it.
   */
  async configure(id: string, change: { permissionMode?: TurnMode; model?: string }): Promise<boolean> {
    const m = this.sessions.get(id);
    if (!m?.query || m.closed) return false;
    if (change.permissionMode) await m.query.setPermissionMode(change.permissionMode);
    if (change.model) await m.query.setModel(change.model);
    return true;
  }

  /** Stops the current turn; the session stays open for further instructions. */
  async interrupt(id: string): Promise<boolean> {
    const m = this.sessions.get(id);
    if (!m?.query || m.closed) return false;
    if (!m.turnActive) return true; // nothing running: nothing to interrupt
    m.interrupted = true;
    await m.query.interrupt();
    return true;
  }

  async stop(id: string): Promise<boolean> {
    const m = this.sessions.get(id);
    if (!m) return false;
    m.closed = true;
    m.wake?.();
    m.abort.abort();
    return true;
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.ids().map((id) => this.stop(id)));
  }

  /**
   * Takes back a message Claude hasn't started on (to be edited in the app): it leaves the queue
   * and is reported Failed ("withdrawn"). False when it isn't waiting here.
   */
  withdraw(commandId: string): boolean {
    for (const m of this.sessions.values()) {
      const i = m.inbox.findIndex((item) => item.commandId === commandId);
      if (i < 0) continue;
      m.inbox.splice(i, 1);
      this.ack(commandId, 'Failed', { error: 'withdrawn' });
      return true;
    }
    return false;
  }

  private enqueue(id: string, m: Managed, item: Instruction, ackAccepted: boolean): void {
    m.inbox.push(item);
    if (ackAccepted && item.commandId) this.ack(item.commandId, 'Accepted');
    m.wake?.();
  }

  private async *messages(id: string, m: Managed): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while ((m.turnActive || !m.inbox.length) && !m.closed) {
        await new Promise<void>((r) => (m.wake = r));
      }
      if (m.closed) return;
      const item = m.inbox.shift()!;
      if (item.expiresAt !== undefined && item.expiresAt <= this.now()) {
        if (item.commandId) this.ack(item.commandId, 'Expired');
        continue; // never run an instruction late
      }
      m.current = item;
      m.turnActive = true;
      if (item.model) m.model = item.model;
      if (item.permissionMode) m.permissionMode = item.permissionMode;
      this.save();
      m.interrupted = false;
      // session.start was already reported Executing; plain instructions are reported now.
      if (item.commandId && item.expiresAt !== undefined) this.ack(item.commandId, 'Executing');
      this.registry.event(id, 'agent.output', {
        role: 'user',
        text: truncateMessage(item.text),
        ...(item.commandId ? { commandId: item.commandId } : {}),
      });
      this.registry.setStatus(id, 'Running', truncate(item.text.trim().split(/\r?\n/)[0] ?? '', 200));
      if (item.permissionMode) {
        await m.query?.setPermissionMode(item.permissionMode).catch((err: Error) => {
          this.log('warn', `could not switch ${id} to ${item.permissionMode}: ${err.message}`);
        });
      }
      if (item.model) {
        // Applies to this turn and the ones after it, like the model picker in the editor.
        await m.query?.setModel(item.model).catch((err: Error) => {
          this.log('warn', `could not switch ${id} to ${item.model}: ${err.message}`);
          this.registry.event(id, 'agent.error', { message: `Could not switch to ${item.model}` });
        });
      }
      yield {
        type: 'user',
        message: { role: 'user', content: messageContent(item.text, item.files) },
        parent_tool_use_id: null,
      };
    }
  }

  /** Claude Code is idle: the run (the turn, and any turn of its own) is over. */
  private endRun(id: string, m: Managed): void {
    const outcome = m.outcome ?? { kind: 'completed' };
    m.outcome = undefined;
    this.applyOutcome(id, m, outcome);
  }

  private applyOutcome(id: string, m: Managed, outcome: TurnOutcome): void {
    if (outcome.kind === 'completed') {
      this.registry.setStatus(id, 'WaitingForInput');
      this.finishTurn(m, 'Completed');
    } else if (outcome.kind === 'interrupted') {
      this.registry.event(id, 'agent.output', { role: 'system', text: 'Turn interrupted remotely' });
      this.registry.setStatus(id, 'WaitingForInput');
      this.finishTurn(m, 'Failed', 'interrupted');
    } else {
      this.registry.event(id, 'agent.error', { message: `Turn ended: ${outcome.subtype}` });
      this.registry.setStatus(id, 'Failed');
      this.finishTurn(m, 'Failed', outcome.subtype);
    }
  }

  private finishTurn(m: Managed, outcome: 'Completed' | 'Failed', error?: string): void {
    if (m.current?.commandId) this.ack(m.current.commandId, outcome, error ? { error } : {});
    m.current = null;
    m.turnActive = false;
    this.save();
    m.wake?.();
  }

  private async consume(id: string, m: Managed, q: Query): Promise<void> {
    let reason = 'completed';
    try {
      for await (const msg of q) this.onMessage(id, m, msg);
    } catch (err) {
      if (m.abort.signal.aborted) reason = 'stopped';
      else {
        reason = 'error';
        this.log('error', `managed session ${id} failed: ${(err as Error).message}`);
        this.registry.event(id, 'agent.error', { message: truncate((err as Error).message) });
      }
    } finally {
      m.closed = true;
      if (m.mcp) this.integrations?.release(m.mcp.ref);
      // Anything still waiting will never run.
      // The one running when the chat ended may have done part of its work: never "not run".
      if (m.current?.commandId)
        this.ack(m.current.commandId, 'Failed', { error: `session_${reason}_during_turn` });
      for (const item of m.inbox)
        if (item.commandId) this.ack(item.commandId, 'Failed', { error: `session_${reason}` });
      this.sessions.delete(id);
      this.save();
      this.registry.end(id, reason);
    }
  }

  private onMessage(id: string, m: Managed, msg: SDKMessage): void {
    // From a session host: the line's key gives this message's events durable ids.
    const key = (msg as { __pa_key?: unknown }).__pa_key;
    if (typeof key === 'string') {
      this.registry.withEventKey(key, () => this.handleMessage(id, m, msg));
      return;
    }
    this.handleMessage(id, m, msg);
  }

  private handleMessage(id: string, m: Managed, msg: SDKMessage): void {
    switch (msg.type) {
      case 'system': {
        if ((msg.subtype as string) === 'session_state_changed') {
          const state = (msg as { state?: string }).state;
          if (!m.stateEvents) {
            m.stateEvents = true;
            this.save();
          }
          if (state === 'running') this.registry.setStatus(id, 'Running');
          else if (state === 'idle') this.endRun(id, m);
          return;
        }
        if (msg.subtype === 'init') this.registry.setStatus(id, 'Running');
        // A sub-agent or workflow running in the background: its start and its end.
        const task = msg as { subtype: string; tool_use_id?: string; status?: string; summary?: string };
        if ((task.subtype === 'task_started' || task.subtype === 'task_notification') && task.tool_use_id) {
          this.registry.event(id, 'agent.worker.updated', {
            toolUseId: task.tool_use_id,
            status: task.subtype === 'task_started' ? 'running' : workerStatus(task.status),
            ...(task.summary ? { summary: truncate(task.summary, 500) } : {}),
          });
        }
        return;
      }
      case 'assistant':
      case 'user':
      case 'stream_event':
        reportSdkMessage(this.registry, id, m.toolNames, msg);
        return;
      case 'result': {
        reportTurnUsage(this.registry, id, m.tokens.turn(msg.modelUsage, msg.usage));
        const outcome: TurnOutcome =
          msg.subtype === 'success'
            ? { kind: 'completed' }
            : m.interrupted
              ? { kind: 'interrupted' }
              : { kind: 'failed', subtype: msg.subtype };
        // The turn ends when Claude Code says it is idle (more may follow in this run).
        if (m.stateEvents) m.outcome = outcome;
        else this.applyOutcome(id, m, outcome);
        return;
      }
      default:
    }
  }
}

/** A task's end, in the words of Pocket Agent's worker list. */
export function workerStatus(status: string | undefined): 'done' | 'failed' | 'stopped' {
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'stopped' || status === 'killed' || status === 'cancelled') return 'stopped';
  return 'done';
}
