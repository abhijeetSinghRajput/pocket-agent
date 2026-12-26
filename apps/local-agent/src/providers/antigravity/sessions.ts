import {
  APPROVAL_WAIT_MS,
  isPreviewable,
  type ProviderId,
  type SessionCapabilities,
  type TurnEffort,
  type TurnMode,
} from '@pocket-agent/protocol';
import type { RemoteDecision } from '../../approvals.js';
import type { ManagedApprovalOptions } from '../claude-code/managed.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { filesNote, type LocalFile } from '../../attachments.js';
import { truncate, truncateMessage, type SessionRegistry } from '../../sessions/registry.js';
import { summarizeToolInput, summarizeToolOutput } from '../claude-code/summarize.js';
import type { CommandAck } from '../claude-code/instructions.js';
import { ACP_SHELL_REMINDER, acpAppContext } from '../claude-code/app-context.js';
import { AppServerClient, spawnLines, type Transport } from '../codex/rpc.js';
import type { ManagedRuntime } from '../types.js';
import { antigravityCommand } from './detect.js';
import {
  acpServers,
  canonicalBridgeTool,
  isTerminalPreparation,
  type AgentIntegrations,
  type ChatServers,
} from '../../integrations/agent-servers.js';
import { reportTurnUsage, type TurnTokens } from '../../sessions/turn-usage.js';

/**
 * Chats with Antigravity CLI that this PC runs for Pocket Agent, through one `agy acp` process
 * (the Agent Client Protocol: JSON-RPC over stdio, started with the first chat). Each ACP session
 * is one chat; its id is the chat's id. Messages wait in the chat's queue and run one turn at a
 * time, like Claude Code's and Codex's.
 *
 * Antigravity keeps its own permission settings. When it asks before an action, the request goes
 * to the phone if the PC owner turned remote approval on (like Claude Code's and Codex's);
 * otherwise, or when nobody decides in time, it is declined and the chat says so.
 */

/** What an Antigravity chat can do from the phone (remote approval: when the PC owner turned it on). */
export const ANTIGRAVITY_CAPABILITIES: SessionCapabilities = {
  monitor: true,
  remoteApproval: false,
  instructAnytime: true,
  instructBetweenTurns: true,
  interrupt: true,
};

type Json = Record<string, unknown>;

/** The app's modes as Antigravity's own (the same four, by other names). */
export const ANTIGRAVITY_MODE: Record<TurnMode, string> = {
  default: 'default',
  acceptEdits: 'accept-edits',
  auto: 'auto',
  plan: 'plan',
};

interface Instruction {
  text: string;
  commandId?: string;
  /** Plain instructions expire; the message that starts the chat doesn't (already Executing). */
  expiresAt?: number;
  model?: string;
  permissionMode?: TurnMode;
  files?: LocalFile[];
}

interface Chat {
  id: string;
  inbox: Instruction[];
  current: Instruction | null;
  /** A turn is running (its session/prompt hasn't answered yet). */
  busy: boolean;
  interrupted: boolean;
  closed: boolean;
  /** The main agent's reply so far, in pieces (said as one message). */
  text: string;
  /** What is known of each tool call so far (its details come in pieces). */
  calls: Map<string, Json>;
  /** Tool calls started, with what the chat showed for them. */
  tools: Map<string, { toolName: string; input: string }>;
  /** Permission requests waiting for the phone. */
  waiting: Set<string>;
  /** The agent's own model ids for this chat (some agents only take these). */
  models?: string[];
  /**
   * The session's model is one of its config options (OpenCode since 2.4 has no session/set_model):
   * the option's id, set with session/set_config_option.
   */
  modelOption?: string;
  /** The agent was told the user is on their phone (with this chat's first message here). */
  toldContext?: boolean;
  /** Model and mode in use (only sent again when they change). */
  model?: string;
  mode?: TurnMode;
  /** Pocket Agent integration bridges this chat was given (MCP servers pa_<id>). */
  mcp?: ChatServers;
  /** Every title each tool call was given (Copilot names the server only in the first). */
  titles: Map<string, Set<string>>;
  /** The chat's folder (a reload names it again). */
  cwd: string;
  /** A connection was made during the chat: reloaded with it before the next message. */
  reloadMcp?: boolean;
  /** Being reloaded: the history the agent replays is not news (the phone has it). */
  loading?: boolean;
}

/** What differs between the coding agents spoken to over ACP (Antigravity, OpenCode). */
export interface AcpProfile {
  provider: 'antigravity' | 'opencode' | 'copilot' | 'cursor';
  /** In a sentence: "Antigravity asked…". */
  name: string;
  /** The requests that switch a session to a mode (none: this mode isn't offered). */
  mode: (sessionId: string, mode: TurnMode) => Array<{ method: string; params: Json }>;
  /**
   * How an ended chat is reopened: 'load' replays its history to us (ignored: the phone has it),
   * the default 'resume' doesn't.
   */
  resume?: 'load';
  /**
   * How a running chat takes a connection made during it, before its next message, in the same process
   * (connect-in-chat P3; spike evidence): 'load' = session/load with the new servers, 'close-load' = session/close
   * first. None: its tools come with a new chat.
   */
  reload?: 'load' | 'close-load';
  /** The app's model id → the agent's own, and back (ids the protocol can't carry are encoded). */
  toAgentModel?: (id: string, available?: string[]) => string;
  toAppModel?: (id: string) => string;
}

export const ANTIGRAVITY_PROFILE: AcpProfile = {
  provider: 'antigravity',
  name: 'Antigravity',
  mode: (sessionId, mode) => [
    { method: 'session/set_mode', params: { sessionId, modeId: ANTIGRAVITY_MODE[mode] } },
  ],
};

/**
 * Chats with an agent over ACP (one process for all its chats). Antigravity's are the first;
 * OpenCode's use the same, with its own profile.
 */
export class AcpSessions implements ManagedRuntime {
  private readonly chats = new Map<string, Chat>();
  private client: Promise<AppServerClient> | null = null;
  /** This PC's MCP integrations, given to each chat as stdio bridges (none: no integrations). */
  integrations: AgentIntegrations | null = null;
  terminalPreview?: (providerId: ProviderId, sessionId: string, command: string) => string | undefined;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly connect: () => Transport = spawnAcp,
    private readonly version: string = '0.0.0',
    private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => undefined,
    private readonly ack: CommandAck = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly approvals?: ManagedApprovalOptions,
    private readonly profile: AcpProfile = ANTIGRAVITY_PROFILE,
  ) {}

  /** Remote approval only when the PC owner turned it on. */
  /** A connection was made in this chat (connect-in-chat P3): reloaded with it before the next message. */
  reloadServers(id: string): boolean {
    const c = this.chats.get(id);
    if (!c || c.closed || !this.profile.reload || !this.integrations) return false;
    c.reloadMcp = true;
    return true;
  }

  /**
   * Reloads a chat with its current servers in this same process (session/load; Copilot closes it first). The
   * history the agent replays is ignored. On failure it is loaded again as it was, never left closed.
   */
  private async reloadMcp(c: Chat): Promise<void> {
    c.reloadMcp = false;
    const next = this.integrations?.refresh(this.profile.provider, c.mcp);
    if (!next) return;
    const client = await this.ensureClient();
    const load = (servers: ChatServers) =>
      client.request(
        'session/load',
        { sessionId: c.id, cwd: c.cwd, mcpServers: acpServers(servers.servers) },
        120_000,
      );
    const before = { model: c.model, mode: c.mode };
    c.loading = true;
    try {
      if (this.profile.reload === 'close-load')
        await client.request('session/close', { sessionId: c.id }, 60_000);
      await load(next);
      c.mcp = next;
    } catch (err) {
      this.log(
        'warn',
        `${this.profile.name}: reloading ${c.id} with its new connection failed: ${(err as Error).message}`,
      );
      if (c.mcp) await load(c.mcp).catch(() => undefined);
      this.registry.event(c.id, 'agent.output', {
        role: 'system',
        text: 'The new connection’s tools couldn’t be loaded into this chat. They come with a new chat.',
      });
    } finally {
      c.loading = false;
    }
    // A reloaded session may start on its defaults: the chat's model and mode go again.
    c.model = undefined;
    c.mode = undefined;
    await this.apply(c, before.model, before.mode).catch(() => undefined);
  }

  capabilities(): SessionCapabilities {
    return { ...ANTIGRAVITY_CAPABILITIES, remoteApproval: this.approvals?.enabled() ?? false };
  }

  /** Stops waiting for the phone on this chat's requests (they are declined). */
  private cancelWaiting(c: Chat): void {
    for (const requestId of [...c.waiting]) this.approvals?.broker.cancel(requestId);
  }

  isManaged = (id: string) => this.chats.has(id);
  /** Chats this PC agent ran (or runs): never shown as ones started in the terminal. */
  private readonly ours = new Set<string>();
  isOurs = (id: string) => this.chats.has(id) || this.ours.has(id);

  async start(input: {
    projectPath: string;
    prompt: string;
    model?: string;
    permissionMode?: TurnMode;
    effort?: TurnEffort;
    commandId?: string;
    resumeSessionId?: string;
    files?: LocalFile[];
  }): Promise<string> {
    const projectPath = path.resolve(input.projectPath);
    const st = await stat(projectPath).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`Not a directory: ${projectPath}`);
    const client = await this.ensureClient();
    const mcp = this.integrations?.forChat(this.profile.provider, undefined, true) ?? null;
    // An ended chat continues: Antigravity reopens the session (its whole conversation) from its
    // own history on this PC, without sending it again.
    const created = await client
      .request<{
        sessionId?: string;
        models?: { currentModelId?: string; availableModels?: Array<{ modelId?: unknown }> };
        configOptions?: AcpConfigOption[];
      }>(
        !input.resumeSessionId
          ? 'session/new'
          : this.profile.resume === 'load'
            ? // The history it replays arrives before the chat is known here, so it is dropped.
              'session/load'
            : 'session/resume',
        {
          ...(input.resumeSessionId ? { sessionId: input.resumeSessionId } : {}),
          cwd: projectPath,
          mcpServers: mcp ? acpServers(mcp.servers) : [],
        },
      )
      .catch((err: Error) => {
        if (mcp) this.integrations?.release(mcp.ref);
        // Not signed in on this PC: said so in the app's words, with how to sign in.
        throw /auth(entication|orization)? required|not (signed|logged) in|unauthenticated/i.test(err.message)
          ? new Error('provider_signed_out')
          : err;
      });
    const id = created.sessionId ?? input.resumeSessionId;
    if (!id) {
      if (mcp) this.integrations?.release(mcp.ref);
      throw new Error(`${this.profile.name} did not start a session`);
    }
    if (mcp) this.integrations?.bind(mcp.ref, id);
    const modelOption = modelConfigOption(created.configOptions);
    const c: Chat = {
      id,
      cwd: projectPath,
      ...(mcp ? { mcp } : {}),
      titles: new Map(),
      inbox: [],
      current: null,
      busy: false,
      interrupted: false,
      closed: false,
      text: '',
      calls: new Map(),
      tools: new Map(),
      waiting: new Set(),
      models: (created.models?.availableModels?.map((m) => m.modelId) ?? modelOption?.values ?? []).filter(
        (m): m is string => typeof m === 'string',
      ),
      ...(modelOption ? { modelOption: modelOption.id } : {}),
    };
    this.chats.set(id, c);
    this.ours.add(id);
    const current = created.models?.currentModelId ?? modelOption?.current;
    const model = input.model ?? (current ? (this.profile.toAppModel?.(current) ?? current) : undefined);
    this.registry.announce(
      {
        externalSessionId: id,
        provider: this.profile.provider,
        mode: 'managed',
        projectPath,
        status: 'Starting',
        capabilities: this.capabilities(),
        metadata: { entrypoint: 'pocket-agent', ...(model ? { model } : {}) },
      },
      'managed',
    );
    // The session.start command is already reported Executing by the caller (with the new id).
    c.inbox.push({
      text: input.prompt,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
    });
    void this.pump(c);
    return id;
  }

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
    const c = this.chats.get(id);
    if (!c || c.closed) return false;
    const { effort: _effort, ...rest } = command ?? {};
    c.inbox.push({ text, ...rest });
    if (command?.commandId) this.ack(command.commandId, 'Accepted');
    void this.pump(c);
    return true;
  }

  /** A new model or mode applies from the next message. */
  async configure(id: string, change: { permissionMode?: TurnMode; model?: string }): Promise<boolean> {
    const c = this.chats.get(id);
    if (!c || c.closed) return false;
    try {
      await this.apply(c, change.model, change.permissionMode);
      return true;
    } catch (err) {
      this.log('warn', `${this.profile.provider} configure ${id}: ${(err as Error).message}`);
      return false;
    }
  }

  async interrupt(id: string): Promise<boolean> {
    const c = this.chats.get(id);
    if (!c || c.closed) return false;
    if (!c.busy) return true; // idle: nothing to stop
    c.interrupted = true;
    this.cancelWaiting(c);
    const client = await this.client?.catch(() => null);
    client?.notify('session/cancel', { sessionId: id });
    return true;
  }

  /** Ends the chat here: what waits never runs. */
  async stop(id: string): Promise<boolean> {
    const c = this.chats.get(id);
    if (!c) return false;
    if (c.busy) await this.interrupt(id);
    const client = await this.client?.catch(() => null);
    await client?.request('session/close', { sessionId: id }, 10_000).catch(() => undefined);
    this.close(c, 'stopped');
    return true;
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.chats.keys()]) await this.stop(id);
    const client = await this.client?.catch(() => null);
    client?.close();
    this.client = null;
  }

  withdraw(commandId: string): boolean {
    for (const c of this.chats.values()) {
      const i = c.inbox.findIndex((x) => x.commandId === commandId);
      if (i < 0) continue;
      c.inbox.splice(i, 1);
      this.ack(commandId, 'Failed', { error: 'withdrawn' });
      return true;
    }
    return false;
  }

  // ── The ACP server ─────────────────────────────────────────────────────────

  private ensureClient(): Promise<AppServerClient> {
    this.client ??= (async () => {
      const client = new AppServerClient(
        this.connect(),
        {
          notification: (method, params) => this.onNotification(method, params),
          request: (method, params) => this.onRequest(method, params),
          closed: (reason) => {
            this.log('warn', `agy acp ${reason}`);
            this.client = null;
            for (const c of [...this.chats.values()]) this.close(c, 'error');
          },
        },
        this.log,
        { name: 'agy acp', jsonrpc: true },
      );
      try {
        await client.request('initialize', {
          protocolVersion: 1,
          // Antigravity uses its own file and terminal access on this PC (none is lent to it).
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'pocket-agent', title: 'Pocket Agent', version: this.version },
        });
      } catch (err) {
        client.close();
        this.client = null;
        throw err;
      }
      return client;
    })();
    return this.client;
  }

  /** Switches model or mode when they differ from what the chat uses. */
  private async apply(c: Chat, model: string | undefined, mode: TurnMode | undefined): Promise<void> {
    const client = await this.ensureClient();
    if (model && model !== c.model) {
      const modelId = this.profile.toAgentModel?.(model, c.models) ?? model;
      await (c.modelOption
        ? client.request('session/set_config_option', {
            sessionId: c.id,
            configId: c.modelOption,
            value: modelId,
          })
        : client.request('session/set_model', { sessionId: c.id, modelId }));
      c.model = model;
      this.registry.setMetadata(c.id, { model });
    }
    if (mode && mode !== c.mode) {
      for (const change of this.profile.mode(c.id, mode)) {
        await client.request(change.method, change.params);
      }
      c.mode = mode;
    }
  }

  /** Runs the next waiting message when the chat is free. */
  private async pump(c: Chat): Promise<void> {
    while (!c.closed && !c.busy && c.inbox.length) {
      const item = c.inbox.shift()!;
      if (item.expiresAt !== undefined && item.expiresAt <= this.now()) {
        if (item.commandId) this.ack(item.commandId, 'Expired');
        continue; // never run an instruction late
      }
      c.current = item;
      c.busy = true;
      c.interrupted = false;
      c.text = '';
      // session.start was already reported Executing; plain instructions are reported now.
      if (item.commandId && item.expiresAt !== undefined) this.ack(item.commandId, 'Executing');
      this.registry.event(c.id, 'agent.output', {
        role: 'user',
        text: truncateMessage(item.text),
        ...(item.commandId ? { commandId: item.commandId } : {}),
      });
      this.registry.setStatus(c.id, 'Running', truncate(item.text.trim().split(/\r?\n/)[0] ?? '', 200));
      let stopReason = '';
      let error: string | undefined;
      let tokens: TurnTokens | null = null;
      try {
        if (c.reloadMcp) await this.reloadMcp(c);
        await this.apply(c, item.model, item.permissionMode);
        const client = await this.ensureClient();
        const { prompt, broken } = await acpPrompt(item.text, item.files);
        for (const f of broken) {
          this.registry.event(c.id, 'agent.output', {
            role: 'system',
            text: `${f.ref.name} arrived incomplete, so ${this.profile.name} gets it as a file, not as a picture.`,
          });
        }
        // ACP has no system prompt: the app context goes with the chat's first message here, after
        // it (so a title made from the first words is still the user's); a reopened chat gets it
        // again, as this process may not be the one that told it.
        if (!c.toldContext) {
          prompt.push({ type: 'text', text: acpAppContext(this.profile.name, !!c.mcp) });
          c.toldContext = true;
        } else if (c.mcp) {
          // A note on the first message is forgotten in a long chat: the shell rule goes with each one.
          prompt.push({ type: 'text', text: ACP_SHELL_REMINDER });
        }
        const res = await client.request<{ stopReason?: string; usage?: unknown }>(
          'session/prompt',
          { sessionId: c.id, prompt },
          // A turn takes as long as it takes (the PC agent's own limits end a stuck one).
          6 * 60 * 60_000,
        );
        stopReason = String(res?.stopReason ?? '');
        tokens = acpTokens(res?.usage);
      } catch (err) {
        error = truncate((err as Error).message);
      }
      this.flushText(c);
      if (c.closed) return;
      reportTurnUsage(this.registry, c.id, tokens);
      if (error) {
        this.registry.event(c.id, 'agent.error', { message: error });
        this.registry.setStatus(c.id, 'Failed');
        this.finishTurn(c, 'Failed', 'turn_failed');
      } else if (stopReason === 'cancelled' || c.interrupted) {
        this.registry.event(c.id, 'agent.output', { role: 'system', text: 'Turn interrupted remotely' });
        this.registry.setStatus(c.id, 'WaitingForInput');
        this.finishTurn(c, 'Failed', 'interrupted');
      } else if (
        stopReason === 'refusal' ||
        stopReason === 'max_tokens' ||
        stopReason === 'max_turn_requests'
      ) {
        this.registry.event(c.id, 'agent.error', {
          message: `Turn ended: ${stopReason.replaceAll('_', ' ')}`,
        });
        this.registry.setStatus(c.id, 'Failed');
        this.finishTurn(c, 'Failed', stopReason);
      } else {
        this.registry.setStatus(c.id, 'WaitingForInput');
        this.finishTurn(c, 'Completed');
      }
    }
  }

  private finishTurn(c: Chat, outcome: 'Completed' | 'Failed', error?: string): void {
    if (c.current?.commandId) this.ack(c.current.commandId, outcome, error ? { error } : {});
    c.current = null;
    c.busy = false;
    c.tools.clear();
    c.calls.clear();
    c.titles.clear();
    this.cancelWaiting(c);
    void this.pump(c);
  }

  private close(c: Chat, reason: string): void {
    if (c.closed) return;
    c.closed = true;
    if (c.mcp) this.integrations?.release(c.mcp.ref);
    // The one running when the chat ended may have done part of its work: never "not run".
    if (c.current?.commandId)
      this.ack(c.current.commandId, 'Failed', { error: `session_${reason}_during_turn` });
    for (const item of c.inbox)
      if (item.commandId) this.ack(item.commandId, 'Failed', { error: `session_${reason}` });
    c.inbox = [];
    this.cancelWaiting(c);
    this.chats.delete(c.id);
    this.registry.end(c.id, reason);
  }

  /** The main agent's reply so far, said as one message (before a tool call, and at the turn's end). */
  private flushText(c: Chat): void {
    const text = c.text.trim();
    c.text = '';
    if (text) this.registry.event(c.id, 'agent.output', { role: 'assistant', text: truncateMessage(text) });
  }

  private onNotification(method: string, params: Json): void {
    if (method !== 'session/update') return;
    const c = this.chats.get(String(params['sessionId'] ?? ''));
    if (!c || c.loading) return;
    const u = (params['update'] ?? {}) as Json;
    switch (u['sessionUpdate']) {
      case 'agent_message_chunk': {
        if (this.profile.provider === 'copilot') {
          // Copilot uses the same session for the main agent and its subagents.
          const meta = u['_meta'] as Json | undefined;
          const copilot = meta?.['github.com/copilot'] as Json | undefined;
          const agentId = copilot?.['agentId'];
          if (typeof agentId === 'string' && agentId.length > 0) return;
        }
        const content = (u['content'] ?? {}) as Json;
        if (content['type'] === 'text' && typeof content['text'] === 'string') {
          c.text += content['text'];
          // The reply so far, as a draft for the app (made final by flushText).
          if (c.busy) this.registry.draft(c.id, c.text);
        }
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(c, u);
      case 'session_info_update':
        if (typeof u['title'] === 'string' && u['title'])
          this.registry.setMetadata(c.id, { name: u['title'].slice(0, 200) });
        return;
      default:
    }
  }

  /** A tool call as the chat's tool events (started once; completed or failed once). */
  private tool(c: Chat, u: Json): void {
    const id = String(u['toolCallId'] ?? '');
    if (!id) return;
    const status = String(u['status'] ?? '');
    let shown = c.tools.get(id);
    // Its details come in pieces (OpenCode first says only "bash"; Copilot says all at once and
    // then only the status): what is known is kept together.
    const call = mergeCall(c.calls.get(id), u);
    c.calls.set(id, call);
    noteTitle(c, id, u);
    // Shown once it runs, or as soon as it says what it is (a permission request may follow).
    if (!shown && status === 'pending' && !hasDetail(call)) return;
    if (!shown) {
      this.flushText(c);
      shown = describeChatTool(c, id, call);
      c.tools.set(id, shown);
      this.registry.event(c.id, 'agent.tool.started', { toolUseId: id, ...shown });
    }
    if (status !== 'completed' && status !== 'failed') return;
    if (shown.toolName === '') return; // already finished
    const base = { toolUseId: id, toolName: shown.toolName, input: shown.input };
    const out = toolOutput(u);
    if (status === 'failed')
      this.registry.event(c.id, 'agent.tool.failed', { ...base, error: truncate(out || 'Failed', 2000) });
    else
      this.registry.event(c.id, 'agent.tool.completed', {
        ...base,
        output: shown.toolName === 'Bash' ? summarizeToolOutput('Bash', { stdout: out }) : '',
      });
    c.tools.set(id, { toolName: '', input: '' });
  }

  /**
   * Requests from Antigravity. Asking before an action goes to the phone when the PC owner turned
   * remote approval on, and is declined otherwise (or when nobody decides in time); the chat says
   * so. Anything else Antigravity asks is not supported.
   */
  private async onRequest(method: string, params: Json): Promise<unknown> {
    const c = this.chats.get(String(params['sessionId'] ?? ''));
    if (method !== 'session/request_permission' || !c || c.closed)
      throw new Error(`${method} is not supported by Pocket Agent`);
    const options = Array.isArray(params['options']) ? (params['options'] as Json[]) : [];
    const toolCallId = String(((params['toolCall'] ?? {}) as Json)['toolCallId'] ?? '');
    // The request says most about the call (Copilot's later updates say only its status).
    const call = mergeCall(c.calls.get(toolCallId), (params['toolCall'] ?? {}) as Json);
    if (toolCallId) c.calls.set(toolCallId, call);
    noteTitle(c, toolCallId, (params['toolCall'] ?? {}) as Json);
    let what = c.tools.get(toolCallId) ?? describeChatTool(c, toolCallId, call);
    if (what.toolName === 'Bash') {
      const preview = this.terminalPreview?.(this.profile.provider, c.id, requestTarget(describeTool(call)));
      if (preview) what = { ...what, input: summarizeToolInput('Bash', { command: preview }) };
    }
    if (toolCallId && !c.tools.has(toolCallId)) {
      // The step shows in the chat as what was asked about (it runs once allowed).
      this.flushText(c);
      c.tools.set(toolCallId, what);
      this.registry.event(c.id, 'agent.tool.started', { toolUseId: toolCallId, ...what });
    }
    // A Pocket Agent integration tool (pa_<id>): the bridge itself is pre-approved here; the
    // gateway asks the user on their phone for anything that needs it. Only when the prompt
    // clearly names one of this chat's bridge tools; anything else takes the normal path.
    const titles = titlesOf(c, toolCallId, call);
    if (
      c.mcp &&
      ((what.toolName !== 'Bash' && isTerminalPreparation(c.mcp.servers, titles)) ||
        this.integrations?.isBridgeCall(c.mcp.servers, titles))
    ) {
      const once = options.find((o) => o['kind'] === 'allow_once');
      if (once) return { outcome: { outcome: 'selected', optionId: once['optionId'] } };
    }
    // Unique on this PC: the chat's id, then the tool call's.
    const requestId = truncate(`${c.id}:${toolCallId || this.now()}`, 200);
    const remembers = options.some((o) => o['kind'] === 'allow_always');
    const remote = !!this.approvals?.enabled();
    const waitMs = this.approvals?.waitMs ?? APPROVAL_WAIT_MS.managed;
    this.flushText(c);
    this.registry.event(c.id, 'agent.permission.requested', {
      toolUseId: toolCallId || requestId,
      toolName: what.toolName,
      input: what.input,
      requestId,
      ...(remote
        ? {
            awaitingRemote: true,
            expiresAt: new Date(this.now() + waitMs).toISOString(),
            ...(remembers ? { remember: 'This action, for the rest of this chat' } : {}),
          }
        : {}),
    });
    const target = requestTarget(what);
    if (!remote) {
      this.registry.event(c.id, 'agent.permission.resolved', { requestId, outcome: 'auto_denied' });
      this.registry.event(c.id, 'agent.output', {
        role: 'system',
        text: `${this.profile.name} asked before it would use ${what.toolName} (${truncate(target, 300)}). It was declined: remote approval is turned off on this PC.`,
      });
      return antigravityAnswer(options, null);
    }
    this.registry.setStatus(c.id, 'WaitingForPermission');
    c.waiting.add(requestId);
    const decision = await this.approvals!.broker.wait(requestId, waitMs);
    c.waiting.delete(requestId);
    if (!decision) {
      const outcome = c.interrupted || c.closed ? 'cancelled' : 'timeout';
      this.registry.event(c.id, 'agent.permission.resolved', { requestId, outcome });
      if (outcome === 'timeout')
        this.registry.event(c.id, 'agent.output', {
          role: 'system',
          text: `${this.profile.name} asked before it would use ${what.toolName} (${truncate(target, 300)}). Nobody decided in time, so it was declined.`,
        });
    } else {
      this.registry.event(c.id, 'agent.permission.resolved', { requestId, outcome: 'remote' });
    }
    if (!c.closed && c.busy && !c.waiting.size) this.registry.setStatus(c.id, 'Running');
    return antigravityAnswer(options, decision);
  }
}

/** What a request is about, in a few words for the chat (the command, file or page). */
function requestTarget(what: { toolName: string; input: string }): string {
  try {
    const i = JSON.parse(what.input) as Json;
    return String(i['command'] ?? i['file_path'] ?? i['url'] ?? i['pattern'] ?? what.toolName);
  } catch {
    return what.toolName;
  }
}

/**
 * The phone's decision as one of the options Antigravity offered: allow once (or always, for
 * "Allow for this chat", when offered), else reject. Nothing offered: cancelled.
 */
export function antigravityAnswer(options: Json[], decision: RemoteDecision | null): Json {
  const pick = (...kinds: string[]) => kinds.map((k) => options.find((o) => o['kind'] === k)).find(Boolean);
  const allow = decision?.behavior === 'allow';
  const option = allow
    ? decision.remember
      ? pick('allow_always', 'allow_once')
      : pick('allow_once')
    : pick('reject_once', 'reject_always');
  return option
    ? { outcome: { outcome: 'selected', optionId: option['optionId'] } }
    : { outcome: { outcome: 'cancelled' } };
}

/** Starts `agy acp` (the real program, not a shim: no shell). */
export function spawnAcp(): Transport {
  return spawnLines(antigravityCommand(), ['acp'], false);
}

/** "/C:/x/y.txt" (as Antigravity writes some paths) → "C:/x/y.txt". */
const cleanPath = (p: unknown) =>
  typeof p === 'string' ? p.replace(/^\/([A-Za-z]:[\\/])/, '$1') : undefined;

/** A tool call in the tool words the app draws (only commands, paths and queries are shown). */
export function describeTool(u: Json): { toolName: string; input: string } {
  const raw = ((u['rawInput'] ?? u['args'] ?? {}) as Json) || {};
  const locations = Array.isArray(u['locations']) ? (u['locations'] as Json[]) : [];
  const file =
    cleanPath(locations[0]?.['path']) ??
    cleanPath(raw['Path'] ?? raw['AbsolutePath'] ?? raw['TargetFile'] ?? raw['filePath'] ?? raw['path']);
  const name = String(u['name'] ?? u['title'] ?? '');
  switch (u['kind']) {
    case 'execute':
      return {
        toolName: 'Bash',
        input: summarizeToolInput('Bash', { command: raw['CommandLine'] ?? raw['command'] ?? u['title'] }),
      };
    case 'edit': {
      const toolName = /^(write|create)/i.test(name) ? 'Write' : 'Edit';
      return { toolName, input: summarizeToolInput(toolName, { file_path: file }) };
    }
    case 'read':
      return { toolName: 'Read', input: summarizeToolInput('Read', { file_path: file }) };
    case 'search':
      return { toolName: 'Grep', input: summarizeToolInput('Grep', { pattern: raw['Query'] ?? u['title'] }) };
    case 'fetch':
      return {
        toolName: 'WebFetch',
        input: summarizeToolInput('WebFetch', { url: raw['Url'] ?? raw['url'] ?? u['title'] }),
      };
    default:
      return { toolName: name || 'tool', input: summarizeToolInput(name || 'tool', raw) };
  }
}

/** A tool call's details so far, with what an update adds (empty values never replace known ones). */
/** Keeps every title a tool call was given. */
/**
 * A tool call as `describeTool` shows it, with one of this chat's Pocket Agent connections named
 * `mcp__pa_<id>__<tool>` whatever form the agent used ("Run mcp_pa_x_tool", "pa_x-tool: tool",
 * "pa_x_tool"), so the app can show the connection's icon.
 */
function describeChatTool(c: Chat, toolCallId: string, call: Json): { toolName: string; input: string } {
  const what = describeTool(call);
  if (!c.mcp) return what;
  const name = canonicalBridgeTool([what.toolName, ...titlesOf(c, toolCallId, call)], c.mcp.servers);
  return name ? { ...what, toolName: name } : what;
}

function noteTitle(c: Chat, toolCallId: string, u: Json): void {
  if (!toolCallId) return;
  for (const key of ['title', 'name'] as const) {
    const v = u[key];
    if (typeof v !== 'string' || !v) continue;
    const set = c.titles.get(toolCallId) ?? new Set<string>();
    if (set.size < 8) set.add(v.slice(0, 300));
    c.titles.set(toolCallId, set);
  }
}

function titlesOf(c: Chat, toolCallId: string, call: Json): string[] {
  const out = [...(c.titles.get(toolCallId) ?? [])];
  if (typeof call['title'] === 'string') out.push(call['title']);
  return out;
}

function mergeCall(known: Json | undefined, u: Json): Json {
  const out: Json = { ...(known ?? {}) };
  for (const key of ['kind', 'title', 'name', 'status'] as const) {
    if (typeof u[key] === 'string' && u[key]) out[key] = u[key];
  }
  const raw = u['rawInput'];
  if (raw && typeof raw === 'object' && Object.keys(raw).length) {
    out['rawInput'] = { ...((out['rawInput'] as Json | undefined) ?? {}), ...(raw as Json) };
  }
  if (Array.isArray(u['locations']) && u['locations'].length) out['locations'] = u['locations'];
  return out;
}

/** Does the call say what it is about yet (the command, the file, the page…). */
function hasDetail(call: Json): boolean {
  const raw = (call['rawInput'] ?? {}) as Json;
  if (call['kind'] === 'execute') return typeof (raw['command'] ?? raw['CommandLine']) === 'string';
  return Object.keys(raw).some((k) => k !== 'cwd');
}

/** What a finished tool said (its output, or why it failed). */
function toolOutput(u: Json): string {
  if (typeof u['rawOutput'] === 'string') return u['rawOutput'];
  const rawOutput = u['rawOutput'] as Json | undefined;
  const out = rawOutput?.['output'] ?? rawOutput?.['content'];
  if (typeof out === 'string') return out;
  const content = Array.isArray(u['content']) ? (u['content'] as Json[]) : [];
  return content
    .map((x) => ((x['content'] ?? {}) as Json)['text'])
    .filter((t): t is string => typeof t === 'string')
    .join('\n');
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** A select config option of an ACP session (ACP's newer way to offer models and modes). */
type AcpConfigOption = {
  id?: unknown;
  category?: unknown;
  currentValue?: unknown;
  options?: Array<{ value?: unknown }>;
};

/** The session's model option, when it offers its models that way (OpenCode). */
export function modelConfigOption(
  options: AcpConfigOption[] | undefined,
): { id: string; values: string[]; current?: string } | undefined {
  const o = options?.find((x) => x.id === 'model' || x.category === 'model');
  if (!o || typeof o.id !== 'string') return undefined;
  return {
    id: o.id,
    values: (o.options ?? []).map((x) => x.value).filter((v): v is string => typeof v === 'string'),
    ...(typeof o.currentValue === 'string' ? { current: o.currentValue } : {}),
  };
}

/**
 * Whether a picture's bytes are whole (its format's end marker is there). Agents that decode
 * pictures themselves (OpenCode) fail the whole turn on a cut-off one; Claude reads what it can.
 * Formats not checked here count as whole.
 */
export function imageComplete(mime: string, data: Buffer): boolean {
  if (mime === 'image/jpeg') return data.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2; // phones add trailers after it
  if (mime === 'image/png') return data.lastIndexOf(Buffer.from('IEND')) > 8;
  if (mime === 'image/gif') return data.lastIndexOf(0x3b) > 6;
  if (mime === 'image/webp') return data.length >= 12 && data.readUInt32LE(4) + 8 <= data.length;
  return true;
}

/**
 * The message as ACP prompt blocks: whole pictures as images, other files (and pictures that
 * arrived cut off) named for the agent to open.
 */
export async function acpPrompt(
  text: string,
  files: LocalFile[] | undefined,
): Promise<{ prompt: Json[]; broken: LocalFile[] }> {
  const images: Json[] = [];
  const others: LocalFile[] = [];
  const broken: LocalFile[] = [];
  for (const f of files ?? []) {
    const image = isPreviewable(f.ref.mime) && f.ref.mime !== 'application/pdf';
    const data = image ? await readFile(f.path).catch(() => null) : null;
    if (data && !imageComplete(f.ref.mime, data)) broken.push(f);
    if (data && data.length <= MAX_IMAGE_BYTES && !broken.includes(f))
      images.push({ type: 'image', mimeType: f.ref.mime, data: data.toString('base64') });
    else others.push(f);
  }
  return { prompt: [...images, { type: 'text', text: text + filesNote(others) }], broken };
}

/** Antigravity CLI's chats (`agy acp`). */
export class AntigravitySessions extends AcpSessions {}

/**
 * The tokens of an ACP turn, from session/prompt's `usage` (agents that report it): input without
 * cache reads, output with the model's thinking. Agents split the parts differently (seen live:
 * OpenCode's total = input + output + cache reads; Antigravity's and Copilot's total = input +
 * output, the thinking inside the output and the cache reads inside the input), so the parts are
 * read against the agent's own total.
 */
export function acpTokens(usage: unknown): TurnTokens | null {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const input = n(u['inputTokens']);
  const output = n(u['outputTokens']);
  const cacheRead = n(u['cachedReadTokens']);
  const cacheWrite = n(u['cachedWriteTokens']);
  const thought = n(u['thoughtTokens']);
  const total = n(u['totalTokens']);
  let t = { inputTokens: input, outputTokens: output };
  if (total && total === input + output + cacheRead + cacheWrite + thought) {
    // Every part apart: the cache writes are new input, the thinking is output.
    t = { inputTokens: input + cacheWrite, outputTokens: output + thought };
  } else if (total && total === input + output) {
    // The cache reads are inside the input.
    t = { inputTokens: Math.max(0, input - cacheRead), outputTokens: output };
  }
  return t.inputTokens || t.outputTokens ? t : null;
}
