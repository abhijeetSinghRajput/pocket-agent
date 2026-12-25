import { timingSafeEqual } from 'node:crypto';
import type net from 'node:net';
import type { Transport } from '../providers/codex/rpc.js';

/**
 * The relay inside a session host (see protocol.ts): one agent process on one side, at most one
 * runtime connection on the other. Lines from the agent are numbered and kept until the runtime
 * acknowledges them, so a runtime that went away mid-turn gets everything it missed, once.
 */
type Json = Record<string, unknown>;

export interface LineHostOptions {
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

export class LineHost {
  private seq = 0;
  private acked = 0;
  private readonly buffer: Array<{ s: number; l: string }> = [];
  private conn: net.Socket | null = null;
  private connGen = 0;
  /** The generation of the connection that is current (0: none). */
  private currentGen = 0;
  private everConnected = false;
  /** Renumbered requests: host id → the connection that sent it and its own id. */
  private readonly requests = new Map<number, { gen: number; id: unknown }>();
  private nextId = 1;
  private initResult: unknown = null;
  private initHostId: number | null = null;
  private initialized = false;
  private ended = false;
  /** When the last runtime connection went away (idle exit). */
  disconnectedAt: number | null = Date.now();

  constructor(
    private readonly child: Transport,
    private readonly opts: LineHostOptions,
  ) {
    child.onLine((line) => this.fromChild(line));
    child.onClose((reason) => this.end(`agent ${reason}`));
  }

  get connected(): boolean {
    return this.conn !== null;
  }

  get pendingLines(): number {
    return this.buffer.length;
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
          if (!authed) return void sock.destroy();
          continue;
        }
        if (gen === this.connGen) this.fromRuntime(gen, line);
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
      return false;
    }
    const given = Buffer.from(String(msg['token'] ?? ''));
    const want = Buffer.from(this.opts.token);
    if (msg['h'] !== 'hello' || given.length !== want.length || !timingSafeEqual(given, want)) {
      this.opts.log?.('refused a connection without the right token');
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
    });
    this.everConnected = true;
    // What the last runtime didn't confirm, in order.
    for (const entry of this.buffer) this.send(entry);
    this.opts.log?.(`runtime connected (generation ${gen}); replayed ${this.buffer.length} line(s)`);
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
    const method = typeof msg['method'] === 'string' ? msg['method'] : null;
    const hasId = msg['id'] !== undefined && msg['id'] !== null;
    if (method && hasId) {
      // The handshake happens once per agent process; a later runtime gets the first answer.
      if (method === 'initialize' && this.initResult !== null) {
        this.local({ id: msg['id'], result: this.initResult });
        return;
      }
      const hostId = this.nextId++;
      if (method === 'initialize') this.initHostId = hostId;
      this.requests.set(hostId, { gen, id: msg['id'] });
      this.child.write(JSON.stringify({ ...msg, id: hostId }));
      return;
    }
    if (method === 'initialized' && !hasId) {
      if (this.initialized) return;
      this.initialized = true;
    }
    // Notifications and answers to the agent's own requests go through unchanged.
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
    if (msg && msg['method'] === undefined && typeof msg['id'] === 'number' && this.requests.has(msg['id'])) {
      const req = this.requests.get(msg['id'])!;
      this.requests.delete(msg['id']);
      if (msg['id'] === this.initHostId && msg['result'] !== undefined) this.initResult = msg['result'];
      // An answer for a runtime that is gone means nothing to the one connected now.
      if (req.gen !== this.currentGen) return;
      line = JSON.stringify({ ...msg, id: req.id });
    }
    const entry = { s: ++this.seq, l: line };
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
