import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import type { Transport } from '../providers/codex/rpc.js';
import { hostEnvFile, hostPipe, hostsDir, readHostInfo, type HostInfo, type HostSpec } from './protocol.js';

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HostTransport implements Transport {
  private readonly lineListeners: Array<(line: string) => void> = [];
  private readonly closeListeners: Array<(reason: string) => void> = [];
  private closed = false;
  private detaching = false;
  private ackDue = 0;
  private ackTimer: NodeJS.Timeout | null = null;
  readonly pid?: number;
  /**
   * Lines replayed by a host that outlived a runtime wait until the new runtime has its chats back
   * (resume()); the host's own answers (the cached handshake) are delivered at once.
   */
  private held: Array<{ s?: number; l: string }> | null;

  constructor(
    private readonly sock: net.Socket,
    childPid: number | null,
    private readonly rest: string,
    readonly fresh = true,
  ) {
    if (childPid) this.pid = childPid;
    this.held = fresh ? null : [];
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
    let msg: { s?: number; l?: string; h?: string; reason?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg.h === 'exit') return this.finish(msg.reason ?? 'exited');
    if (typeof msg.l !== 'string') return;
    if (this.held && msg.s) {
      this.held.push({ s: msg.s, l: msg.l });
      return;
    }
    this.deliver({ s: msg.s, l: msg.l });
  }

  /** Delivers the lines held back since connecting (after the chats were restored). */
  resume(): void {
    const held = this.held;
    this.held = null;
    for (const m of held ?? []) this.deliver(m);
  }

  private deliver(msg: { s?: number; l: string }): void {
    for (const l of this.lineListeners) l(msg.l);
    if (msg.s && msg.s > this.ackDue) {
      this.ackDue = msg.s;
      this.ackTimer ??= setTimeout(() => {
        this.ackTimer = null;
        this.raw({ h: 'ack', s: this.ackDue });
      }, 100);
    }
  }

  private raw(obj: unknown): void {
    if (!this.sock.destroyed) this.sock.write(`${JSON.stringify(obj)}\n`);
  }

  write(line: string): void {
    if (!this.closed && !this.sock.destroyed) this.sock.write(`${line}\n`);
  }

  onLine(l: (line: string) => void): void {
    this.lineListeners.push(l);
  }

  onClose(l: (reason: string) => void): void {
    this.closeListeners.push(l);
  }

  /** Ends the agent process and its host (the chats end). */
  close(): void {
    this.flushAck();
    this.raw({ h: 'stop' });
    this.sock.end();
  }

  /** Lets go of the host, which keeps the agent running for the next runtime. */
  detach(): void {
    this.detaching = true;
    this.flushAck();
    this.sock.end();
  }

  private flushAck(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.ackDue) this.raw({ h: 'ack', s: this.ackDue });
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    for (const l of this.closeListeners) l(reason);
  }
}

/** Connects with the token; resolves with the host's hello, or null if nobody answers. */
function dial(
  pipe: string,
  token: string,
  timeoutMs = 3_000,
): Promise<{ sock: net.Socket; hello: { fresh: boolean; childPid: number | null }; rest: string } | null> {
  return new Promise((resolve) => {
    const sock = net.connect(pipe);
    sock.setEncoding('utf8');
    let buf = '';
    let done = false;
    const finish = (v: Awaited<ReturnType<typeof dial>>) => {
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
    sock.on('connect', () => sock.write(`${JSON.stringify({ h: 'hello', token })}\n`));
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const hello = JSON.parse(buf.slice(0, nl)) as {
          h?: string;
          fresh?: boolean;
          childPid?: number | null;
        };
        if (hello.h !== 'hello') return finish(null);
        sock.removeAllListeners('close');
        finish({
          sock,
          hello: { fresh: !!hello.fresh, childPid: hello.childPid ?? null },
          rest: buf.slice(nl + 1),
        });
      } catch {
        finish(null);
      }
    });
  });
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
  const existing = readHostInfo(home, name);
  if (existing) {
    const d = await dial(existing.pipe, existing.token);
    if (d)
      return {
        transport: new HostTransport(d.sock, d.hello.childPid, d.rest, d.hello.fresh),
        fresh: d.hello.fresh,
        info: existing,
      };
  }
  // Start one. The agent gets this runtime's environment (the host itself may be created with the
  // user's default one).
  mkdirSync(hostsDir(home), { recursive: true });
  writeFileSync(hostEnvFile(home, name), JSON.stringify(opts.env ?? process.env), { mode: 0o600 });
  const token = randomBytes(24).toString('base64url');
  const spec = Buffer.from(JSON.stringify(opts.spec)).toString('base64url');
  await opts.launch([
    '--home',
    home,
    '--name',
    name,
    '--spec',
    spec,
    '--token',
    token,
    '--version',
    opts.version,
  ]);
  const deadline = Date.now() + (opts.waitMs ?? 20_000);
  while (Date.now() < deadline) {
    const info = readHostInfo(home, name);
    if (info?.token === token) {
      const d = await dial(info.pipe, token);
      if (d)
        return {
          transport: new HostTransport(d.sock, d.hello.childPid, d.rest, d.hello.fresh),
          fresh: d.hello.fresh,
          info,
        };
    }
    await sleep(200);
  }
  throw new Error(`the ${name} session host did not start (see ${hostPipe(home, name)})`);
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

/** Ends every session host of this state folder (disconnect, uninstall): their chats end too. */
export async function stopHosts(home: string): Promise<number> {
  const { readdirSync } = await import('node:fs');
  let n = 0;
  let names: string[];
  try {
    names = readdirSync(hostsDir(home)).filter((f) => f.endsWith('.json') && !f.endsWith('.env.json'));
  } catch {
    return 0;
  }
  for (const f of names) {
    const info = readHostInfo(home, f.replace(/\.json$/, ''));
    if (!info) continue;
    const d = await dial(info.pipe, info.token, 2_000);
    if (d) {
      d.sock.write(`${JSON.stringify({ h: 'stop' })}\n`);
      d.sock.end();
    } else {
      try {
        process.kill(info.pid);
      } catch {
        /* gone */
      }
    }
    n++;
  }
  return n;
}
