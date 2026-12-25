import { timingSafeEqual } from 'node:crypto';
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
  /** Unacknowledged lines kept at most (oldest dropped beyond, with a log line). */
  maxBuffered?: number;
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
  private turns = 0;
  private ended = false;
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
    });
    this.everConnected = true;
    // What the last runtime didn't confirm, in order; then open requests it had confirmed but
    // not answered (a tool approval it was holding when it went away).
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
      this.open.delete(key);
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
    const max = this.opts.maxBuffered ?? 20_000;
    if (this.buffer.length > max) {
      this.buffer.shift();
      this.opts.log?.('buffer full: dropped the oldest unacknowledged line');
    }
    this.send(entry);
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
