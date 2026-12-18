import { randomUUID } from 'node:crypto';
import { CONNECT_REQUEST_WAIT_MS, type ConnectorOutcome } from '@pocket-agent/protocol';
import type { SessionRefs } from './phone-approver.js';

/**
 * Connecting a connector from inside a chat, asked by the agent (docs/connect-in-chat-plan.md, P2).
 *
 * - `pocket_agent`: Pocket Agent's own server, in every chat. Its `suggest_connector` tool puts a request in the chat
 *   (`agent.connector.requested`), waits for the user's answer from the phone (`connector.answer`) and tells the
 *   agent how it went.
 * - `pa_connected`: in the chats of agents that take tools added while they run (live-tools spike, 2026-12-14:
 *   Claude Code and OpenCode ran the new tool 3/3). It starts with no tools; a connection made in the chat adds its
 *   tools here (named `<connection>__<tool>`), and the bridge tells the agent the list changed. Calls go through the
 *   gateway exactly as through that connection's own `pa_<id>` bridge (its policies, approvals, accounts).
 *   The list only grows: a connection, once added, is never replaced or removed while the chat runs.
 */

export const CONNECT_SERVER = 'pocket_agent';
export const CONNECTED_SERVER = 'pa_connected';
export const SUGGEST_TOOL = 'suggest_connector';
/** Agents whose running chat uses tools added through `pa_connected` (spike evidence; others: from the next chat). */
export const LIVE_TOOL_AGENTS: ReadonlySet<string> = new Set(['claude-code', 'opencode']);
/**
 * Agents whose chat is reloaded with the new connection before its next message, in the same process (P3 spike,
 * 2026-12-14: Codex thread/unsubscribe + thread/resume, Cursor session/load, each 3/3; phone tests 2026-12-15 passed).
 * Copilot is not: after its reload (session/close + session/load) it called a tool needing approval ~2,500 times in
 * a loop (phone test 2026-12-15); its tools come with a new chat until that is understood.
 */
export const RELOAD_TOOL_AGENTS: ReadonlySet<string> = new Set(['codex', 'cursor']);
/**
 * Agents not kept waiting on the card: some end a long tool call by themselves (Copilot after ~3-4 min, phone test
 * 2026-12-15), which would close the card while the user is still signing in.
 */
export const NO_WAIT_AGENTS: ReadonlySet<string> = new Set(['codex', 'cursor', 'copilot']);
const SEP = '__';
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};
type Answer = { outcome: 'connected' | 'declined' | 'unavailable'; integrationId?: string; message?: string };

export interface ConnectRequestsDeps {
  refs: Pick<SessionRefs, 'resolve'>;
  /** An event in the chat (the session registry). */
  event: (sessionId: string, eventType: string, payload: Record<string, unknown>) => void;
  /** The server accepts connector requests (`server.features`): an older one would refuse the events. */
  supported: () => boolean;
  /** The gateway's bridge handler: one JSON-RPC message to one connection, as its own `pa_<id>` bridge sends it. */
  bridge: (
    id: string,
    agent: string,
    msg: JsonRpc,
    signal?: AbortSignal,
    ref?: string,
  ) => Promise<object | null>;
  /** Connections the agent may use now (enabled, allowed for it, set up). */
  usable: (agent: string) => Array<{ id: string; name: string }>;
  /** Marks a chat to be reloaded with its current connections before its next message; false when it can't be. */
  reload?: (agent: string, sessionId: string) => boolean;
  waitMs?: number;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

interface Pending {
  sessionId: string;
  ref: string;
  agent: string;
  settle: (a: Answer | 'timeout' | 'cancelled') => void;
}

const SUGGEST_DEFINITION = {
  name: SUGGEST_TOOL,
  title: 'Ask to connect a service',
  description:
    "Ask the user, in the Pocket Agent app, to connect a service (for example Google Calendar, Notion or Linear) when the task needs it and none of your connected tools can do it. The user sees a Connect card in this chat and signs in on their phone. Waits for their answer. Call it once per service; if they decline, don't ask again in this chat.",
  inputSchema: {
    type: 'object',
    properties: {
      need: {
        type: 'string',
        description:
          'Only the name of the service to connect, e.g. "GitHub" or "Google Calendar" (not a sentence such as "another GitHub account").',
      },
      reason: { type: 'string', description: 'Why, in one short sentence the user will read.' },
    },
    required: ['need'],
    additionalProperties: false,
  },
};

/** More tools on `pocket_agent` (the workflow tools from a chat, scheduler/chat-tools.ts). */
export interface ExtraChatTools {
  definitions(): readonly object[];
  handles(name: string): boolean;
  call(agent: string, name: string, args: Record<string, unknown>): Promise<object>;
}

export class ConnectRequests {
  /** Set once the workflow feature exists (it is built after this). */
  extraTools: ExtraChatTools | null = null;
  private readonly pending = new Map<string, Pending>();
  /** Per chat reference: the connections added to its `pa_connected`, in order, and the list's version. */
  private readonly added = new Map<string, { ids: string[]; version: number }>();
  /** Per chat: services the user declined (not asked again). */
  private readonly declined = new Map<string, Set<string>>();

  constructor(private readonly deps: ConnectRequestsDeps) {}

  // ── pocket_agent ─────────────────────────────────────────────────────────────

  async message(agent: string, ref: string, msg: JsonRpc, signal?: AbortSignal): Promise<object | null> {
    if (msg.id === undefined || msg.id === null || typeof msg.method !== 'string') return null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: version(msg),
          capabilities: { tools: {} },
          serverInfo: { name: 'pocket-agent', title: 'Pocket Agent', version: '1' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: [SUGGEST_DEFINITION, ...(this.extraTools?.definitions() ?? [])] });
      case 'tools/call': {
        const called = msg.params?.['name'];
        if (typeof called === 'string' && called !== SUGGEST_TOOL && this.extraTools?.handles(called))
          return reply(
            await this.extraTools.call(
              agent,
              called,
              (msg.params?.['arguments'] ?? {}) as Record<string, unknown>,
            ),
          );
        if (called !== SUGGEST_TOOL)
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool' } };
        const args = (msg.params?.['arguments'] ?? {}) as Record<string, unknown>;
        const need = typeof args['need'] === 'string' ? args['need'].trim().slice(0, 120) : '';
        const reason = typeof args['reason'] === 'string' ? args['reason'].trim().slice(0, 300) : '';
        if (!need) return reply(text('Say which service to connect (need).', true));
        return reply(text(await this.ask(agent, ref, need, reason, signal)));
      }
      default:
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        };
    }
  }

  /** Puts the request in the chat and waits for the user. Returns what the agent is told. */
  async ask(agent: string, ref: string, need: string, reason: string, signal?: AbortSignal): Promise<string> {
    const sessionId = this.deps.refs.resolve(ref, agent);
    if (!sessionId)
      return 'This chat can’t ask to connect services yet. Ask the user to connect it in the Pocket Agent app (MCP tab).';
    if (!this.deps.supported())
      return 'The Pocket Agent server doesn’t support connecting from a chat yet. Ask the user to connect it in the Pocket Agent app (MCP tab).';
    const key = need.toLowerCase();
    if (this.declined.get(sessionId)?.has(key))
      return `The user already chose not to connect ${need} in this chat. Don't ask again; continue without it.`;
    if ([...this.pending.values()].some((p) => p.sessionId === sessionId))
      return 'A connection request is already open in this chat. Wait for it before asking for another.';

    const requestId = randomUUID();
    const waitMs = this.deps.waitMs ?? CONNECT_REQUEST_WAIT_MS;
    this.deps.event(sessionId, 'agent.connector.requested', {
      requestId,
      need,
      ...(reason ? { reason } : {}),
      expiresAt: new Date(Date.now() + waitMs).toISOString(),
    });
    // Not kept waiting (NO_WAIT_AGENTS): the card stays open; its answer reloads the chat (Codex, Cursor) or the
    // tools come with a new chat (Copilot).
    const deferred = NO_WAIT_AGENTS.has(agent) && !!this.deps.reload;
    const answered = new Promise<Answer | 'timeout' | 'cancelled'>((resolve) => {
      const timer = setTimeout(() => finish('timeout'), waitMs);
      const onAbort = () => finish('cancelled');
      const finish = (a: Answer | 'timeout' | 'cancelled') => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(requestId);
        resolve(a);
      };
      // Only a waiting agent cancels the card by giving up on its call.
      if (!deferred) signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, { sessionId, ref, agent, settle: finish });
    });
    if (deferred) {
      void answered
        .then((a) => this.conclude(agent, ref, sessionId, requestId, need, a))
        .catch((err: Error) => this.deps.log?.('warn', `connect request ${requestId}: ${err.message}`));
      const when = RELOAD_TOOL_AGENTS.has(agent)
        ? `to send their next message once it is connected. Its tools are loaded into this chat before that message`
        : `that its tools come with a new chat once it is connected`;
      return `A Connect card for ${need} is now shown to the user in this chat. Don't wait for it, and don't ask for ${need} again: tell the user to tap Connect on the card (or Not now), and ${when}. Until then, continue without ${need}.`;
    }
    return this.conclude(agent, ref, sessionId, requestId, need, await answered, signal);
  }

  /** How a request ended: told in the chat (`agent.connector.resolved`), and what the agent is told. */
  private async conclude(
    agent: string,
    ref: string,
    sessionId: string,
    requestId: string,
    need: string,
    answer: Answer | 'timeout' | 'cancelled',
    signal?: AbortSignal,
  ): Promise<string> {
    const where = 'the Pocket Agent app (MCP tab)';
    const resolved = (outcome: ConnectorOutcome, extra: Record<string, unknown> = {}) =>
      this.deps.event(sessionId, 'agent.connector.resolved', { requestId, outcome, ...extra });
    if (answer === 'timeout' || answer === 'cancelled') {
      resolved(answer);
      return answer === 'timeout'
        ? `The user didn't answer in time. Continue without ${need}; they can connect it later in ${where}.`
        : `The request was cancelled. The user can connect ${need} in ${where}.`;
    }
    if (answer.outcome === 'declined') {
      const key = need.toLowerCase();
      this.declined.set(sessionId, new Set([...(this.declined.get(sessionId) ?? []), key]));
      resolved('declined');
      return `The user chose not to connect ${need} now. Don't ask again in this chat; continue without it or explain what is blocked.`;
    }
    if (answer.outcome === 'unavailable' || !answer.integrationId) {
      resolved('unavailable');
      return `${need} can't be connected from the app${answer.message ? `: ${answer.message.replace(/[.\s]+$/, '')}` : ''}. Tell the user (they can look for it in ${where}), and continue without it.`;
    }
    const connection = this.deps.usable(agent).find((c) => c.id === answer.integrationId);
    const live = !!connection && LIVE_TOOL_AGENTS.has(agent) && this.add(ref, answer.integrationId);
    const nextMessage =
      !!connection &&
      !live &&
      RELOAD_TOOL_AGENTS.has(agent) &&
      (this.deps.reload?.(agent, sessionId) ?? false);
    resolved('connected', {
      integrationId: answer.integrationId,
      live,
      when: live ? 'now' : nextMessage ? 'next-message' : 'next-chat',
    });
    if (!connection)
      return `The user connected ${need}, but it isn't available to you on this PC (turned off, or not allowed for this agent). Tell the user.`;
    if (nextMessage)
      return `The user connected ${need} (${connection.name}). Its tools are loaded into this chat before the user's next message; you can't use them in this turn. Finish what you can now, and tell the user to send their next message to continue with ${need}.`;
    if (!live)
      return `The user connected ${need} (${connection.name}). Its tools come with the next chat; this chat can't load them while it runs. Tell the user, and continue without them for now.`;
    const names = await this.toolNames(agent, ref, answer.integrationId, signal);
    return `The user connected ${need} (${connection.name}). Its tools are now in the ${CONNECTED_SERVER} server${
      names.length ? `: ${names.join(', ')}` : ''
    }. Continue the task with them.`;
  }

  /** The phone's answer. False when nothing waits for it any more (answered, timed out). */
  answer(payload: { requestId: string } & Answer): boolean {
    const p = this.pending.get(payload.requestId);
    if (!p) return false;
    p.settle({
      outcome: payload.outcome,
      ...(payload.integrationId ? { integrationId: payload.integrationId } : {}),
      ...(payload.message ? { message: payload.message } : {}),
    });
    return true;
  }

  // ── pa_connected ─────────────────────────────────────────────────────────────

  /** The tool list's version for a chat (the bridge asks every second). */
  version(ref: string): number {
    return this.added.get(ref)?.version ?? 0;
  }

  async connected(agent: string, ref: string, msg: JsonRpc, signal?: AbortSignal): Promise<object | null> {
    if (msg.id === undefined || msg.id === null || typeof msg.method !== 'string') return null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code, message },
    });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: version(msg),
          capabilities: { tools: { listChanged: true } },
          serverInfo: {
            name: 'pocket-agent-connected',
            title: 'Connected in this chat (Pocket Agent)',
            version: '1',
          },
        });
      case 'ping':
        return reply({});
      case 'tools/list': {
        const tools: Record<string, unknown>[] = [];
        for (const id of this.added.get(ref)?.ids ?? [])
          for (const t of await this.toolsOf(agent, ref, id, signal))
            tools.push({ ...t, name: `${id}${SEP}${String(t['name'])}` });
        return reply({ tools });
      }
      case 'tools/call': {
        const name = String(msg.params?.['name'] ?? '');
        const at = name.indexOf(SEP);
        const id = at > 0 ? name.slice(0, at) : '';
        if (!id || !this.added.get(ref)?.ids.includes(id)) return fail(-32602, `Unknown tool ${name}`);
        const out = (await this.deps.bridge(
          id,
          agent,
          { ...msg, params: { ...msg.params, name: name.slice(at + SEP.length) } },
          signal,
          ref,
        )) as Record<string, unknown> | null;
        return out ? { ...out, id: msg.id } : fail(-32603, 'No answer from the connection');
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  /** The chat ended: its connections list and answers go. */
  release(ref: string, sessionId?: string): void {
    this.added.delete(ref);
    if (sessionId) this.declined.delete(sessionId);
    for (const p of [...this.pending.values()]) if (p.ref === ref) p.settle('cancelled');
  }

  /** Adds a connection to a chat's `pa_connected` (append-only). False when it was there already. */
  private add(ref: string, id: string): boolean {
    if (id.includes(SEP)) return false;
    const cur = this.added.get(ref) ?? { ids: [], version: 0 };
    if (!cur.ids.includes(id)) this.added.set(ref, { ids: [...cur.ids, id], version: cur.version + 1 });
    return true;
  }

  private async toolsOf(
    agent: string,
    ref: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    try {
      const out = (await this.deps.bridge(
        id,
        agent,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        signal,
        ref,
      )) as {
        result?: { tools?: Record<string, unknown>[] };
      } | null;
      return out?.result?.tools ?? [];
    } catch (err) {
      this.deps.log?.('warn', `pa_connected: tools of ${id}: ${(err as Error).message}`);
      return [];
    }
  }

  private async toolNames(agent: string, ref: string, id: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.toolsOf(agent, ref, id, signal))
      .map((t) => `${id}${SEP}${String(t['name'])}`)
      .slice(0, 40);
  }
}

const version = (msg: JsonRpc) => {
  const asked = msg.params?.['protocolVersion'];
  return typeof asked === 'string' && VERSIONS.includes(asked) ? asked : '2025-06-18';
};
const text = (t: string, isError = false) => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError } : {}),
});
