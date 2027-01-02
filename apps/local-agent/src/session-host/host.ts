import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import type net from 'node:net';
import type { Transport } from '../providers/codex/rpc.js';
import { HOST_PROTOCOL, type HostKind } from './protocol.js';

/**
 * The relay inside a session host (see protocol.ts): one agent process on one side, at most one
 * runtime connection on the other.
 *
 * - Every agent line is numbered and kept until the runtime acknowledges it; a runtime that went
 *   away gets everything after its last acknowledgement, in order. (The runtime derives its event
 *   ids from these numbers, so a line handled twice still reaches the phone once.)
 * - Requests from the runtime get host ids, so an answer meant for an earlier runtime never
 *   answers a request of the current one.
 * - Requests from the agent (tool approvals) stay open until answered: a runtime that connects
 *   gets every open one again, and only the first answer to each reaches the agent.
 * - The agent's handshake happens once; a later runtime gets the first answer.
 *
 * Two dialects: Codex's app-server (JSON-RPC ids) and Claude Code (stream-json control_request /
 * control_response with request_id).
 */
type Json = Record<string, unknown>;

export interface LineHostOptions {
  kind: HostKind;
  token: string;
  version: string;
  pid: number;
  childPid: () => number | null;
  log?: (msg: string) => void;
  /** Unacknowledged lines kept in memory; older ones go to `spoolFile` (default 2000). */
  maxBuffered?: number;
  /** Where unacknowledged lines beyond memory are kept (none: they stay in memory). */
  spoolFile?: string;
  /** Disk kept for them at most (default 256 MB); beyond, lines are dropped and the runtime told. */
  maxSpoolBytes?: number;
  /** Ends the host (the agent exited, or was told to stop). */
  onEnd: (reason: string) => void;
}

interface Dialect {
  /** A request (needs an answer): its id, or null. */
  requestId(msg: Json): unknown;
  /** An answer: the id of the request it answers, or undefined. */
  answerId(msg: Json): unknown;
  withRequestId(msg: Json, id: unknown): Json;
  withAnswerId(msg: Json, id: unknown): Json;
  isInitialize(msg: Json): boolean;
  /** The answer's payload (what a later runtime's own handshake gets). */
  answerPayload(msg: Json): unknown;
  localAnswer(id: unknown, payload: unknown): Json;
  /** Messages that start (+1) or end (-1) a turn, from this side. */
  turnDelta(msg: Json, fromAgent: boolean): number;
  /** The approval a request of the agent is (its id as the runtime reports it), if it is one. */
  approvalKey(msg: Json): string | null;
}

const codexDialect: Dialect = {
  requestId: (m) =>
    typeof m['method'] === 'string' && m['id'] !== undefined && m['id'] !== null ? m['id'] : null,
  answerId: (m) => (m['method'] === undefined && m['id'] !== undefined ? m['id'] : undefined),
  withRequestId: (m, id) => ({ ...m, id }),
  withAnswerId: (m, id) => ({ ...m, id }),
  isInitialize: (m) => m['method'] === 'initialize',
  answerPayload: (m) => m['result'],
  localAnswer: (id, payload) => ({ id, result: payload }),
  turnDelta: (m, fromAgent) =>
    fromAgent && m['method'] === 'turn/started' ? 1 : fromAgent && m['method'] === 'turn/completed' ? -1 : 0,
  // As providers/codex/approvals.ts names it: thread and approval (or item).
  approvalKey: (m) => {
    if (typeof m['method'] !== 'string' || !m['method'].endsWith('requestApproval')) return null;
    const p = (m['params'] ?? {}) as Json;
    return `${String(p['threadId'] ?? '')}:${String(p['approvalId'] ?? p['itemId'] ?? '')}`;
  },
};

const claudeDialect: Dialect = {
  requestId: (m) => (m['type'] === 'control_request' ? (m['request_id'] ?? null) : null),
  answerId: (m) =>
    m['type'] === 'control_response'
      ? ((m['response'] as Json | undefined)?.['request_id'] ?? undefined)
      : undefined,
  withRequestId: (m, id) => ({ ...m, request_id: id }),
  withAnswerId: (m, id) => ({ ...m, response: { ...(m['response'] as Json), request_id: id } }),
  isInitialize: (m) =>
    m['type'] === 'control_request' && (m['request'] as Json | undefined)?.['subtype'] === 'initialize',
  answerPayload: (m) => (m['response'] as Json | undefined)?.['response'],
  localAnswer: (id, payload) => ({
    type: 'control_response',
    response: { subtype: 'success', request_id: id, response: payload },
  }),
  // A user message starts a turn; Claude's result ends it.
  turnDelta: (m, fromAgent) =>
    !fromAgent && m['type'] === 'user' ? 1 : fromAgent && m['type'] === 'result' ? -1 : 0,
  // Claude's tool_use_id (the approval's request id in Pocket Agent).
  approvalKey: (m) => {
    const r = (m['request'] ?? {}) as Json;
    return r['subtype'] === 'can_use_tool' && typeof r['tool_use_id'] === 'string' ? r['tool_use_id'] : null;
  },
};

export class LineHost {
  private seq = 0;
  private acked = 0;
  private readonly buffer: Array<{ s: number; l: string }> = [];
  private conn: net.Socket | null = null;
  private connGen = 0;
  /** The generation of the connection that is current (0: none). */
  private currentGen = 0;
  private everConnected = false;
  /** Runtime requests by host id: the connection that sent it and its own id. */
  private readonly requests = new Map<string, { gen: number; id: unknown }>();
  private nextId = 1;
  private initResult: unknown = null;
  private initHostId: string | null = null;
  private initialized = false;
  /** Requests from the agent waiting for an answer (by id): their line, kept until answered. */
  private readonly open = new Map<string, { s: number; l: string }>();
  /** Approvals whose answer reached the agent (newest last): a runtime that died right after can tell. */
  private readonly answered: string[] = [];
  private turns = 0;
  private ended = false;
  /** Unacknowledged lines on disk (oldest), by line number range. */
  private spool: { first: number; last: number; bytes: number } | null = null;
  /** Lines lost because even the disk limit was reached: told to every runtime until acknowledged. */
  private gap: { from: number; to: number } | null = null;
  private readonly d: Dialect;
  /** When the last runtime connection went away (idle exit). */
  disconnectedAt: number | null = Date.now();

  constructor(
    private readonly child: Transport,
    private readonly opts: LineHostOptions,
  ) {
    this.d = opts.kind === 'claude' ? claudeDialect : codexDialect;
    child.onLine((line) => this.fromChild(line));
    child.onClose((reason) => this.end(`agent ${reason}`));
  }

  get connected(): boolean {
    return this.conn !== null;
  }

  get pendingLines(): number {
    return this.buffer.length;
  }

  /** A turn runs or the agent waits for an answer: the conversation is active. */
  get busy(): boolean {
    return this.turns > 0 || this.open.size > 0;
  }

  status(): Json {
    return {
      h: 'status',
      kind: this.opts.kind,
      protocol: HOST_PROTOCOL,
      busy: this.busy,
      turns: this.turns,
      openRequests: this.open.size,
      buffered: this.buffer.length,
      spooledBytes: this.spooledBytes,
      ...(this.gap ? { gap: this.gap } : {}),
    };
  }

  /** A runtime connected. It must say hello with the token first; a new one replaces the old. */
  accept(sock: net.Socket): void {
    let buf = '';
    let authed = false;
    const gen = ++this.connGen;
    sock.setEncoding('utf8');
    sock.on('error', () => undefined);
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        if (!authed) {
          authed = this.hello(sock, gen, line);
          if (!authed) return;
          continue;
        }
        if (gen === this.currentGen) this.fromRuntime(gen, line);
      }
    });
    sock.on('close', () => {
      if (this.conn === sock) {
        this.conn = null;
        this.currentGen = 0;
        this.disconnectedAt = Date.now();
        this.opts.log?.('runtime disconnected');
      }
    });
  }

  private hello(sock: net.Socket, gen: number, line: string): boolean {
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      sock.destroy();
      return false;
    }
    const given = Buffer.from(String(msg['token'] ?? ''));
    const want = Buffer.from(this.opts.token);
    if (msg['h'] !== 'hello' || given.length !== want.length || !timingSafeEqual(given, want)) {
      this.opts.log?.('refused a connection without the right token');
      sock.destroy();
      return false;
    }
    // A probe (orphan check, version check) only asks for the status: it never takes over.
    if (msg['probe'] === true) {
      sock.end(`${JSON.stringify({ ...this.status(), version: this.opts.version, pid: this.opts.pid })}\n`);
      return false;
    }
    const previous = this.conn;
    this.conn = sock;
    this.currentGen = gen;
    this.disconnectedAt = null;
    previous?.destroy();
    this.send({
      h: 'hello',
      fresh: !this.everConnected,
      pid: this.opts.pid,
      childPid: this.opts.childPid(),
      version: this.opts.version,
      protocol: HOST_PROTOCOL,
      kind: this.opts.kind,
      busy: this.busy,
      answered: this.answered,
    });
    this.everConnected = true;
    // What the last runtime didn't confirm, in order; then open requests it had confirmed but
    // not answered (a tool approval it was holding when it went away).
    if (this.gap) this.send({ h: 'gap', ...this.gap });
    for (const entry of this.spooled()) this.send(entry);
    for (const entry of this.buffer) this.send(entry);
    let reopened = 0;
    for (const entry of this.open.values()) {
      if (entry.s <= this.acked) {
        this.send(entry);
        reopened++;
      }
    }
    this.opts.log?.(
      `runtime connected (generation ${gen}); replayed ${this.buffer.length} line(s), ${reopened} open request(s)`,
    );
    return true;
  }

  private fromRuntime(gen: number, line: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return; // the agent would refuse it too
    }
    if (msg['h'] === 'ack') {
      const s = Number(msg['s']);
      if (s > this.acked) {
        this.acked = s;
        while (this.buffer.length && this.buffer[0]!.s <= s) this.buffer.shift();
        if (this.spool && this.spool.last <= s) this.dropSpool();
        if (this.gap && this.gap.to <= s) this.gap = null;
      }
      return;
    }
    if (msg['h'] === 'stop') {
      this.end('stopped by the runtime');
      return;
    }
    if (msg['h'] === 'status') {
      this.send(this.status());
      return;
    }
    const answered = this.d.answerId(msg);
    if (answered !== undefined) {
      const key = String(answered);
      // Exactly once: the first answer to an open request reaches the agent, a repeat never.
      if (!this.open.has(key)) {
        this.opts.log?.(`dropped a repeated or unknown answer (${key})`);
        return;
      }
      const entry = this.open.get(key)!;
      this.open.delete(key);
      try {
        const approval = this.d.approvalKey(JSON.parse(entry.l) as Json);
        if (approval) {
          this.answered.push(approval);
          if (this.answered.length > 500) this.answered.shift();
        }
      } catch {
        /* not JSON */
      }
      this.child.write(line);
      return;
    }
    const reqId = this.d.requestId(msg);
    if (reqId !== null) {
      // The handshake happens once per agent process; a later runtime gets the first answer.
      if (this.d.isInitialize(msg) && this.initResult !== null) {
        this.local(this.d.localAnswer(reqId, this.initResult));
        return;
      }
      const n = this.nextId++;
      const hostId = `h${n}`;
      if (this.d.isInitialize(msg)) this.initHostId = hostId;
      this.requests.set(hostId, { gen, id: reqId });
      // Codex's JSON-RPC ids are numbers: keep the type the agent expects.
      this.child.write(JSON.stringify(this.d.withRequestId(msg, this.opts.kind === 'codex' ? n : hostId)));
      this.turns = Math.max(0, this.turns + this.d.turnDelta(msg, false));
      return;
    }
    if (msg['method'] === 'initialized' && msg['id'] === undefined) {
      if (this.initialized) return;
      this.initialized = true;
    }
    this.turns = Math.max(0, this.turns + this.d.turnDelta(msg, false));
    this.child.write(line);
  }

  private fromChild(line: string): void {
    if (!line.trim()) return;
    let msg: Json | null = null;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      /* passed on as it is */
    }
    if (msg) {
      const answers = this.d.answerId(msg);
      const key = this.opts.kind === 'codex' && typeof answers === 'number' ? `h${answers}` : String(answers);
      if (answers !== undefined && this.requests.has(key)) {
        const req = this.requests.get(key)!;
        this.requests.delete(key);
        if (key === this.initHostId) {
          const payload = this.d.answerPayload(msg);
          if (payload !== undefined) this.initResult = payload;
        }
        // An answer for a runtime that is gone means nothing to the one connected now.
        if (req.gen !== this.currentGen) return;
        line = JSON.stringify(this.d.withAnswerId(msg, req.id));
      }
      this.turns = Math.max(0, this.turns + this.d.turnDelta(msg, true));
    }
    const entry = { s: ++this.seq, l: line };
    if (msg) {
      const reqId = this.d.requestId(msg);
      if (reqId !== null) this.open.set(String(reqId), entry);
    }
    this.buffer.push(entry);
    if (this.buffer.length > (this.opts.maxBuffered ?? 2_000)) this.spill(this.buffer.shift()!);
    this.send(entry);
  }

  /**
   * An unacknowledged line beyond memory goes to disk; only when even the disk limit is reached is
   * it dropped, and then never silently: the runtime is told which lines are missing.
   */
  private spill(entry: { s: number; l: string }): void {
    const file = this.opts.spoolFile;
    const max = this.opts.maxSpoolBytes ?? 256 * 1024 * 1024;
    const text = `${JSON.stringify(entry)}\n`;
    if (file && (this.spool?.bytes ?? 0) + text.length <= max) {
      try {
        appendFileSync(file, text);
        this.spool = this.spool
          ? { ...this.spool, last: entry.s, bytes: this.spool.bytes + text.length }
          : { first: entry.s, last: entry.s, bytes: text.length };
        return;
      } catch (err) {
        this.opts.log?.(`could not keep a line on disk: ${(err as Error).message}`);
      }
    }
    this.gap = this.gap ? { from: this.gap.from, to: entry.s } : { from: entry.s, to: entry.s };
    this.opts.log?.(`no room left: line ${entry.s} dropped (the runtime is told)`);
    this.send({ h: 'gap', ...this.gap });
  }

  /** The lines on disk not yet acknowledged, in order. */
  private spooled(): Array<{ s: number; l: string }> {
    if (!this.spool || !this.opts.spoolFile) return [];
    try {
      return readFileSync(this.opts.spoolFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { s: number; l: string })
        .filter((e) => e.s > this.acked);
    } catch {
      return [];
    }
  }

  private dropSpool(): void {
    this.spool = null;
    if (this.opts.spoolFile) rmSync(this.opts.spoolFile, { force: true });
  }

  /** Unacknowledged lines kept on disk (status). */
  get spooledBytes(): number {
    return this.spool?.bytes ?? 0;
  }

  /** A line produced by the host itself for the current runtime (not numbered, not kept). */
  private local(msg: Json): void {
    this.send({ s: 0, l: JSON.stringify(msg) });
  }

  private send(obj: unknown): void {
    if (!this.conn || this.conn.destroyed) return;
    this.conn.write(`${JSON.stringify(obj)}\n`);
  }

  end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.opts.log?.(`ending: ${reason}`);
    this.send({ h: 'exit', reason });
    this.conn?.end();
    try {
      this.child.close();
    } catch {
      /* gone */
    }
    this.opts.onEnd(reason);
  }
}
