import {
  APPROVAL_WAIT_MS,
  isPreviewable,
  type SessionCapabilities,
  type TurnEffort,
  type TurnMode,
} from '@pocket-agent/protocol';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { filesNote, type LocalFile } from '../../attachments.js';
import { truncate, truncateMessage, type SessionRegistry } from '../../sessions/registry.js';
import { summarizeToolInput, summarizeToolOutput } from '../claude-code/summarize.js';
import type { CommandAck } from '../claude-code/instructions.js';
import type { ManagedApprovalOptions } from '../claude-code/managed.js';
import type { ManagedRuntime } from '../types.js';
import { codexAnswer, isCodexApproval, readCodexRequest } from './approvals.js';
import { AppServerClient, type Transport } from './rpc.js';
import { codexConfig, type AgentIntegrations, type ChatServers } from '../../integrations/agent-servers.js';
import { addTokens, reportTurnUsage, type TurnTokens } from '../../sessions/turn-usage.js';
import {
  CONNECT_TIP,
  EMAIL_DRAFT_TIP,
  LINK_TIP,
  SHELL_TIP,
  WORKFLOW_TIP,
} from '../claude-code/app-context.js';

/**
 * Chats with Codex that this PC runs for Pocket Agent, through one `codex app-server` process
 * (started when the first chat starts). Each Codex thread is one chat; its id is the chat's id.
 * Messages wait in the chat's queue and run one turn at a time, like Claude Code's.
 *
 * Codex works in its sandbox (it may edit files in the project; anything more needs approval).
 * Such a request goes to the phone when the PC owner turned remote approval on (like Claude
 * Code's); otherwise, or when nobody decides in time, it is declined and the chat says so.
 * Nothing ever runs with less protection than Codex's own default.
 */

/** What a Codex chat can do from the phone (remote approval: when the PC owner turned it on). */
export const CODEX_CAPABILITIES: SessionCapabilities = {
  monitor: true,
  remoteApproval: false,
  instructAnytime: true,
  instructBetweenTurns: true,
  interrupt: true,
};

/** Codex is told the user is on their phone (like Claude Code's app context). */
export const CODEX_APP_CONTEXT = `The user is talking to you through Pocket Agent, a phone app that controls this Codex session remotely. They are away from this PC.

- They can't see this PC: not its screen, editor, browser or terminal, and they can't click a dialog on it. Don't ask them to open, run or look at something here. Do it yourself, or say plainly what is blocked.
- They read your replies on a phone. Lead with the outcome, keep it short, and avoid wide tables and long code dumps unless they ask.
- They can attach photos and files to a message; those arrive with it.
- They can't open files on this PC from the phone. When you produce something to look at, say what it is and where you saved it.
${SHELL_TIP}
${LINK_TIP}
${EMAIL_DRAFT_TIP}
${CONNECT_TIP}
${WORKFLOW_TIP}`;

type Json = Record<string, unknown>;

/**
 * A mode chosen in the app as Codex's own settings. Auto is Codex's default (work in the
 * project, ask for anything more); Manual asks before most commands; Plan only reads and asks
 * before any change. Never "full access": nothing runs with less protection than Codex's default.
 */
export function codexPolicy(mode: TurnMode | undefined): {
  approvalPolicy: 'untrusted' | 'on-request';
  sandbox: 'read-only' | 'workspace-write';
  sandboxPolicy: Json;
} {
  const sandbox = mode === 'plan' ? 'read-only' : 'workspace-write';
  return {
    approvalPolicy: mode === 'default' ? 'untrusted' : 'on-request',
    sandbox,
    sandboxPolicy:
      sandbox === 'read-only'
        ? { type: 'readOnly', networkAccess: false }
        : {
            type: 'workspaceWrite',
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
  };
}

interface Instruction {
  text: string;
  commandId?: string;
  /** Plain instructions expire; the message that starts the chat doesn't (already Executing). */
  expiresAt?: number;
  model?: string;
  effort?: TurnEffort;
  permissionMode?: TurnMode;
  files?: LocalFile[];
}

interface Thread {
  id: string;
  /** Pocket Agent integration bridges this thread was given (MCP servers pa_<id>). */
  mcp?: ChatServers | null;
  inbox: Instruction[];
  current: Instruction | null;
  /** The running turn (null: idle). */
  turnId: string | null;
  /** The agent message item whose words are being streamed as the reply's draft. */
  draftItem?: string;
  /** A turn was asked for and hasn't started yet. */
  starting: boolean;
  interrupted: boolean;
  closed: boolean;
  /** The error already shown for the running turn (its end repeats it). */
  lastError?: string;
  /** Model, effort and mode for the next turns (the last ones chosen). */
  model?: string;
  effort?: TurnEffort;
  mode?: TurnMode;
  /** Files of the running turn's file changes, by item (a file change request names only its item). */
  files: Map<string, string[]>;
  /** Approval requests waiting for the phone. */
  waiting: Set<string>;
  /** Tokens of the running turn so far (each model request's own count, summed). */
  tokens?: TurnTokens | null;
  /** The thread's running total as last reported (input without cached, output). */
  usageTotal?: TurnTokens;
  /** A connection was made during the chat: the thread is reloaded with it before its next turn. */
  reloadMcp?: boolean;
}

/** What a Codex chat needs to be picked up again by the next runtime (session hosts, Phase 4a). */
interface SavedThread {
  id: string;
  projectPath: string;
  model?: string;
  effort?: TurnEffort;
  mode?: TurnMode;
  turnId: string | null;
  commandId?: string;
  mcp?: ChatServers | null;
}

/** A transport to an app-server that may have outlived an earlier runtime (a session host). */
type MaybeHosted = Transport & { fresh?: boolean; detach?: () => void; resume?: () => void };

export class CodexSessions implements ManagedRuntime {
  private readonly threads = new Map<string, Thread>();
  private client: Promise<AppServerClient> | null = null;
  private transport: MaybeHosted | null = null;
  /** Letting go of a session host (a restart): its chats go on without this runtime. */
  private detaching = false;
  /** Taking chats over: replayed lines wait until the chats are back (see reattach). */
  private reattaching = false;
  /** Where the chats' state is kept for the next runtime (only with a session host). */
  stateFile: string | null = null;
  private readonly projectPaths = new Map<string, string>();
  /** This PC's MCP integrations, given to each thread as stdio bridges (per-thread config). */
  integrations: AgentIntegrations | null = null;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly connect: () => MaybeHosted | Promise<MaybeHosted>,
    private readonly version: string,
    private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => undefined,
    private readonly ack: CommandAck = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly approvals?: ManagedApprovalOptions,
  ) {}

  /** Remote approval only when the PC owner turned it on. */
  /**
   * A connection was made in this chat (connect-in-chat P3): its tools are loaded before the next message, in this
   * same app-server (thread/unsubscribe, then thread/resume with the new servers; spike 2026-12-14, 3/3).
   */
  reloadServers(id: string): boolean {
    const t = this.threads.get(id);
    if (!t || t.closed || !this.integrations) return false;
    t.reloadMcp = true;
    return true;
  }

  /** Reloads a thread with its chat's current servers. On failure it is opened again as it was. */
  private async reloadMcp(t: Thread, client: AppServerClient): Promise<void> {
    t.reloadMcp = false;
    const next = this.integrations?.refresh('codex', t.mcp);
    if (!next) return;
    const { approvalPolicy, sandbox } = codexPolicy(t.mode);
    const resume = (servers: ChatServers) =>
      client.request('thread/resume', {
        threadId: t.id,
        approvalPolicy,
        sandbox,
        config: codexConfig(servers.servers),
        ...(t.model ? { model: t.model } : {}),
        developerInstructions: CODEX_APP_CONTEXT,
        excludeTurns: true,
      });
    try {
      await client.request('thread/unsubscribe', { threadId: t.id });
      await resume(next);
      t.mcp = next;
    } catch (err) {
      this.log('warn', `codex: reloading ${t.id} with its new connection failed: ${(err as Error).message}`);
      // Never left unloaded: opened again with the servers it had.
      if (t.mcp) await resume(t.mcp).catch(() => undefined);
      this.registry.event(t.id, 'agent.output', {
        role: 'system',
        text: 'The new connection’s tools couldn’t be loaded into this chat. They come with a new chat.',
      });
    }
  }

  capabilities(): SessionCapabilities {
    return { ...CODEX_CAPABILITIES, remoteApproval: this.approvals?.enabled() ?? false };
  }

  isManaged = (id: string) => this.threads.has(id);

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
    const client = await this.ensureClient();
    // Codex's own default protection (Auto) unless another mode was chosen: never less.
    const { approvalPolicy, sandbox } = codexPolicy(input.permissionMode);
    const mcp = this.integrations?.forChat('codex') ?? null;
    const settings = {
      approvalPolicy,
      sandbox,
      ...(mcp ? { config: codexConfig(mcp.servers) } : {}),
      ...(input.model ? { model: input.model } : {}),
      developerInstructions: CODEX_APP_CONTEXT,
    };
    let started: { thread: { id: string }; model?: string; cwd?: string };
    let projectPath: string;
    if (input.resumeSessionId) {
      // An ended chat continues: Codex reloads the thread (its whole conversation) from its own
      // history on this PC, in the folder it ran in.
      started = await client.request('thread/resume', {
        threadId: input.resumeSessionId,
        ...settings,
        excludeTurns: true,
      });
      projectPath = path.resolve(started.cwd ?? input.projectPath);
    } else {
      projectPath = path.resolve(input.projectPath);
      const st = await stat(projectPath).catch(() => null);
      if (!st?.isDirectory()) throw new Error(`Not a directory: ${projectPath}`);
      started = await client.request('thread/start', { cwd: projectPath, ...settings });
    }
    const id = started.thread.id;
    this.projectPaths.set(id, projectPath);
    if (mcp) this.integrations?.bind(mcp.ref, id);
    const t: Thread = {
      id,
      mcp,
      inbox: [],
      current: null,
      turnId: null,
      starting: false,
      interrupted: false,
      closed: false,
      files: new Map(),
      waiting: new Set(),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.permissionMode ? { mode: input.permissionMode } : {}),
    };
    this.threads.set(id, t);
    this.registry.announce(
      {
        externalSessionId: id,
        provider: 'codex',
        mode: 'managed',
        projectPath,
        status: 'Starting',
        capabilities: this.capabilities(),
        metadata: {
          entrypoint: 'pocket-agent',
          ...((input.model ?? started.model) ? { model: (input.model ?? started.model)! } : {}),
        },
      },
      'managed',
    );
    // The session.start command is already reported Executing by the caller (with the new id).
    t.inbox.push({
      text: input.prompt,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
    });
    void this.pump(t);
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
    const t = this.threads.get(id);
    if (!t || t.closed) return false;
    t.inbox.push({ text, ...(command ?? {}) });
    if (command?.commandId) this.ack(command.commandId, 'Accepted');
    void this.pump(t);
    return true;
  }

  /** A new model or mode applies from the next turn (Codex takes its settings per turn). */
  async configure(id: string, change: { permissionMode?: TurnMode; model?: string }): Promise<boolean> {
    const t = this.threads.get(id);
    if (!t || t.closed) return false;
    if (change.model) t.model = change.model;
    if (change.permissionMode) t.mode = change.permissionMode;
    return true;
  }

  async interrupt(id: string): Promise<boolean> {
    const t = this.threads.get(id);
    if (!t || t.closed) return false;
    if (!t.turnId) return true; // idle: nothing to stop
    t.interrupted = true;
    this.cancelWaiting(t);
    const client = await this.client;
    await client?.request('turn/interrupt', { threadId: id, turnId: t.turnId }).catch((err: Error) => {
      this.log('warn', `codex interrupt ${id}: ${err.message}`);
    });
    return true;
  }

  /** Ends the chat here: what waits never runs; the thread stays in Codex's own history. */
  async stop(id: string): Promise<boolean> {
    const t = this.threads.get(id);
    if (!t) return false;
    if (t.turnId) await this.interrupt(id);
    const client = await this.client;
    await client?.request('thread/unsubscribe', { threadId: id }).catch(() => undefined);
    this.close(t, 'stopped');
    return true;
  }

  /** Saves the chats for the next runtime (with a session host only). */
  private save(): void {
    if (!this.stateFile || this.detaching) return;
    const saved: SavedThread[] = [...this.threads.values()].map((t) => ({
      id: t.id,
      projectPath: this.projectPaths.get(t.id) ?? '',
      ...(t.model ? { model: t.model } : {}),
      ...(t.effort ? { effort: t.effort } : {}),
      ...(t.mode ? { mode: t.mode } : {}),
      turnId: t.turnId,
      ...(t.current?.commandId ? { commandId: t.current.commandId } : {}),
      ...(t.mcp ? { mcp: t.mcp } : {}),
    }));
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(saved));
      renameSync(`${this.stateFile}.tmp`, this.stateFile);
    } catch (err) {
      this.log('warn', `could not save the Codex chats: ${(err as Error).message}`);
    }
  }

  /**
   * After a runtime restart: if the app-server (in its session host) outlived the last runtime,
   * its chats are taken over as they are, running turns included. Returns the chats picked up and
   * the commands still running in them (not to be reported interrupted).
   */
  async reattach(
    runningHint: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ chats: string[]; running: string[] }> {
    const none = { chats: [], running: [] };
    if (!this.stateFile) return none;
    let saved: SavedThread[];
    try {
      saved = JSON.parse(readFileSync(this.stateFile, 'utf8')) as SavedThread[];
    } catch {
      return none;
    }
    if (!saved.length) return none;
    this.reattaching = true;
    try {
      await this.ensureClient();
    } finally {
      this.reattaching = false;
    }
    if (this.transport?.fresh !== false) {
      // A new app-server: the old chats ended with the old one (reported interrupted by the caller).
      this.transport?.resume?.();
      this.save();
      return none;
    }
    const running: string[] = [];
    for (const s of saved) {
      // The command the server still considers running wins over the saved state.
      const commandId = runningHint.get(s.id) ?? s.commandId;
      const t: Thread = {
        id: s.id,
        mcp: s.mcp ?? null,
        inbox: [],
        current: commandId ? { text: '', commandId } : null,
        turnId: s.turnId ?? (runningHint.has(s.id) ? 'replayed' : null),
        starting: false,
        interrupted: false,
        closed: false,
        files: new Map(),
        waiting: new Set(),
        ...(s.model ? { model: s.model } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.mode ? { mode: s.mode } : {}),
      };
      this.threads.set(s.id, t);
      this.projectPaths.set(s.id, s.projectPath);
      if (s.mcp) this.integrations?.restore(s.mcp.ref, 'codex', s.id);
      if (t.turnId && commandId) running.push(commandId);
      this.registry.announce(
        {
          externalSessionId: s.id,
          provider: 'codex',
          mode: 'managed',
          projectPath: s.projectPath,
          status: s.turnId ? 'Running' : 'WaitingForInput',
          capabilities: this.capabilities(),
          metadata: { entrypoint: 'pocket-agent', ...(s.model ? { model: s.model } : {}) },
        },
        'managed',
      );
    }
    // Now what happened while no runtime was there: turns that ended, replies, approvals asked.
    this.transport?.resume?.();
    this.log(
      'info',
      `picked up ${saved.length} Codex chat(s) that kept running (${running.length} turn(s) in progress)`,
    );
    return { chats: saved.map((s) => s.id), running };
  }

  /** The runtime is restarting: chats keep running in the session host (if there is one). */
  detachAll(): boolean {
    if (!this.transport?.detach || !this.stateFile) return false;
    this.save();
    this.detaching = true;
    this.transport.detach();
    return true;
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.threads.keys()]) await this.stop(id);
    const client = await this.client?.catch(() => null);
    client?.close();
    this.client = null;
  }

  withdraw(commandId: string): boolean {
    for (const t of this.threads.values()) {
      const i = t.inbox.findIndex((x) => x.commandId === commandId);
      if (i < 0) continue;
      t.inbox.splice(i, 1);
      this.ack(commandId, 'Failed', { error: 'withdrawn' });
      return true;
    }
    return false;
  }

  // ── The app-server ─────────────────────────────────────────────────────────

  private ensureClient(): Promise<AppServerClient> {
    this.client ??= (async () => {
      const transport = await this.connect();
      this.transport = transport;
      const client = new AppServerClient(
        transport,
        {
          notification: (method, params) => this.onNotification(method, params),
          request: (method, params) => this.onRequest(method, params),
          closed: (reason) => {
            this.client = null;
            this.transport = null;
            if (this.detaching) return; // the host keeps the chats for the next runtime
            this.log('warn', `codex app-server ${reason}`);
            for (const t of [...this.threads.values()]) this.close(t, 'error');
          },
        },
        this.log,
      );
      try {
        await client.initialize(this.version);
        if (!this.reattaching) transport.resume?.();
      } catch (err) {
        client.close();
        this.client = null;
        throw err;
      }
      return client;
    })();
    return this.client;
  }

  /** Runs the next waiting message when the chat is free. */
  private async pump(t: Thread): Promise<void> {
    while (!t.closed && !t.turnId && !t.starting && t.inbox.length) {
      const item = t.inbox.shift()!;
      if (item.expiresAt !== undefined && item.expiresAt <= this.now()) {
        if (item.commandId) this.ack(item.commandId, 'Expired');
        continue; // never run an instruction late
      }
      t.current = item;
      t.starting = true;
      t.interrupted = false;
      t.lastError = undefined;
      if (item.model) t.model = item.model;
      if (item.effort) t.effort = item.effort;
      if (item.permissionMode) t.mode = item.permissionMode;
      // session.start was already reported Executing; plain instructions are reported now.
      if (item.commandId && item.expiresAt !== undefined) this.ack(item.commandId, 'Executing');
      this.registry.event(t.id, 'agent.output', {
        role: 'user',
        text: truncateMessage(item.text),
        ...(item.commandId ? { commandId: item.commandId } : {}),
      });
      this.registry.setStatus(t.id, 'Running', truncate(item.text.trim().split(/\r?\n/)[0] ?? '', 200));
      try {
        const client = await this.ensureClient();
        if (t.reloadMcp) await this.reloadMcp(t, client);
        const res = await client.request<{ turn: { id: string } }>('turn/start', {
          threadId: t.id,
          input: codexInput(item.text, item.files),
          ...(t.model ? { model: t.model } : {}),
          ...(t.effort ? { effort: t.effort } : {}),
          // The chat's mode, every turn (a chat that never chose one keeps Codex's default).
          ...(t.mode
            ? (({ approvalPolicy, sandboxPolicy }) => ({ approvalPolicy, sandboxPolicy }))(
                codexPolicy(t.mode),
              )
            : {}),
        });
        t.turnId ??= res.turn.id;
        this.save();
      } catch (err) {
        this.registry.event(t.id, 'agent.error', { message: truncate((err as Error).message) });
        this.registry.setStatus(t.id, 'Failed');
        this.finishTurn(t, 'Failed', 'turn_start_failed');
      } finally {
        t.starting = false;
      }
    }
  }

  /** Stops waiting for the phone on this chat's requests (they are declined). */
  private cancelWaiting(t: Thread): void {
    for (const requestId of [...t.waiting]) this.approvals?.broker.cancel(requestId);
  }

  private finishTurn(t: Thread, outcome: 'Completed' | 'Failed', error?: string): void {
    this.cancelWaiting(t);
    t.files.clear();
    if (t.current?.commandId) this.ack(t.current.commandId, outcome, error ? { error } : {});
    t.current = null;
    t.turnId = null;
    this.save();
    void this.pump(t);
  }

  private close(t: Thread, reason: string): void {
    if (t.closed) return;
    t.closed = true;
    if (t.mcp) this.integrations?.release(t.mcp.ref);
    this.cancelWaiting(t);
    // The one running when the chat ended may have done part of its work: never "not run".
    if (t.current?.commandId)
      this.ack(t.current.commandId, 'Failed', { error: `session_${reason}_during_turn` });
    for (const item of t.inbox)
      if (item.commandId) this.ack(item.commandId, 'Failed', { error: `session_${reason}` });
    t.inbox = [];
    this.threads.delete(t.id);
    this.projectPaths.delete(t.id);
    this.save();
    this.registry.end(t.id, reason);
  }

  private onNotification(method: string, params: Json): void {
    const t = this.threads.get(String(params['threadId'] ?? ''));
    if (!t) return;
    switch (method) {
      case 'turn/started':
        t.turnId = String((params['turn'] as Json | undefined)?.['id'] ?? t.turnId ?? '');
        t.tokens = null;
        return;
      case 'thread/tokenUsage/updated': {
        // Counted from the thread's running total: what it grew by since the last update, so an
        // update sent twice adds nothing. The first one seen (a resumed thread's total includes
        // its earlier turns) counts only its latest request (`last`). OpenAI counts the cached
        // part inside the input, and the reasoning inside the output.
        const usage = (params['tokenUsage'] ?? {}) as Json;
        const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0);
        const ours = (b: Json | undefined): TurnTokens | null =>
          b
            ? {
                inputTokens: Math.max(0, n(b['inputTokens']) - n(b['cachedInputTokens'])),
                outputTokens: n(b['outputTokens']),
              }
            : null;
        const total = ours(usage['total'] as Json | undefined);
        const before = t.usageTotal;
        let grew: TurnTokens | null;
        if (total && before) {
          grew = {
            inputTokens: total.inputTokens - before.inputTokens,
            outputTokens: total.outputTokens - before.outputTokens,
          };
          // Went down (a new thread total): only its latest request is known to be new.
          if (grew.inputTokens < 0 || grew.outputTokens < 0) grew = ours(usage['last'] as Json | undefined);
        } else {
          grew = ours(usage['last'] as Json | undefined);
        }
        if (total) t.usageTotal = total;
        if (!grew || (!grew.inputTokens && !grew.outputTokens)) return;
        const running = !!t.turnId && (!params['turnId'] || params['turnId'] === t.turnId);
        // Late (its turn already ended): reported on its own; the chat adds it to that turn.
        if (running) t.tokens = addTokens(t.tokens, grew);
        else reportTurnUsage(this.registry, t.id, grew);
        return;
      }
      case 'item/started': {
        const item = params['item'] as Json | undefined;
        if (item?.['type'] === 'fileChange' && Array.isArray(item['changes'])) {
          const paths = (item['changes'] as Json[]).map((c) => String(c['path'] ?? '')).filter(Boolean);
          t.files.set(String(item['id'] ?? ''), paths);
        }
        return reportItem(this.registry, t.id, item, 'started');
      }
      case 'item/agentMessage/delta': {
        // Codex's words as they are written: the reply's draft for the app (its item/completed
        // makes it final). A new message item starts a new draft.
        const itemId = String(params['itemId'] ?? '');
        if (itemId !== t.draftItem) {
          t.draftItem = itemId;
          this.registry.resetDraft(t.id);
        }
        if (typeof params['delta'] === 'string') this.registry.appendDraft(t.id, params['delta']);
        return;
      }
      case 'item/completed':
        return reportItem(this.registry, t.id, params['item'] as Json, 'completed');
      case 'error': {
        if (params['willRetry'] === true) return;
        const error = params['error'] as Json | undefined;
        t.lastError = truncate(String(error?.['message'] ?? 'Codex error'));
        this.registry.event(t.id, 'agent.error', { message: t.lastError });
        return;
      }
      case 'turn/completed': {
        const turn = (params['turn'] ?? {}) as Json;
        const status = String(turn['status'] ?? '');
        reportTurnUsage(this.registry, t.id, t.tokens);
        t.tokens = null;
        if (status === 'completed') {
          this.registry.setStatus(t.id, 'WaitingForInput');
          this.finishTurn(t, 'Completed');
        } else if (status === 'interrupted' || t.interrupted) {
          this.registry.event(t.id, 'agent.output', { role: 'system', text: 'Turn interrupted remotely' });
          this.registry.setStatus(t.id, 'WaitingForInput');
          this.finishTurn(t, 'Failed', 'interrupted');
        } else {
          const error = turn['error'] as Json | null | undefined;
          const message = truncate(String(error?.['message'] ?? `Turn ended: ${status || 'failed'}`));
          // Already said by Codex's error notice: not twice.
          if (message !== t.lastError) this.registry.event(t.id, 'agent.error', { message });
          this.registry.setStatus(t.id, 'Failed');
          this.finishTurn(t, 'Failed', status || 'failed');
        }
        return;
      }
      default:
    }
  }

  /**
   * Requests from Codex. Going beyond its sandbox goes to the phone when the PC owner turned remote
   * approval on, and is declined otherwise (or when nobody decides in time); the chat says so.
   * Anything else Codex asks is not supported (answered with an error).
   */
  private async onRequest(method: string, params: Json): Promise<unknown> {
    const t = this.threads.get(String(params['threadId'] ?? ''));
    // Codex asks before running an MCP tool (an elicitation). For this thread's own Pocket Agent
    // bridge servers the bridge is pre-approved (the gateway asks the user itself); any other
    // server's question is declined. Pending end-to-end verification (Codex sign-in, 2026-12-06).
    if (method === 'mcpServer/elicitation/request') {
      const server = String(params['serverName'] ?? '');
      const ours = !!t && !t.closed && !!t.mcp?.servers.some((x) => x.name === server);
      return ours ? { action: 'accept', content: {} } : { action: 'decline' };
    }
    if (!isCodexApproval(method) || !t || t.closed) {
      throw new Error(`${method} is not supported by Pocket Agent`);
    }
    const req = readCodexRequest(method, params, t.files.get(String(params['itemId'] ?? '')));
    const remote = !!this.approvals?.enabled();
    const waitMs = this.approvals?.waitMs ?? APPROVAL_WAIT_MS.managed;
    // Keyed by Codex's own request id: asked again after a restart (session host), it is the same
    // request, so the phone gets it once.
    const key = `perm:${t.id}:${req.requestId}`;
    this.registry.withEventKey(`${key}:asked`, () =>
      this.registry.event(t.id, 'agent.permission.requested', {
        toolUseId: req.itemId || req.requestId,
        toolName: req.toolName,
        input: req.input,
        requestId: req.requestId,
        ...(remote
          ? {
              awaitingRemote: true,
              expiresAt: new Date(this.now() + waitMs).toISOString(),
              remember: req.remember,
            }
          : {}),
      }),
    );
    if (!remote) {
      this.registry.event(t.id, 'agent.permission.resolved', {
        requestId: req.requestId,
        outcome: 'auto_denied',
      });
      this.registry.event(t.id, 'agent.output', {
        role: 'system',
        text: `Codex asked to ${req.what}, beyond what its sandbox allows. It was declined: remote approval is turned off on this PC.`,
      });
      return codexAnswer(method, params, null);
    }
    this.registry.setStatus(t.id, 'WaitingForPermission');
    t.waiting.add(req.requestId);
    const decision = await this.approvals!.broker.wait(req.requestId, waitMs);
    t.waiting.delete(req.requestId);
    // The runtime is letting go (a restart): Codex keeps waiting in its host and the next runtime
    // asks again. Nothing is reported or answered from here.
    if (this.detaching) return new Promise<never>(() => undefined);
    if (!decision) {
      const outcome = t.interrupted || t.closed ? 'cancelled' : 'timeout';
      this.registry.withEventKey(`${key}:resolved`, () =>
        this.registry.event(t.id, 'agent.permission.resolved', { requestId: req.requestId, outcome }),
      );
      if (outcome === 'timeout') {
        this.registry.event(t.id, 'agent.output', {
          role: 'system',
          text: `Codex asked to ${req.what}. Nobody decided in time, so it was declined.`,
        });
      }
    } else {
      this.registry.withEventKey(`${key}:resolved`, () =>
        this.registry.event(t.id, 'agent.permission.resolved', {
          requestId: req.requestId,
          outcome: 'remote',
        }),
      );
    }
    if (!t.closed && t.turnId && !t.waiting.size) this.registry.setStatus(t.id, 'Running');
    return codexAnswer(method, params, decision);
  }
}

/** The message as Codex input: pictures as images, other files named for Codex to open. */
export function codexInput(text: string, files: LocalFile[] | undefined): Json[] {
  const images = (files ?? []).filter((f) => isPreviewable(f.ref.mime) && f.ref.mime !== 'application/pdf');
  const others = (files ?? []).filter((f) => !images.includes(f));
  return [
    ...images.map((f) => ({ type: 'localImage', path: f.path })),
    { type: 'text', text: text + filesNote(others), text_elements: [] },
  ];
}

/**
 * Codex's items as the chat's events, in the tool words the app already draws: a command is
 * "Bash", a changed file "Edit" (a new one "Write"), an MCP tool `mcp__<server>__<tool>`.
 * Only commands, paths and summaries leave the PC, never file contents.
 */
export function reportItem(
  registry: SessionRegistry,
  id: string,
  item: Json | undefined,
  phase: 'started' | 'completed',
): void {
  if (!item) return;
  const itemId = String(item['id'] ?? '');
  const status = String(item['status'] ?? '');
  const failed = status === 'failed' || status === 'declined';
  const tool = (toolUseId: string, toolName: string, input: unknown, output?: string, error?: string) => {
    const base = { toolUseId, toolName, input: summarizeToolInput(toolName, input) };
    if (phase === 'started') return registry.event(id, 'agent.tool.started', base);
    if (failed)
      return registry.event(id, 'agent.tool.failed', { ...base, error: truncate(error || status, 2000) });
    registry.event(id, 'agent.tool.completed', { ...base, output: output ?? '' });
  };
  switch (item['type']) {
    case 'agentMessage': {
      const text = String(item['text'] ?? '');
      if (phase === 'completed' && text.trim())
        registry.event(id, 'agent.output', { role: 'assistant', text: truncateMessage(text) });
      return;
    }
    case 'commandExecution': {
      const out = String(item['aggregatedOutput'] ?? '');
      return tool(
        itemId,
        'Bash',
        { command: item['command'] },
        summarizeToolOutput('Bash', { stdout: out }),
        status === 'declined' ? 'Declined' : `Exit code ${String(item['exitCode'] ?? '?')}\n${out}`,
      );
    }
    case 'fileChange': {
      const changes = Array.isArray(item['changes']) ? (item['changes'] as Json[]) : [];
      changes.slice(0, 20).forEach((c, i) => {
        const kind = (c['kind'] as Json | undefined)?.['type'];
        tool(
          `${itemId}:${i}`,
          kind === 'add' ? 'Write' : 'Edit',
          { file_path: c['path'] },
          undefined,
          status === 'declined' ? 'Declined' : 'The change could not be applied',
        );
      });
      return;
    }
    case 'mcpToolCall':
      return tool(itemId, `mcp__${String(item['server'] ?? 'mcp')}__${String(item['tool'] ?? 'tool')}`, {});
    case 'webSearch':
      return tool(itemId, 'WebSearch', { query: item['query'] });
    case 'imageView':
      // Codex looks at a picture on the PC (the path only; the picture stays there).
      return tool(itemId, 'Read', { file_path: item['path'] });
    case 'imageGeneration': {
      // A picture Codex made: where it was saved, or why it failed.
      const saved = typeof item['savedPath'] === 'string' ? item['savedPath'] : undefined;
      const failure = (item['failure'] as Json | null | undefined)?.['message'];
      return tool(
        itemId,
        'ImageGeneration',
        { description: item['revisedPrompt'] },
        saved ? `Saved to ${saved}` : '',
        typeof failure === 'string' ? failure : 'The picture could not be made',
      );
    }
    default:
  }
}
