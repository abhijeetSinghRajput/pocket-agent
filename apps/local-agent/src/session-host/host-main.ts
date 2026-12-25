// A session host process: `node session-host.js --home <dir> --name <name> --spec <json> --token <t>`.
// Started by the runtime outside its own process tree (see client.ts); owns one agent process.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import { spawnLines } from '../providers/codex/rpc.js';
import { LineHost } from './host.js';
import {
  hostEnvFile,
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
const spec = JSON.parse(Buffer.from(arg('--spec')!, 'base64url').toString('utf8')) as HostSpec;
const token = arg('--token') ?? randomBytes(24).toString('base64url');
const version = arg('--version') ?? '0';
/** No runtime for this long: the agent is ended and the host exits. */
const IDLE_MS = Number(arg('--idle-ms') ?? 30 * 60_000);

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
  const env = JSON.parse(readFileSync(hostEnvFile(home, name), 'utf8')) as Record<string, string>;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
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
  const child = spawnLines(spec.command, spec.args, spec.shell, spec.dropEnv ?? []);
  const childPid = child.pid ?? null;
  let ended = false;
  const host = new LineHost(child, {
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
      setTimeout(() => process.exit(0), 500);
    },
  });
  server.on('connection', (sock) => host.accept(sock));
  writeHostInfo(home, {
    name,
    pipe,
    token,
    pid: process.pid,
    childPid,
    version,
    startedAt: new Date().toISOString(),
  });
  log(`host ${name} started (PID ${process.pid}): ${spec.command} ${spec.args.join(' ')}`);
  setInterval(() => {
    if (!host.connected && host.disconnectedAt && Date.now() - host.disconnectedAt > IDLE_MS)
      host.end(`no runtime for ${Math.round(IDLE_MS / 60_000)} min`);
  }, 10_000).unref();
});
