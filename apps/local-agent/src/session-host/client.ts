import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import type { Transport } from '../providers/codex/rpc.js';
import { HostAcker, lineKey } from './acks.js';
import {
  HOST_PROTOCOLS,
  hostEnvFile,
  hostLaunchFile,
  hostPipe,
  hostsDir,
  readHostInfo,
  type HostInfo,
  type HostSpec,
} from './protocol.js';

/**
 * The runtime's side of a session host: a Transport (what the provider classes already use) over
 * the host's pipe. The host is started outside the runtime's process tree (WMI on Windows, a new
 * session elsewhere), so whatever ends the runtime (a crash, a tree kill, a job object, an update)
 * leaves the agent process running for the next runtime to reattach to.
 */
export interface HostLauncher {
  /** Starts `node <host script> <args…>` outside this process tree. */
  (args: string[]): Promise<void>;
}

export interface HostConnection {
  transport: HostTransport;
  /** False when the host already ran: the agent process (and its chats) outlived a runtime. */
  fresh: boolean;
  info: HostInfo;
}

/** A host that speaks a pipe protocol this runtime doesn't: left alone (it ends when idle). */
export class IncompatibleHostError extends Error {
  constructor(readonly protocol: unknown) {
    super(`session host speaks protocol ${String(protocol)}`);
  }
}

/** Every connected host's acknowledgement bookkeeping, by line key prefix. */
export const liveAckers = new Map<string, HostAcker>();

/** Approvals whose answer some host already passed to its agent (reported when it connects). */
export const answeredApprovals = new Set<string>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Hello {
  fresh: boolean;
  childPid: number | null;
  pid: number;
  protocol: number;
  busy: boolean;
}

export class HostTransport implements Transport {
  private readonly lineListeners: Array<(line: string) => void> = [];
  private readonly closeListeners: Array<(reason: string) => void> = [];
  private readonly gapListeners: Array<(from: number, to: number) => void> = [];
  private closed = false;
  private detaching = false;
  readonly pid?: number;
  readonly fresh: boolean;
  readonly acker: HostAcker;
  /** Approvals whose answer the host passed to the agent (from its hello). */
  readonly answered: readonly string[];
  private readonly hostPid: number;
  private readonly flushTimer: NodeJS.Timeout;
  /**
   * Lines replayed by a host that outlived a runtime wait until the new runtime has its chats back
   * (resume()); the host's own answers (the cached handshake) are delivered at once.
   */
  private held: Array<{ s: number; l: string }> | null;
  /** Runs a line's handling with its key (durable event ids); set by the owner. */
  scope?: (key: string, run: () => void) => void;
  /** Adds the line's key to each JSON line (Claude: handled later, by the SDK's reader). */
  injectKey = false;

  constructor(
    private readonly sock: net.Socket,
    readonly name: string,
    hello: Hello,
    rest: string,
  ) {
    if (hello.childPid) this.pid = hello.childPid;
    this.fresh = hello.fresh;
    this.hostPid = hello.pid;
    this.answered = Array.isArray((hello as unknown as { answered?: unknown }).answered)
      ? (hello as unknown as { answered: string[] }).answered
      : [];
    for (const a of this.answered) answeredApprovals.add(a);
    this.held = hello.fresh ? null : [];
    const prefix = `${name}#${hello.pid}`;
    this.acker = new HostAcker(prefix, (s) => this.raw({ h: 'ack', s }));
    liveAckers.set(prefix, this.acker);
    this.flushTimer = setInterval(() => this.acker.flush(), 250);
    this.flushTimer.unref();
    let buf = rest;
    const take = () => {
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.fromHost(line);
      }
    };
    sock.on('data', (chunk: string) => {
      buf += chunk;
      take();
    });
    sock.on('close', () => this.finish(this.detaching ? 'detached' : 'host connection closed'));
    sock.on('error', () => undefined);
    // Lines that arrived with the hello are handled once listeners are attached (next tick).
    setImmediate(take);
  }

  private fromHost(raw: string): void {
    let msg: { s?: number; l?: string; h?: string; reason?: string; from?: number; to?: number };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg.h === 'exit') return this.finish(msg.reason ?? 'exited');
    if (msg.h === 'gap') {
      for (const l of this.gapListeners) l(Number(msg.from), Number(msg.to));
      return;
    }
    if (typeof msg.l !== 'string') return;
    const s = msg.s ?? 0;
    if (this.held && s) {
      this.held.push({ s, l: msg.l });
      return;
    }
    this.deliver({ s, l: msg.l });
  }

  /** Delivers the lines held back since connecting (after the chats were restored). */
  resume(): void {
    const held = this.held;
    this.held = null;
    for (const m of held ?? []) this.deliver(m);
  }

  private deliver(msg: { s: number; l: string }): void {
    if (!msg.s) {
      for (const l of this.lineListeners) l(msg.l);
      return;
    }
    const key = lineKey(this.name, this.hostPid, msg.s);
    let line = msg.l;
    if (this.injectKey && line.startsWith('{')) {
      try {
        line = JSON.stringify({ ...(JSON.parse(line) as object), __pa_key: key });
      } catch {
        /* passed on as it is */
      }
    }
    const run = () => {
      for (const l of this.lineListeners) l(line);
    };
    if (this.scope) this.scope(key, run);
    else run();
    this.acker.deliveredLine(msg.s);
  }

  private raw(obj: unknown): void {
    if (!this.sock.destroyed) this.sock.write(`${JSON.stringify(obj)}\n`);
  }

  write(line: string): void {
    // Letting go (a restart): nothing more reaches the agent from this runtime, not even the
    // answers its approvals get when it cancels them on the way out.
    if (this.detaching || this.closed || this.sock.destroyed) return;
    this.sock.write(`${line}\n`);
  }

  onLine(l: (line: string) => void): void {
    this.lineListeners.push(l);
  }

  onClose(l: (reason: string) => void): void {
    this.closeListeners.push(l);
  }

  /** The host had to drop lines (no memory or disk left): never silent, the chat is told. */
  onGap(l: (from: number, to: number) => void): void {
    this.gapListeners.push(l);
  }

  /** Ends the agent process and its host (the chat, or every chat of a shared host, ends). */
  close(): void {
    this.acker.flush();
    this.raw({ h: 'stop' });
    this.sock.end();
  }

  /**
   * Lets go of the host, which keeps the agent running for the next runtime. Lines whose events
   * the server hasn't confirmed stay unacknowledged: the next runtime gets them again (their
   * events keep their ids, so nothing reaches the phone twice).
   */
  detach(): void {
    this.detaching = true;
    this.acker.flush();
    this.sock.end();
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.flushTimer);
    liveAckers.delete(this.acker.prefix);
    for (const l of this.closeListeners) l(reason);
  }
}

type Dialed = { sock: net.Socket; hello: Hello & Record<string, unknown>; rest: string };

/** Connects with the token; resolves with the host's hello (or status, for a probe), or null. */
function dial(pipe: string, token: string, timeoutMs = 3_000, probe = false): Promise<Dialed | null> {
  return new Promise((resolve) => {
    const sock = net.connect(pipe);
    sock.setEncoding('utf8');
    let buf = '';
    let done = false;
    const finish = (v: Dialed | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeAllListeners('data');
      if (!v) sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('error', () => finish(null));
    sock.on('close', () => finish(null));
    sock.on('connect', () =>
      sock.write(`${JSON.stringify({ h: 'hello', token, ...(probe ? { probe: true } : {}) })}\n`),
    );
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const hello = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        if (hello['h'] !== (probe ? 'status' : 'hello')) return finish(null);
        sock.removeAllListeners('close');
        finish({
          sock,
          hello: {
            ...hello,
            fresh: !!hello['fresh'],
            childPid: typeof hello['childPid'] === 'number' ? hello['childPid'] : null,
            pid: Number(hello['pid'] ?? 0),
            protocol: Number(hello['protocol'] ?? 1),
            busy: !!hello['busy'],
          },
          rest: buf.slice(nl + 1),
        });
      } catch {
        finish(null);
      }
    });
  });
}

export interface HostStatus {
  kind?: string;
  protocol: number;
  busy: boolean;
  turns?: number;
  openRequests?: number;
  version?: string;
  pid: number;
}

/** Asks a host how it is without taking it over (orphan checks, version checks). */
export async function probeHost(info: HostInfo): Promise<HostStatus | null> {
  const d = await dial(info.pipe, info.token, 2_000, true);
  if (!d) return null;
  d.sock.destroy();
  return d.hello as unknown as HostStatus;
}

async function attach(name: string, info: HostInfo, timeoutMs = 3_000): Promise<HostConnection | null> {
  // Checked before taking over: a host of another protocol is left to its current conversation.
  const status = await probeHost(info);
  if (!status) return null;
  if (!HOST_PROTOCOLS.includes(Number(status.protocol ?? 1)))
    throw new IncompatibleHostError(status.protocol);
  const d = await dial(info.pipe, info.token, timeoutMs);
  if (!d) return null;
  return { transport: new HostTransport(d.sock, name, d.hello, d.rest), fresh: d.hello.fresh, info };
}

/** The running host for `name`, if there is one this runtime can drive. */
export async function existingHost(home: string, name: string): Promise<HostConnection | null> {
  const info = readHostInfo(home, name);
  return info ? attach(name, info) : null;
}

/**
 * The host for `name`: the running one if there is one (its agent and chats survived a runtime
 * restart), else a new one started outside this process tree.
 */
export async function connectHost(opts: {
  home: string;
  name: string;
  spec: HostSpec;
  version: string;
  launch: HostLauncher;
  env?: NodeJS.ProcessEnv;
  waitMs?: number;
}): Promise<HostConnection> {
  const { home, name } = opts;
  const running = await existingHost(home, name);
  if (running) return running;
  // Start one. The agent gets this environment (the host itself may be created with the user's
  // default one).
  mkdirSync(hostsDir(home), { recursive: true });
  writeFileSync(hostEnvFile(home, name), JSON.stringify(opts.env ?? process.env), { mode: 0o600 });
  const token = randomBytes(24).toString('base64url');
  const launchFile = hostLaunchFile(home, name);
  writeFileSync(`${launchFile}.tmp`, JSON.stringify({ spec: opts.spec, token }), { mode: 0o600 });
  renameSync(`${launchFile}.tmp`, launchFile);
  await opts.launch(['--home', home, '--name', name, '--launch', '--version', opts.version]);
  const deadline = Date.now() + (opts.waitMs ?? 20_000);
  while (Date.now() < deadline) {
    const info = readHostInfo(home, name);
    if (info?.token === token) {
      const c = await attach(name, info);
      if (c) return c;
    }
    await sleep(200);
  }
  throw new Error(`the ${name} session host did not start (${hostPipe(home, name)})`);
}

/** Every host of this state folder (from their info files). */
export function listHosts(home: string): HostInfo[] {
  let names: string[];
  try {
    names = readdirSync(hostsDir(home)).filter((f) => f.endsWith('.json') && !f.endsWith('.env.json'));
  } catch {
    return [];
  }
  return names.map((f) => readHostInfo(home, f.replace(/\.json$/, ''))).filter((i): i is HostInfo => !!i);
}

/** Ends a host (and its agent process): through its pipe, else by its pid. */
export async function stopHost(info: HostInfo): Promise<void> {
  const d = await dial(info.pipe, info.token, 2_000);
  if (d) {
    d.sock.write(`${JSON.stringify({ h: 'stop' })}\n`);
    d.sock.end();
    return;
  }
  try {
    process.kill(info.pid);
  } catch {
    /* gone */
  }
}

/** Ends every session host of this state folder (disconnect, uninstall): their chats end too. */
export async function stopHosts(home: string): Promise<number> {
  const all = listHosts(home);
  for (const info of all) await stopHost(info);
  return all.length;
}

/** Starts `node <script> <args>` outside this process tree: WMI on Windows, a new session elsewhere. */
export function outsideLauncher(nodePath: string, script: string, cwd: string): HostLauncher {
  return async (args) => {
    if (process.platform === 'win32') {
      const q = (a: string) => `"${a.replace(/"/g, '\\"')}"`;
      const commandLine = [nodePath, script, ...args].map(q).join(' ');
      const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine.replace(/'/g, "''")}'; CurrentDirectory = '${cwd.replace(/'/g, "''")}' }; exit $r.ReturnValue`;
      await new Promise<void>((resolve, reject) =>
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', ps],
          { windowsHide: true, timeout: 30_000 },
          (e) => (e ? reject(new Error(`could not start the session host: ${e.message}`)) : resolve()),
        ),
      );
      return;
    }
    const child = spawn(nodePath, [script, ...args], { detached: true, stdio: 'ignore', cwd });
    child.unref();
  };
}

/**
 * What the Claude Agent SDK sees as "the Claude Code process" (spawnClaudeCodeProcess): stdin and
 * stdout are the host's pipe. Ending it ends the host (and Claude Code), unless the runtime is
 * letting go (a restart), when Claude Code goes on in its host.
 */
export class HostedProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private transport: HostTransport | null = null;
  private readonly queued: string[] = [];
  private partial = '';
  private letGo = false;

  constructor(connecting: Promise<HostConnection>, onConnected?: (c: HostConnection) => void) {
    super();
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _enc, cb) => {
        this.partial += chunk.toString();
        for (let nl = this.partial.indexOf('\n'); nl >= 0; nl = this.partial.indexOf('\n')) {
          const line = this.partial.slice(0, nl);
          this.partial = this.partial.slice(nl + 1);
          if (!line.trim()) continue;
          if (this.transport) this.transport.write(line);
          else this.queued.push(line);
        }
        cb();
      },
      final: (cb) => {
        // The SDK closed Claude Code's input: the chat is over (unless the runtime is letting go).
        if (!this.letGo) this.transport?.close();
        cb();
      },
    });
    connecting.then(
      (c) => {
        this.transport = c.transport;
        c.transport.injectKey = true;
        c.transport.onLine((line) => this.stdout.write(`${line}\n`));
        c.transport.onClose(() => this.exit(this.letGo ? 0 : 1));
        onConnected?.(c);
        for (const line of this.queued.splice(0)) c.transport.write(line);
        // One Claude chat per host: what was replayed is read by the SDK in order.
        c.transport.resume();
      },
      (err: Error) => {
        this.emit('error', err);
        this.exit(1);
      },
    );
  }

  /** The runtime is restarting: Claude Code keeps running in its host. */
  detach(): void {
    this.letGo = true;
    this.transport?.detach();
  }

  kill(_signal?: NodeJS.Signals): boolean {
    this.killed = true;
    if (this.letGo) this.transport?.detach();
    else this.transport?.close();
    return true;
  }

  private exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.emit('exit', code, null);
  }
}
