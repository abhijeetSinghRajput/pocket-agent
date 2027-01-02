// A session host process: `node session-host.js --home <dir> --name <name> --launch --version <v>` (its spec and
// token come from a launch file it reads once; older runtimes passed `--spec <b64> --token <t>`).
// Started by the runtime outside its own process tree (see client.ts); owns one agent process.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnLines, TREE_KILL_GRACE_MS } from '../providers/codex/rpc.js';
import { LineHost } from './host.js';
import {
  HOST_PROTOCOL,
  hostSpoolFile,
  hostEnvFile,
  hostLaunchFile,
  hostLogFile,
  hostPipe,
  removeHostInfo,
  writeHostInfo,
  type HostSpec,
} from './protocol.js';

const arg = (n: string) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const home = arg('--home')!;
const name = arg('--name')!;
/** The spec and token: from the launch file (read once, then removed), or (older runtimes) arguments. */
function launchOptions(): { spec: HostSpec; token: string } {
  if (process.argv.includes('--launch')) {
    const file = hostLaunchFile(home, name);
    const got = JSON.parse(readFileSync(file, 'utf8')) as { spec: HostSpec; token: string };
    rmSync(file, { force: true });
    return got;
  }
  return {
    spec: JSON.parse(Buffer.from(arg('--spec')!, 'base64url').toString('utf8')) as HostSpec,
    token: arg('--token') ?? randomBytes(24).toString('base64url'),
  };
}
const { spec, token } = launchOptions();
const version = arg('--version') ?? '0';
/**
 * No runtime for this long, and no turn running or approval waiting: the host ends (an orphan).
 * POCKET_AGENT_HOST_IDLE_MS (from the runtime's environment, read below) exists for tests.
 */
let IDLE_MS = Number(arg('--idle-ms') ?? 30 * 60_000);
/**
 * A conversation that is active (a turn runs, an approval waits) is never ended for time alone,
 * however long its task takes, unless no runtime came back for this long (default 7 days).
 */
const ORPHAN_MAX_MS = Number(arg('--orphan-max-ms') ?? 7 * 24 * 60 * 60_000);

/** The user stopped Pocket Agent on purpose (desired-state.json), or its state folder is gone. */
function deliberatelyStopped(dir: string): boolean {
  if (!existsSync(dir)) return true;
  try {
    const d = JSON.parse(readFileSync(path.join(dir, 'desired-state.json'), 'utf8')) as {
      state?: string;
      reason?: string;
      keepChats?: boolean;
    };
    // "Stop" from the app stops only the runtime: its chats keep running here (orphan rules apply).
    // Written as its own state (hosts before 3.18 end their chats on any `stopped`), or as 3.18.x
    // wrote it (also what a rollback to an older runtime leaves: see desired-state.ts).
    if (d.state === 'stopped-keep-chats') return false;
    if (d.state === 'stopped' && d.keepChats && d.reason === 'user_stop') return false;
    return d.state === 'stopped';
  } catch {
    return false;
  }
}

const logPath = hostLogFile(home, name);
const log = (m: string) => {
  try {
    if (existsSync(logPath) && statSync(logPath).size > 1024 * 1024) renameSync(logPath, `${logPath}.1`);
    appendFileSync(logPath, `${new Date().toISOString()} ${m}\n`);
  } catch {
    /* never fatal */
  }
};
for (const s of [process.stdout, process.stderr]) s.on('error', () => undefined);
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack ?? e.message}`));

// The agent gets the runtime's environment (written by it), not the one this process was created
// with (a host is created through WMI on Windows, with the user's default environment).
try {
  const envFile = hostEnvFile(home, name);
  const env = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  // Read once, then gone: the environment can hold the user's secrets (27 Dec 2026: a database
  // connection string sat in these files for days). The agent keeps it in memory only.
  rmSync(envFile, { force: true });
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const idle = Number(process.env['POCKET_AGENT_HOST_IDLE_MS']);
  if (!arg('--idle-ms') && Number.isFinite(idle) && idle > 0) IDLE_MS = idle;
} catch {
  log('no environment file: the agent gets this process environment');
}

const pipe = hostPipe(home, name);
const server = net.createServer();
server.once('error', (e: NodeJS.ErrnoException) => {
  // Another host for this name runs already: nothing to do.
  log(`not starting: ${e.code ?? e.message}`);
  process.exit(0);
});
if (process.platform !== 'win32' && existsSync(pipe)) rmSync(pipe, { force: true });
server.listen(pipe, () => {
  const child = spawnLines(spec.command, spec.args, spec.shell, spec.dropEnv ?? [], spec.cwd);
  const childPid = child.pid ?? null;
  let ended = false;
  let childGone = false;
  let whenChildGone: (() => void) | null = null;
  rmSync(hostSpoolFile(home, name), { force: true });
  const host = new LineHost(child, {
    spoolFile: hostSpoolFile(home, name),
    kind: spec.kind ?? 'codex',
    token,
    version,
    pid: process.pid,
    childPid: () => childPid,
    log,
    onEnd: (reason) => {
      if (ended) return;
      ended = true;
      removeHostInfo(home, name, process.pid);
      server.close();
      log(`exit: ${reason}`);
      // The agent is ended before the host goes (behind a .cmd shim that takes a moment: see
      // spawnLines), at most a few seconds.
      if (childGone) setTimeout(() => process.exit(0), 500);
      else {
        whenChildGone = () => setTimeout(() => process.exit(0), 200);
        setTimeout(() => process.exit(0), TREE_KILL_GRACE_MS + 1_500);
      }
    },
  });
  child.onClose(() => {
    childGone = true;
    whenChildGone?.();
  });
  server.on('connection', (sock) => host.accept(sock));
  writeHostInfo(home, {
    name,
    kind: spec.kind ?? 'codex',
    protocol: HOST_PROTOCOL,
    ...(spec.meta ? { meta: spec.meta } : {}),
    pipe,
    token,
    pid: process.pid,
    childPid,
    version,
    startedAt: new Date().toISOString(),
  });
  log(`host ${name} started (PID ${process.pid}): ${spec.command} ${spec.args.join(' ')}`);
  // Orphan cleanup. Never while a conversation is active (a turn runs, an approval waits), unless
  // the user stopped Pocket Agent on purpose (stop, disconnect, uninstall, revoked) or no runtime
  // came back for days. An idle conversation without a runtime ends after IDLE_MS.
  setInterval(() => {
    if (deliberatelyStopped(home)) return host.end('Pocket Agent was stopped on purpose');
    if (host.connected || !host.disconnectedAt) return;
    const away = Date.now() - host.disconnectedAt;
    if (away > IDLE_MS && !host.busy)
      host.end(`orphaned: no runtime for ${Math.round(away / 60_000)} min, idle`);
    else if (away > ORPHAN_MAX_MS) host.end(`orphaned: no runtime for ${Math.round(away / 86_400_000)} days`);
  }, 10_000).unref();
});
