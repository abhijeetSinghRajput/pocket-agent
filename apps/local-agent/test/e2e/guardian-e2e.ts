// Real-process test of the Guardian (G1), Windows: the packaged agent under its supervisor task,
// session hosts on, the Guardian under its own task, a fake backend (outages, failed sign-ins,
// revocation) and a stand-in for Claude Code. Isolated: own state folder, profile, npm prefix,
// tasks. Never touches the live install.
//
//   npx tsx test/e2e/guardian-e2e.ts <package.tgz> <newer.tgz>
//   E2E_TIMING=fast|real (default fast): the length of the deliberate waits and of the Guardian's
//   test ticks, see timing.ts. GUARDIAN_E2E_PRODUCTION=1: the Guardian's own production waits.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { pauseStarts } from '../../src/desired-state.js';
import { packageFingerprint, packageVersion } from '../../src/guardian/fingerprint.js';
import { guardianRecoveryFile, guardianTaskName, packagePaths } from '../../src/guardian/paths.js';
import { queryLock, type LockRole } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { listHosts } from '../../src/session-host/client.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import {
  GO,
  GUARDIAN_IMPL,
  guardianOn,
  guardianProcessFilter,
  guardianProgram,
  supervisorAndGuardianFilter,
} from './guardian-impl.js';
import { describeTiming, T } from './timing.js';

const [tgz, newerTgz] = process.argv.slice(2);
if (!tgz || !newerTgz) throw new Error('usage: guardian-e2e.ts <package.tgz> <newer.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-guardian-e2e-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const PKG = packagePaths(PREFIX);
const CLI = PKG.cliPath;
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const RELEASE = path.join(ROOT, 'release');
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  POCKET_AGENT_CLAUDE_PATH: path.join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs'),
  FAKE_RELEASE: RELEASE,
  FAKE_CLAUDE_LOG: path.join(ROOT, 'claude'),
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
for (const k of [
  'POCKET_AGENT_MANAGED_SESSION',
  'POCKET_AGENT_RUNTIME_PID',
  'POCKET_AGENT_SHELL_OWNER',
  'NODE_ENV',
])
  delete ENV[k];
// Shorter waits than the design's (minutes); the rules are the same. The values per tier are in
// timing.ts (real: ~30 min for the run; fast: shorter still).
const TEST_TIMING = T.guardian.timing;
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

/** GUARDIAN_E2E_PRODUCTION=1: the design's own waits (no test file); only the timing scenarios. */
const PROD = process.env['GUARDIAN_E2E_PRODUCTION'] === '1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = ENV, timeoutMs = 600_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
const cli = (args: string[]) => run(process.execPath, [CLI, ...args]);
function check(c: unknown, m: string): asserts c {
  if (!c) throw new Error(m);
}
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number): Promise<number> {
  const t0 = Date.now();
  if (PROD) ms *= 6;
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out (${Math.round(ms / 1000)} s) waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}
const pidOf = async (role: LockRole) => {
  const l = await queryLock(HOME, role);
  return l.state === 'held' ? l.info.pid : null;
};
const kill = (pid: number, tree = false) =>
  run('taskkill.exe', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], process.env);
const events = (): Array<Record<string, unknown>> => {
  try {
    return readFileSync(path.join(HOME, 'guardian', 'state', 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const memory = (): { lkg?: { version: string }; bad: string[] } => {
  try {
    return JSON.parse(readFileSync(path.join(HOME, 'guardian', 'state', 'memory.json'), 'utf8')) as {
      lkg?: { version: string };
      bad: string[];
    };
  } catch {
    return { bad: [] };
  }
};
const taskInstalled = async (name: string) => (await new ScheduledTask(name).status()).installed;
const claudeTurns = (tag: string) =>
  readdirSync(ROOT)
    .filter((n) => n.startsWith('claude.'))
    .flatMap((n) => readFileSync(path.join(ROOT, n), 'utf8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => typeof e['turn'] === 'string' && (e['turn'] as string).includes(`[${tag}]`)).length;
/** User data that recovery must never change. */
const KEPT = ['config.json', 'credentials.dpapi', 'policy.json', 'intent.json'];
const keptHashes = () =>
  KEPT.map((f) => {
    try {
      return `${f}:${createHash('sha256')
        .update(readFileSync(path.join(HOME, f)))
        .digest('hex')
        .slice(0, 12)}`;
    } catch {
      return `${f}:missing`;
    }
  }).join(' ');

// ── Fake backend (outage, failed sign-ins, revocation) ──
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
type Frame = { eventType: string; eventId?: string; sessionId?: string; payload: Record<string, unknown> };
const backend = {
  server: null as Server | null,
  wss: null as WebSocketServer | null,
  port: 0,
  live: null as WebSocket | null,
  version: null as string | null,
  rejectUntil: 0,
  revoked: false,
  frames: [] as Frame[],
};
async function startBackend(port = 0) {
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) =>
    res.writeHead(req.url?.startsWith('/health') ? 200 : 404).end('{}'),
  );
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    const ok = String(req.headers.authorization ?? '').includes(SECRET);
    if (!ok || backend.revoked || Date.now() < backend.rejectUntil) {
      const body = backend.revoked ? '{"error":"device_revoked"}' : '{"error":"unauthorized"}';
      return void socket.end(
        `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
      );
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      backend.live = ws;
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as Frame;
        backend.frames.push(f);
        if (f.eventType === 'device.connected') backend.version = String(f.payload['agentVersion']);
        if (f.eventId) ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
      });
      ws.on('close', () => {
        if (backend.live === ws) {
          backend.live = null;
          backend.version = null;
        }
      });
      ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  backend.port = (server.address() as { port: number }).port;
  backend.server = server;
  backend.wss = wss;
}
async function stopBackend() {
  for (const c of backend.wss?.clients ?? []) c.terminate();
  backend.server?.closeAllConnections();
  await new Promise<void>((r) => (backend.server ? backend.server.close(() => r()) : r()));
  backend.live = null;
  backend.version = null;
}
const online = (version?: string) =>
  backend.live?.readyState === 1 && (!version || backend.version === version);
const send = (m: unknown) => backend.live?.send(JSON.stringify(m));
const acks = (id: string) =>
  backend.frames
    .filter((f) => f.eventType === 'command.ack' && f.payload['commandId'] === id)
    .map((f) => String(f.payload['status']));

const results: string[] = [];
const TIMING_SCENARIOS =
  /set up|Supervisor task deleted|Guardian task deleted|killed at the same moment|corrupted runtime|ran through the rollback|cut short/;
async function scenario(name: string, fn: () => Promise<string>) {
  if (PROD && !TIMING_SCENARIOS.test(name)) return;
  log(`▶ ${name}`);
  try {
    const d = await fn();
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(`FAIL  ${name}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
  }
}
async function sampleGuardian(seconds: number) {
  const pid = await pidOf('guardian');
  if (!pid) return 'guardian not running';
  const q = async () => {
    const r = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$p = Get-Process -Id ${pid}; "$($p.TotalProcessorTime.TotalMilliseconds) $($p.WorkingSet64) $($p.PrivateMemorySize64)"`,
      ],
      process.env,
    );
    const [cpu, ws, priv] = r.out.trim().split(/\s+/).map(Number);
    return { cpu: cpu!, ws: ws!, priv: priv! };
  };
  const a = await q();
  await sleep(seconds * 1000);
  const b = await q();
  const cpuPct = ((b.cpu - a.cpu) / (seconds * 1000)) * 100;
  return `CPU ${cpuPct.toFixed(3)}% of one core over ${seconds} s (${(b.cpu - a.cpu).toFixed(0)} ms), working set ${(b.ws / 1048576).toFixed(1)} MB, private ${(b.priv / 1048576).toFixed(1)} MB`;
}

const resources: string[] = [];
try {
  await startBackend();
  await mkdir(HOME, { recursive: true });
  await mkdir(PROFILE, { recursive: true });
  await mkdir(PROJECT, { recursive: true });
  log(`root ${ROOT}`);
  log(describeTiming());
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const i = await run(process.execPath, [
    npmCli,
    'install',
    '-g',
    tgz,
    '--prefix',
    PREFIX,
    '--no-fund',
    '--no-audit',
    '--loglevel=error',
  ]);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  const BASE = (await cli(['--version'])).out.trim();
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: `http://127.0.0.1:${backend.port}`,
      deviceId: DEVICE,
      deviceName: 'guardian-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(SECRET);
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({
      projects: [{ name: 'p', path: PROJECT }],
      folderAccess: 'allowed',
      remoteApproval: true,
    }),
  );
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const cfgFile = path.join(HOME, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
  check((await cli(['session-hosts', 'on'])).code === 0, 'session-hosts on failed');
  await cli(['start', '--background']);
  await waitFor('online', () => online(), 90_000);
  await mkdir(path.join(HOME, 'guardian'), { recursive: true });
  // Production: the design's waits; only the once-a-day rollback cap is lifted (two rollbacks are tested).
  writeFileSync(
    path.join(HOME, 'guardian', 'test-timing.json'),
    JSON.stringify(PROD ? { rollbackEveryMs: 0 } : TEST_TIMING),
  );
  const on = await cli(guardianOn());
  check(on.code === 0, `guardian on: ${on.out}`);
  await waitFor('guardian running', async () => !!(await pidOf('guardian')), 90_000);
  log(`online ${BASE}; tasks "${TASK}", "${GTASK}"`);

  await scenario(
    'Guardian set up without administrator rights, from its own copy, outside the npm install',
    async () => {
      const st = JSON.parse((await cli(['guardian', 'status'])).out) as {
        task: { installed: boolean; command?: string };
        running: unknown;
      };
      check(st.task.installed && st.running, 'not running');
      check(
        st.task.command?.includes(guardianProgram(HOME)),
        `task runs ${st.task.command}`,
      );
      check(!st.task.command?.includes('node_modules'), 'the task runs code from the npm install');
      await waitFor('last known good recorded', () => memory().lkg?.version === BASE, T.guardian.lkgRecorded);
      return `own task, own code (${path.relative(HOME, guardianProgram(HOME))}, ${GUARDIAN_IMPL}), last known good ${BASE} recorded after a stable run`;
    },
  );
  resources.push(
    `Guardian at idle (${(TEST_TIMING.tickMs ?? 30_000) / 1000} s test ticks): ${await sampleGuardian(T.guardian.idleSampleSec)}`,
  );

  await scenario(
    'New Guardian code (after an update): "guardian on" replaces the running Guardian, one instance',
    async () => {
      const before = (await pidOf('guardian'))!;
      // The copy differs from the installed package's (as after updating the runtime).
      const slot = path.join(HOME, 'guardian', 'slot-a', 'guardian.js');
      // The Go binary can't be edited while it runs: installing it again replaces it the same way.
      if (!GO)
        writeFileSync(
          slot,
          `${readFileSync(slot, 'utf8')}
// older build
`,
        );
      check((await cli(guardianOn())).code === 0, 'guardian on failed');
      await waitFor(
        'a new Guardian',
        async () => {
          const p = await pidOf('guardian');
          return !!p && p !== before;
        },
        90_000,
      );
      const n = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `@(Get-CimInstance Win32_Process | Where-Object { ${guardianProcessFilter(HOME)} }).Count`,
        ],
        process.env,
      );
      check(n.out.trim() === '1', `${n.out.trim()} Guardian processes`);
      check(!readFileSync(slot, 'utf8').includes('older build'), 'code not replaced');
      return `Guardian ${before} replaced by ${await pidOf('guardian')} with ${GO ? 'the installed binary' : "the package's code"}; exactly one running`;
    },
  );

  await scenario(
    'Supervisor task deleted and supervisor killed: the Guardian puts both back; the agent keeps running',
    async () => {
      const agent = await pidOf('agent');
      await run('schtasks.exe', ['/Delete', '/TN', TASK, '/F'], process.env);
      const t0 = Date.now();
      await kill((await pidOf('supervisor'))!);
      await waitFor('supervisor task back', () => taskInstalled(TASK), 120_000);
      await waitFor('supervisor running', async () => !!(await pidOf('supervisor')), 120_000);
      const ms = Date.now() - t0;
      check((await pidOf('agent')) === agent, 'the agent was restarted (it should not be touched)');
      return `task re-registered and supervisor running ${sec(ms)} after the kill; agent PID ${agent} untouched`;
    },
  );

  await scenario(
    "Guardian task deleted: the supervisor puts it back (the Guardian's code is not touched)",
    async () => {
      const before = createHash('sha256')
        .update(readFileSync(guardianProgram(HOME)))
        .digest('hex');
      await run('schtasks.exe', ['/Delete', '/TN', GTASK, '/F'], process.env);
      const ms = await waitFor('guardian task back', () => taskInstalled(GTASK), 150_000);
      const after = createHash('sha256')
        .update(readFileSync(guardianProgram(HOME)))
        .digest('hex');
      check(before === after, 'guardian code changed');
      return `back after ${sec(ms)}`;
    },
  );

  await scenario(
    'Agent, supervisor and Guardian killed at the same moment: all three come back, one of each',
    async () => {
      const pids = [await pidOf('agent'), await pidOf('supervisor'), await pidOf('guardian')].filter(
        Boolean,
      ) as number[];
      const t0 = Date.now();
      await Promise.all(pids.map((p) => kill(p)));
      await waitFor(
        'all back',
        async () =>
          !!(await pidOf('agent')) &&
          !!(await pidOf('supervisor')) &&
          !!(await pidOf('guardian')) &&
          online(),
        240_000,
      );
      const ms = Date.now() - t0;
      const procs = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process | Where-Object { ${supervisorAndGuardianFilter(HOME)} }).Count`,
        ],
        process.env,
      );
      check(
        Number(procs.out.trim()) === 2,
        `expected one supervisor and one guardian, found ${procs.out.trim()} processes`,
      );
      return `all back and online ${sec(ms)} after the kill (Task Scheduler's 1-minute repetition); exactly one supervisor and one Guardian`;
    },
  );

  await scenario(
    'A network outage, then failed sign-ins, for longer than the rollback wait: nothing is rolled back',
    async () => {
      const before = events().length;
      const port = backend.port;
      await stopBackend();
      await sleep(T.guardian.outage);
      await startBackend(port);
      backend.rejectUntil = Date.now() + T.guardian.rejectFor;
      await sleep(T.guardian.rejectObserve);
      await waitFor('back online', () => online(BASE), 180_000);
      const after = events().slice(before);
      check(
        !after.some((e) => String(e['kind']).startsWith('rollback')),
        `rolled back: ${JSON.stringify(after)}`,
      );
      check(packageVersion(PKG.pkgDir) === BASE, 'installed version changed');
      return `${secs(T.guardian.outage)} offline + ${secs(T.guardian.rejectFor)} of 401s: no rollback, ${BASE} still installed, back online`;
    },
  );

  // A chat whose turn runs through the next recoveries.
  const startChat = createEvent('command.execute', {
    commandId: randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    commandType: 'session.start',
    projectPath: PROJECT,
    text: '[h1] long WAIT',
  });
  send(startChat);
  await waitFor('hosted turn running', () => claudeTurns('h1') === 1, 60_000);
  const hostPid = listHosts(HOME).find((h) => h.name.startsWith('claude-'))?.pid;

  let NEWER = '';
  await scenario(
    'A corrupted runtime package (new version damaged on disk): rolled back to the verified last known good; the chat keeps running',
    async () => {
      const kept = keptHashes();
      const up = await cli(['update', '--package', newerTgz]);
      NEWER = packageVersion(PKG.pkgDir) ?? '';
      check(up.code === 0 && NEWER !== BASE, `update failed: ${up.out.slice(-300)}`);
      await waitFor(`online with ${NEWER}`, () => online(NEWER), 120_000);
      // Damaged on disk (a disk error, a cleanup tool, antivirus): the code is cut in half.
      const cli0 = readFileSync(CLI, 'utf8');
      writeFileSync(CLI, cli0.slice(0, Math.floor(cli0.length / 2)));
      const t0 = Date.now();
      await kill((await pidOf('agent'))!);
      await waitFor(`online with ${BASE} again`, () => online(BASE), 300_000);
      const ms = Date.now() - t0;
      check(
        packageVersion(PKG.pkgDir) === BASE && packageFingerprint(PKG.pkgDir) !== null,
        'not the known good install',
      );
      check(memory().bad.includes(NEWER), 'the broken version is not marked bad');
      check(keptHashes() === kept, `user data changed: ${kept} → ${keptHashes()}`);
      check(
        listHosts(HOME).some((h) => h.pid === hostPid),
        'the session host did not survive',
      );
      return `${NEWER} damaged → rolled back to ${BASE}, online ${sec(ms)} after the crash; session host ${hostPid} kept; config, credentials, policy, intent unchanged`;
    },
  );

  await scenario('The chat that ran through the rollback finishes once', async () => {
    await writeFile(RELEASE, 'go');
    await waitFor('h1 completed', () => acks(startChat.payload.commandId).includes('Completed'), 60_000);
    check(claudeTurns('h1') === 1, `ran ${claudeTurns('h1')}×`);
    return `completed once (acks: ${acks(startChat.payload.commandId).join(', ')})`;
  });

  await scenario(
    'An update cut short (killed after the install was moved aside): the Guardian finishes it',
    async () => {
      const kept = keptHashes();
      const t0 = Date.now();
      const child = execFile(process.execPath, [CLI, 'update', '--package', newerTgz], {
        env: ENV,
        windowsHide: true,
      });
      await waitFor('install moved aside', () => existsSync(PKG.previous), 60_000);
      await kill(child.pid!, true);
      // npm may still be running in its own process: end those too.
      await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${PREFIX}') -and $_.CommandLine -match 'npm' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
        ],
        process.env,
      );
      await waitFor('online again', () => online(), 300_000);
      const ms = Date.now() - t0;
      const v = packageVersion(PKG.pkgDir);
      const what = events()
        .filter((e) => ['rolled-back', 'resumed-starts'].includes(String(e['kind'])))
        .at(-1);
      check(keptHashes() === kept, 'user data changed');
      return `online with ${v} ${sec(ms)} after the cut (${String(what?.['kind'])}); user data unchanged`;
    },
  );

  await scenario(
    'The Guardian killed in the middle of a rollback: the next Guardian finishes it',
    async () => {
      // Make the installed version the broken one again, with the known good one set aside.
      if (packageVersion(PKG.pkgDir) === BASE) {
        const up = await cli(['update', '--package', newerTgz]);
        check(up.code === 0, 'update failed');
      }
      const lkgDir = [
        PKG.previous,
        ...readdirSync(path.dirname(PKG.pkgDir))
          .filter((n) => n.startsWith('pocket-agent.previous'))
          .map((n) => path.join(path.dirname(PKG.pkgDir), n)),
      ].find((d) => existsSync(d) && packageVersion(d) === BASE);
      check(lkgDir, 'no known good install set aside');
      const g = (await pidOf('guardian'))!;
      await kill(g);
      // What a Guardian leaves when it dies right after moving the broken install aside.
      pauseStarts(HOME, 10 * 60_000);
      await kill((await pidOf('agent'))!);
      await waitFor('agent stopped', async () => !(await pidOf('agent')), 30_000);
      const broken = `${PKG.pkgDir}.broken-${Date.now()}`;
      const { renameSync } = await import('node:fs');
      // Windows may still hold a file of the folder for a moment after the agent's exit (a scanner
      // reading what it just wrote): EPERM on a CI runner, 30 Dec 2026. Retry briefly, as the
      // product's own renames do.
      for (let i = 0; ; i++) {
        try {
          renameSync(PKG.pkgDir, broken);
          break;
        } catch (e) {
          if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
          await sleep(500);
        }
      }
      writeFileSync(
        guardianRecoveryFile(HOME),
        JSON.stringify({
          op: 'rollback',
          step: 'moved',
          from: packageVersion(broken),
          to: { dir: lkgDir, version: BASE, fingerprint: packageFingerprint(lkgDir) },
          broken,
          startedAt: new Date().toISOString(),
        }),
      );
      const t0 = Date.now();
      await waitFor(`online with ${BASE}`, () => online(BASE), 300_000);
      check(!existsSync(guardianRecoveryFile(HOME)), 'journal left behind');
      return `a new Guardian (started by its task) finished the rollback: online with ${BASE} ${sec(Date.now() - t0)} later`;
    },
  );

  await scenario('Stopped on purpose: nothing starts it', async () => {
    await cli(['stop']);
    await waitFor('stopped', async () => !(await pidOf('agent')), 60_000);
    await sleep(T.guardian.stoppedStays);
    check(!(await pidOf('agent')), 'the agent was started again');
    await cli(['start', '--background']);
    await waitFor('online', () => online(), 120_000);
    return `stayed stopped for ${secs(T.guardian.stoppedStays)} (longer than every Guardian wait), started again when asked`;
  });

  await scenario(
    'Start at sign-in turned off: the Guardian does not put the supervisor task back',
    async () => {
      check((await cli(['autostart', 'disable'])).code === 0, 'autostart disable failed');
      await sleep(T.guardian.autostartOffStays);
      check(!(await taskInstalled(TASK)), 'the supervisor task was put back');
      check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
      const c2 = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
      await writeFile(cfgFile, JSON.stringify({ ...c2, env: AGENT_ENV }, null, 2));
      await waitFor('supervisor running', async () => !!(await pidOf('supervisor')), 120_000);
      return `task stayed removed for ${secs(T.guardian.autostartOffStays)}; turned back on when asked`;
    },
  );

  await scenario('Guardian turned off: the supervisor does not bring it back', async () => {
    check((await cli(['guardian', 'off'])).code === 0, 'guardian off failed');
    await waitFor('guardian stopped', async () => !(await pidOf('guardian')), 30_000);
    await sleep(T.guardian.guardianOffStays);
    check(!(await taskInstalled(GTASK)) && !(await pidOf('guardian')), 'the Guardian came back');
    check((await cli(guardianOn())).code === 0, 'guardian on failed');
    await waitFor('guardian running', async () => !!(await pidOf('guardian')), 90_000);
    return `stayed off for ${secs(T.guardian.guardianOffStays)}; on again when asked`;
  });

  // Idle cost with the design's own timing (30 s ticks): restart the Guardian without the test file.
  await rm(path.join(HOME, 'guardian', 'test-timing.json'), { force: true });
  await kill((await pidOf('guardian'))!);
  await waitFor('guardian back (design timing)', async () => !!(await pidOf('guardian')), 120_000);
  await sleep(T.guardian.designIdleSettle);
  resources.push(
    `Guardian at idle (design timing, 30 s ticks): ${await sampleGuardian(T.guardian.designIdleSampleSec)}`,
  );
  if (!PROD) writeFileSync(path.join(HOME, 'guardian', 'test-timing.json'), JSON.stringify(TEST_TIMING));
  await kill((await pidOf('guardian'))!);
  await waitFor('guardian back', async () => !!(await pidOf('guardian')), 120_000);

  await scenario(
    'Revocation: the agent stops for good, the Guardian removes its own task and exits',
    async () => {
      backend.revoked = true;
      backend.live?.terminate();
      await waitFor('agent exit', async () => !(await pidOf('agent')), 120_000);
      await waitFor(
        'guardian gone',
        async () => !(await pidOf('guardian')) && !(await taskInstalled(GTASK)),
        120_000,
      );
      await sleep(T.guardian.revokedStays);
      check(!(await pidOf('agent')) && !(await pidOf('guardian')), 'something came back after revocation');
      return `agent stopped, Guardian task removed, nothing restarted for ${secs(T.guardian.revokedStays)}`;
    },
  );
} finally {
  log('cleanup');
  backend.revoked = false;
  await cli(['disconnect', '--yes']).catch(() => undefined);
  // Only this run's tasks and processes (own task names, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK, GTASK])));
  await stopBackend().catch(() => undefined);
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\nRESOURCES\n${resources.join('\n')}\n\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
