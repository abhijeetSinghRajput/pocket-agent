// Real-process test of session hosts (Phase 4a Codex + 4c Claude Code), Windows: the packaged
// agent under its Task Scheduler supervisor, stand-ins for Claude Code and Codex (same protocols),
// a fake backend that keeps one copy per event id (as the API does). Faults: repeated crashes,
// process-tree kills, Job Object termination, approvals across crashes, a network outage with a
// crash during it, and an update mid-turn. Isolated: own state folder, profile, npm prefix, task.
//
//   npx tsx test/e2e/session-host-e2e.ts <package.tgz> <newer.tgz>
//   E2E_TIMING=fast|real: accepted for uniformity; this suite has no deliberate long waits (its
//   faults are instant and the rest is waiting for recovery), so the tiers run the same.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { listHosts } from '../../src/session-host/client.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming } from './timing.js';

const [tgz, newerTgz] = process.argv.slice(2);
if (!tgz || !newerTgz) throw new Error('usage: session-host-e2e.ts <package.tgz> <newer.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-hoste2e-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, defaultAgentHome());
if (TASK === 'Pocket Agent') throw new Error('refusing: would use the real task');
const FIX = path.join(import.meta.dirname, '..', 'fixtures');
const RELEASE = path.join(ROOT, 'release');
const FAKE_CODEX = path.join(ROOT, 'fake-codex.cmd');
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  CODEX_PATH: FAKE_CODEX,
  POCKET_AGENT_CLAUDE_PATH: path.join(FIX, 'fake-claude.mjs'),
  FAKE_RELEASE: RELEASE,
  FAKE_COUNTS: path.join(ROOT, 'codex'),
  FAKE_CLAUDE_LOG: path.join(ROOT, 'claude'),
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER'])
  delete ENV[k];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = ENV, timeoutMs = 600_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
const cli = (args: string[], timeoutMs?: number) => run(process.execPath, [CLI, ...args], ENV, timeoutMs);
function check(c: unknown, m: string): asserts c {
  if (!c) throw new Error(m);
}
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number): Promise<number> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(250);
  }
  return Date.now() - t0;
}
const agentPid = async () => {
  const s = await queryLock(HOME, 'agent');
  return s.state === 'held' ? s.info.pid : null;
};

// What the stand-ins did.
const claudeEvents = () =>
  readdirSync(ROOT)
    .filter((n) => n.startsWith('claude.'))
    .flatMap((n) =>
      readFileSync(path.join(ROOT, n), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
const codexCounts = () => {
  const t = { turnStart: 0, answers: 0, unexpected: 0 };
  for (const n of readdirSync(ROOT).filter((x) => x.startsWith('codex.'))) {
    const c = JSON.parse(readFileSync(path.join(ROOT, n), 'utf8')) as {
      turnStart: number;
      answers: unknown[];
      unexpectedAnswers: number;
    };
    t.turnStart += c.turnStart;
    t.answers += c.answers.length;
    t.unexpected += c.unexpectedAnswers;
  }
  return t;
};
/**
 * Every fake app-server this run started (its counts file is named by its pid). A host's childPid is
 * cmd.exe (the .cmd shim), not the app-server behind it, whose command line doesn't name the root.
 */
const codexPids = () =>
  existsSync(ROOT)
    ? readdirSync(ROOT)
        .filter((x) => /^codex\.\d+$/.test(x))
        .map((x) => Number(x.slice('codex.'.length)))
    : [];

// ── Fake backend ──
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
type Frame = { eventType: string; eventId: string; sessionId?: string; payload: Record<string, unknown> };
const stored = new Map<string, Frame>();
let live: WebSocket | null = null;
let offline = false;
const wss = new WebSocketServer({ noServer: true });
const server = createServer((req, res) =>
  res.writeHead(req.url?.startsWith('/health') ? 200 : 404).end('{}'),
);
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => undefined);
  if (offline || !String(req.headers.authorization).includes(SECRET)) return void socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    live = ws;
    ws.on('message', (d) => {
      if (offline) return;
      const f = JSON.parse(d.toString()) as Frame;
      if (!stored.has(f.eventId)) stored.set(f.eventId, f);
      ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
    });
    const p = setInterval(() => ws.ping(), 5_000);
    ws.on('close', () => clearInterval(p));
    ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;
const events = (type: string) => [...stored.values()].filter((f) => f.eventType === type);
const acks = (id: string) =>
  events('command.ack')
    .filter((f) => f.payload['commandId'] === id)
    .map(
      (f) => `${String(f.payload['status'])}${f.payload['error'] ? `:${String(f.payload['error'])}` : ''}`,
    );
const online = () => live !== null && live.readyState === 1;
const send = (m: unknown) => live?.send(JSON.stringify(m));

async function backOnline(oldPid: number | null, ms = 120_000) {
  await waitFor(
    'runtime back online',
    async () => {
      const p = await agentPid();
      return !!p && p !== oldPid && online();
    },
    ms,
  );
}
const killOutright = async (pid: number) => void process.kill(pid, 'SIGKILL');
const killTree = async (pid: number) =>
  void (await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env));
const killJob = async (pid: number) => {
  const r = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(import.meta.dirname, 'job.ps1'),
      '-Mode',
      'adopt',
      '-TargetPid',
      String(pid),
    ],
    process.env,
  );
  check(r.out.includes('job-terminated'), `job helper: ${r.out}`);
};

const results: string[] = [];
let nTurn = 0;
const turnsOf = (provider: 'claude-code' | 'codex') =>
  provider === 'codex' ? codexCounts().turnStart : claudeEvents().filter((e) => e['turn']).length;
const answersOf = (provider: 'claude-code' | 'codex') =>
  provider === 'codex' ? codexCounts().answers : claudeEvents().filter((e) => e['decision']).length;

async function scenario(
  provider: 'claude-code' | 'codex',
  name: string,
  opts: { approve?: boolean; fault: () => Promise<void> },
) {
  const label = `${provider === 'codex' ? 'Codex' : 'Claude Code'}: ${name}`;
  log(`▶ ${label}`);
  try {
    await rm(RELEASE, { force: true });
    const turnsBefore = turnsOf(provider);
    const answersBefore = answersOf(provider);
    const permsBefore = events('agent.permission.requested').length;
    const cmd = createEvent('command.execute', {
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      commandType: 'session.start',
      ...(provider === 'codex' ? { provider: 'codex' } : {}),
      projectPath: PROJECT,
      text: `t${++nTurn} WAIT${opts.approve ? ' APPROVE' : ''}`,
    });
    const id = cmd.payload.commandId;
    send(cmd);
    await waitFor('turn executing', () => acks(id).includes('Executing'), 60_000);
    await waitFor('turn running', () => turnsOf(provider) === turnsBefore + 1, 30_000);
    let asked: Frame | undefined;
    if (opts.approve) {
      await waitFor(
        'approval asked',
        () => events('agent.permission.requested').length === permsBefore + 1,
        30_000,
      );
      asked = events('agent.permission.requested').at(-1)!;
    }
    const t0 = Date.now();
    await opts.fault();
    if (asked) {
      await sleep(1_500); // the picked-up chat asks again (same event id: still one on the phone)
      check(
        events('agent.permission.requested').length === permsBefore + 1,
        'the approval reached the phone twice',
      );
      const decision = createEvent(
        'approval.decision',
        { approvalId: randomUUID(), requestId: String(asked.payload['requestId']), decision: 'allow' },
        { sessionId: asked.sessionId! },
      );
      send(decision);
      send(decision); // re-sent (a reconnect)
    }
    await writeFile(RELEASE, 'go');
    await waitFor('turn completed', () => acks(id).includes('Completed'), 180_000);
    await sleep(1_000);
    const a = acks(id);
    check(
      a.filter((x) => x === 'Completed').length === 1,
      `completed ${a.filter((x) => x === 'Completed').length}×`,
    );
    check(!a.some((x) => x.includes('interrupted') || x.startsWith('Failed')), `acks: ${a.join(',')}`);
    check(turnsOf(provider) === turnsBefore + 1, `the turn ran ${turnsOf(provider) - turnsBefore}×`);
    const seen = new Map<string, number>();
    for (const f of events('agent.output')) {
      if (f.payload['role'] !== 'assistant' || !String(f.payload['text']).startsWith('done')) continue;
      const k = `${f.sessionId}|${String(f.payload['text'])}`;
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    check(
      [...seen.values()].every((n) => n === 1),
      'a reply reached the phone twice',
    );
    if (opts.approve) {
      const answers = answersOf(provider) - answersBefore;
      check(answers === 1, `the agent got ${answers} answers to its approval`);
      check(codexCounts().unexpected === 0, 'Codex got an unexpected answer');
      check(!claudeEvents().some((e) => e['unexpected_response']), 'Claude Code got an unexpected answer');
    }
    const d = `completed once ${Math.round((Date.now() - t0) / 1000)} s after the fault; not interrupted, not re-run, reply once${opts.approve ? ', approval asked once and answered once' : ''}`;
    results.push(`PASS  ${label}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    offline = false;
    results.push(`FAIL  ${label}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
    await backOnline(null, 120_000).catch(() => undefined);
  }
}

/** Working set (MB) of processes. */
async function usage(pids: number[]): Promise<Array<{ pid: number; mb: number; name: string }>> {
  if (!pids.length) return [];
  const r = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1} {2}' -f $_.Id, [math]::Round($_.WorkingSet64/1MB,1), $_.ProcessName }`,
    ],
    process.env,
  );
  return r.out
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [pid, mb, name] = l.trim().split(/\s+/);
      return { pid: Number(pid), mb: Number(mb), name: name ?? '' };
    });
}
/** Those of `pids` still running fake-app-server.mjs (a reused pid is never taken for one). */
async function liveFakes(pids: number[]): Promise<number[]> {
  if (!pids.length) return [];
  const r = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "${pids.map((p) => `ProcessId=${p}`).join(' OR ')}" | Where-Object { $_.CommandLine -like '*fake-app-server.mjs*' } | ForEach-Object { $_.ProcessId }`,
    ],
    process.env,
  );
  return r.out
    .trim()
    .split(/\r?\n/)
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}
const resources: string[] = [];
async function sample(label: string) {
  const a = await agentPid();
  const sup = await queryLock(HOME, 'supervisor');
  const hosts = listHosts(HOME);
  const rows = await usage([
    ...(a ? [a] : []),
    ...(sup.state === 'held' ? [sup.info.pid] : []),
    ...hosts.map((h) => h.pid),
  ]);
  const by = (pid?: number | null) => rows.find((r) => r.pid === pid);
  const hostMb = hosts.map((h) => by(h.pid)?.mb).filter((x): x is number => typeof x === 'number');
  resources.push(
    `${label}: runtime ${by(a)?.mb ?? '?'} MB, supervisor ${sup.state === 'held' ? (by(sup.info.pid)?.mb ?? '?') : '-'} MB, ${hosts.length} session host(s)${hostMb.length ? ` at ${Math.min(...hostMb)}–${Math.max(...hostMb)} MB each` : ''}`,
  );
}

try {
  await mkdir(HOME, { recursive: true });
  await mkdir(PROFILE, { recursive: true });
  await mkdir(PROJECT, { recursive: true });
  log(`root ${ROOT}`);
  log(describeTiming());
  await writeFile(FAKE_CODEX, `@"${process.execPath}" "${path.join(FIX, 'fake-app-server.mjs')}" %*\r\n`);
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
  const baseVersion = (await cli(['--version'])).out.trim();
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: `http://127.0.0.1:${port}`,
      deviceId: DEVICE,
      deviceName: 'host-e2e',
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
  await waitFor('online', online, 90_000);
  log(`online (${baseVersion}); task "${TASK}"`);
  await sleep(5_000);
  await sample('Idle, no chats');

  for (const provider of ['claude-code', 'codex'] as const) {
    await scenario(provider, 'five crashes in a row mid-turn', {
      fault: async () => {
        for (let k = 0; k < 5; k++) {
          const p = (await agentPid())!;
          await killOutright(p);
          await backOnline(p);
        }
      },
    });
    await scenario(provider, 'runtime process tree killed mid-turn', {
      fault: async () => {
        const p = (await agentPid())!;
        await killTree(p);
        await backOnline(p);
      },
    });
    await scenario(provider, 'runtime Job Object terminated mid-turn', {
      fault: async () => {
        const p = (await agentPid())!;
        await killJob(p);
        await backOnline(p);
      },
    });
    await scenario(provider, 'approval pending across a crash, decided after (sent twice)', {
      approve: true,
      fault: async () => {
        const p = (await agentPid())!;
        await killOutright(p);
        await backOnline(p);
      },
    });
    await scenario(
      provider,
      'network outage: turn ends offline, runtime crashes before the network returns',
      {
        fault: async () => {
          offline = true;
          for (const c of wss.clients) c.terminate();
          await writeFile(RELEASE, 'go');
          await sleep(3_000);
          const p = (await agentPid())!;
          await killOutright(p);
          await waitFor(
            'restarted while offline',
            async () => {
              const q = await agentPid();
              return !!q && q !== p;
            },
            90_000,
          );
          await sleep(2_000);
          offline = false;
          await backOnline(null);
        },
      },
    );
  }
  await sample(`After ${nTurn} chats (idle)`);

  for (const provider of ['claude-code', 'codex'] as const) {
    await scenario(provider, 'update to a newer version mid-turn', {
      fault: async () => {
        const r = await cli(['update', '--package', newerTgz], 600_000);
        check(r.code === 0, `update failed: ${r.out.slice(-400)}`);
        await backOnline(null);
      },
    });
    if (provider === 'claude-code') {
      // Back to the base version for the Codex round (through the same update path).
      const r = await cli(['update', '--package', tgz], 600_000);
      check(r.code === 0, `going back failed: ${r.out.slice(-200)}`);
      await backOnline(null);
    }
  }

  await sample('End, all chats idle');
  const before = listHosts(HOME);
  const pids = before.flatMap((h) => [h.pid, ...(h.childPid ? [h.childPid] : [])]);
  const r = await cli(['disconnect', '--yes']);
  check(r.code === 0, 'disconnect failed');
  await waitFor('every host ended', () => listHosts(HOME).length === 0, 30_000);
  await sleep(2_000);
  const still = [
    ...(await usage(pids)),
    ...(await liveFakes(codexPids())).map((pid) => ({ pid, name: 'fake-app-server' })),
  ];
  results.push(
    still.length
      ? `FAIL  Disconnect ends every session host and agent process\n      still running: ${still.map((s) => `${s.name}(${s.pid})`).join(', ')}`
      : `PASS  Disconnect ends every session host and agent process\n      ${before.length} host(s) and their agent processes ended`,
  );
} finally {
  log('cleanup');
  await cli(['disconnect', '--yes']).catch(() => undefined);
  await new ScheduledTask(TASK).remove().catch(() => false);
  for (const h of listHosts(HOME))
    await run('taskkill.exe', ['/PID', String(h.pid), '/T', '/F'], process.env);
  const a = await agentPid();
  if (a) await run('taskkill.exe', ['/PID', String(a), '/T', '/F'], process.env);
  // This run's fake app-servers that outlived their hosts (their current folder is in the root).
  for (const pid of await liveFakes(codexPids()))
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
  // Only this run's task and processes (own task name, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK])));
  for (const c of wss.clients) c.terminate();
  server.close();
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\nRESOURCES\n${resources.join('\n')}\n\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
