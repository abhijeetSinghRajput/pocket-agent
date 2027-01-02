import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * One process per role (the agent itself, its supervisor) for a state directory, held by the
 * operating system rather than a PID file: a named pipe on Windows, a unix socket elsewhere. The
 * OS frees it the moment the holder dies (crash, TerminateProcess, power loss), so a stale lock
 * can never block a start, and a reused PID can never be mistaken for a running agent.
 *
 * Asking the lock who holds it returns the holder's own PID and version, which `stop`/`status`
 * use instead of trusting agent.pid.
 */
/** update: held by `pocket-agent update` and by a Guardian rollback, so only one changes the install at a time. */
export type LockRole = 'agent' | 'supervisor' | 'guardian' | 'update';

export interface LockInfo {
  role: LockRole;
  pid: number;
  version: string;
  /** When the holder took the lock (ms since epoch). */
  since: number;
}

export type LockState =
  | { state: 'free' }
  | { state: 'held'; info: LockInfo }
  /** Something holds it but did not answer in time (a hung process). */
  | { state: 'unresponsive' };

const hash = (home: string) =>
  createHash('sha256')
    .update(process.platform === 'win32' ? path.resolve(home).toLowerCase() : path.resolve(home))
    .digest('hex')
    .slice(0, 16);

/** Where the lock lives for this state directory and role. */
export function lockAddress(home: string, role: LockRole, platform = process.platform): string {
  if (platform === 'win32') return `\\\\.\\pipe\\pocket-agent-${role}-${hash(home)}`;
  // unix socket paths are limited to ~104 bytes; fall back to the temp folder for deep homes.
  const inHome = path.join(home, `.${role}.sock`);
  return Buffer.byteLength(inHome) < 100
    ? inHome
    : path.join(os.tmpdir(), `pocket-agent-${hash(home)}-${role}.sock`);
}

/** Asks who holds the lock. Never throws. */
export function queryLock(home: string, role: LockRole, timeoutMs = 2000): Promise<LockState> {
  return new Promise((resolve) => {
    const sock = net.connect(lockAddress(home, role));
    let data = '';
    let done = false;
    const finish = (s: LockState) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(s);
    };
    const timer = setTimeout(() => finish({ state: 'unresponsive' }), timeoutMs);
    sock.on('data', (c) => {
      data += c.toString();
      const nl = data.indexOf('\n');
      if (nl < 0) return;
      try {
        const info = JSON.parse(data.slice(0, nl)) as LockInfo;
        finish(Number.isInteger(info.pid) ? { state: 'held', info } : { state: 'unresponsive' });
      } catch {
        finish({ state: 'unresponsive' });
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => {
      // ENOENT: no such pipe/socket. ECONNREFUSED: a socket file left by a dead holder.
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') finish({ state: 'free' });
      else finish({ state: 'unresponsive' });
    });
    sock.on('end', () => {
      if (!done) finish({ state: 'unresponsive' });
    });
  });
}

export class InstanceLock {
  private constructor(
    private readonly server: net.Server,
    readonly address: string,
  ) {}

  /**
   * Takes the lock, or reports who has it. A unix socket file left by a dead holder is removed
   * (only after nobody answered on it); a Windows pipe disappears with its holder by itself.
   */
  static async acquire(
    home: string,
    role: LockRole,
    version: string,
  ): Promise<{ lock: InstanceLock } | { held: LockState }> {
    const address = lockAddress(home, role);
    const info: LockInfo = { role, pid: process.pid, version, since: Date.now() };
    const listen = () =>
      new Promise<net.Server>((resolve, reject) => {
        const server = net.createServer((c) => {
          c.on('error', () => undefined);
          c.end(`${JSON.stringify(info)}\n`);
        });
        server.once('error', reject);
        server.listen(address, () => {
          server.removeAllListeners('error');
          server.on('error', () => undefined);
          resolve(server);
        });
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const server = await listen();
        // Never keep the process alive just for the lock.
        server.unref();
        return { lock: new InstanceLock(server, address) };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
        const held = await queryLock(home, role);
        if (held.state !== 'free' || process.platform === 'win32') return { held };
        // A socket file nobody listens on: left by a dead holder.
        try {
          rmSync(address, { force: true });
        } catch {
          return { held };
        }
      }
    }
    return { held: await queryLock(home, role) };
  }

  release(): void {
    this.server.close();
    if (process.platform !== 'win32') {
      try {
        rmSync(this.address, { force: true });
      } catch {
        /* gone */
      }
    }
  }
}
