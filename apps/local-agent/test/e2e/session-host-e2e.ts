// Real-process test of session hosts (Phase 4a Codex + 4c Claude Code), Windows: the packaged
// agent under its Task Scheduler supervisor, stand-ins for Claude Code and Codex (same protocols),
// a fake backend that keeps one copy per event id (as the API does). Faults: repeated crashes,
// process-tree kills, Job Object termination, approvals across crashes, a network outage with a
// crash during it, and an update mid-turn. Isolated: own state folder, profile, npm prefix, task.
//
//   npx tsx test/e2e/session-host-e2e.ts <package.tgz> <newer.tgz>
//   E2E_TIMING=fast|real: accepted for uniformity; this suite has no deliberate long waits (its
//   faults are instant and the rest is waiting for recovery), so the tiers run the same.
//
//   npx tsx test/e2e/session-host-e2e.ts <package.tgz> <newer.tgz> --stop-cycle <older.tgz>
//   Instead: a prolonged "Stop" from the app (chats kept) and Start, with turns running in both
//   stand-ins. The PC starts on <older.tgz> (e.g. 3.17.1, whose hosts end their chats on any
//   `stopped` in desired-state.json), its turns' hosts are kept through the update to <package.tgz>,
//   then Stop / Start: those turns too must complete once (26 Dec 2026). Then the same with hosts of
//   the new version (a stop that outlasts the hosts' idle-orphan rule), and Stop All ending them.
//   The stop lasts T.sessionHost.stoppedFor (fast 60 s, real 5 min).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { readDesiredState, setDesiredRunning, setDesiredStopped } from '../../src/desired-state.js';
import { askAgentToStop } from '../../src/guardian/actions.js';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { isAlive } from '../../src/proc.js';
import { listHosts } from '../../src/session-host/client.js';
import { hostLogFile, type HostInfo } from '../../src/session-host/protocol.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming, T } from './timing.js';

const argv = process.argv.slice(2);
const stopAt = argv.indexOf('--stop-cycle');
/** --stop-cycle: the older package the PC starts on (see the top). */
const LEGACY = stopAt >= 0 ? argv[stopAt + 1] : undefined;
const [tgz, newerTgz] = argv.filter((_, i) => stopAt < 0 || (i !== stopAt && i !== stopAt + 1));
if (stopAt >= 0 && !LEGACY) throw new Error('--stop-cycle needs the older package');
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
  // The hosts' idle-orphan rule, shortened so that a stop outlasts it (--stop-cycle only).
  ...(LEGACY ? { POCKET_AGENT_HOST_IDLE_MS: String(T.sessionHost.hostIdleMs) } : {}),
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

// ── --stop-cycle: Stop (chats kept) / Start with turns running ──
type Turns = {
  ids: Record<'claude-code' | 'codex', string>;
  sessions: string[];
  before: Record<'claude-code' | 'codex', number>;
  /** Events from here on are this cycle's (the Codex stand-in names every thread thr-1). */
  from: number;
};
/** A WAIT turn in each stand-in, both running. */
async function startTurns(): Promise<Turns> {
  await rm(RELEASE, { force: true });
  const before = { 'claude-code': turnsOf('claude-code'), codex: turnsOf('codex') };
  const from = stored.size;
  const ids = {} as Turns['ids'];
  for (const provider of ['claude-code', 'codex'] as const) {
    const cmd = createEvent('command.execute', {
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
      commandType: 'session.start',
      ...(provider === 'codex' ? { provider: 'codex' } : {}),
      projectPath: PROJECT,
      text: `t${++nTurn} WAIT`,
    });
    ids[provider] = cmd.payload.commandId;
    send(cmd);
    await waitFor(`${provider} turn executing`, () => acks(ids[provider]).includes('Executing'), 60_000);
    await waitFor(`${provider} turn running`, () => turnsOf(provider) === before[provider] + 1, 30_000);
  }
  // The chat of each turn: in its Executing ack.
  const sessionOf = (id: string) =>
    events('command.ack').find(
      (f) =>
        f.payload['commandId'] === id &&
        f.payload['status'] === 'Executing' &&
        f.payload['externalSessionId'],
    )?.payload['externalSessionId'] as string | undefined;
  const sessions = Object.values(ids).map(sessionOf);
  check(sessions.every(Boolean), `no chat id in the Executing acks: ${JSON.stringify(sessions)}`);
  return { ids, before, from, sessions: sessions as string[] };
}
const hostsText = (hs: HostInfo[]) => hs.map((h) => `${h.name}@${h.version}#${h.pid}`).join(', ');
const hostLogTail = (name: string) => {
  try {
    return readFileSync(hostLogFile(HOME, name), 'utf8').trim().split('\n').slice(-3).join(' | ');
  } catch {
    return '(no log)';
  }
};
/** The Guardian's "stop" / "stop-all" (actions.ts stopAgent): the user stop recorded, the agent asked to shut down. */
async function stopFromApp(all: boolean) {
  setDesiredStopped(HOME, 'user_stop', { keepChats: !all });
  const asked = await askAgentToStop(HOME, !all);
  check(asked, 'the agent did not take the shutdown request');
  await waitFor('the agent stopped', async () => (await agentPid()) === null, 60_000);
}
/** The Guardian's "start": a user start; the supervisor starts the agent. */
async function startFromApp() {
  setDesiredRunning(HOME, 'start');
  await backOnline(null, 120_000);
}

/**
 * Stop (chats kept) for T.sessionHost.stoppedFor with both turns running, then Start. `release`:
 * the turns end while the runtime is away (their events are replayed after Start), or after Start
 * (the chats must be back as running). `idle`: a host with no turn, which must end by the idle
 * rule during the stop (proof the stop outlasted it). ('during' only with hosts on the production
 * idle rule: a turn that ends with no runtime makes its host idle, and the shortened rule would end it.)
 */
async function keepChatsCycle(
  label: string,
  turns: Turns,
  opts: { release: 'during' | 'after'; idle?: string; expectOld?: string },
) {
  log(`▶ ${label}`);
  try {
    const all = listHosts(HOME);
    const busy = all.filter((h) => h.name !== opts.idle);
    if (opts.expectOld)
      check(
        busy.filter((h) => h.version === opts.expectOld).length >= 2,
        `expected hosts of ${opts.expectOld} for both turns, have ${hostsText(all)}`,
      );
    if (opts.idle)
      check(
        all.some((h) => h.name === opts.idle),
        `no idle host ${opts.idle}: ${hostsText(all)}`,
      );
    await stopFromApp(false);
    const onDisk = JSON.parse(readFileSync(path.join(HOME, 'desired-state.json'), 'utf8')) as {
      state: string;
    };
    check(onDisk.state === 'stopped-keep-chats', `desired-state.json says ${onDisk.state}`);
    check(readDesiredState(HOME).state === 'stopped', 'not read back as stopped');
    const t0 = Date.now();
    let released = false;
    while (Date.now() - t0 < T.sessionHost.stoppedFor) {
      const p = await agentPid();
      check(p === null, `the agent was started during the stop (PID ${p})`);
      for (const h of busy)
        check(isAlive(h.pid), `host ${h.name} (${h.version}) ended during the stop: ${hostLogTail(h.name)}`);
      for (const id of Object.values(turns.ids))
        check(
          !acks(id).some((a) => !['Received', 'Delivered', 'Executing'].includes(a)),
          `acks during the stop: ${acks(id).join(',')}`,
        );
      if (opts.release === 'during' && !released && Date.now() - t0 > T.sessionHost.stoppedFor / 2) {
        await writeFile(RELEASE, 'go');
        released = true;
        log('  turns released while the runtime is stopped');
      }
      await sleep(2_000);
    }
    if (opts.idle) {
      check(
        !listHosts(HOME).some((h) => h.name === opts.idle),
        `the idle host ${opts.idle} did not end by the ${T.sessionHost.hostIdleMs / 1000} s idle rule: ${hostLogTail(opts.idle)}`,
      );
      check(/orphaned: no runtime/.test(hostLogTail(opts.idle)), `idle host: ${hostLogTail(opts.idle)}`);
    }
    for (const h of busy)
      check(!/ending|exit:/.test(hostLogTail(h.name)), `host ${h.name}: ${hostLogTail(h.name)}`);
    const mark = stored.size;
    await startFromApp();
    const after = () => [...stored.values()].slice(mark);
    // The chats are back, as they were (not ended, listed by the runtime after Start).
    await waitFor(
      'chats listed after Start',
      () =>
        turns.sessions.every((sid) =>
          after().some(
            (f) =>
              (f.eventType === 'agent.sessions.snapshot' &&
                (f.payload['sessions'] as Array<{ externalSessionId: string }>).some(
                  (x) => x.externalSessionId === sid,
                )) ||
              (f.eventType === 'agent.session.updated' && f.sessionId === sid),
          ),
        ),
      60_000,
    );
    if (opts.release === 'after') {
      const snap = after()
        .filter((f) => f.eventType === 'agent.sessions.snapshot')
        .at(-1);
      const st =
        (snap?.payload['sessions'] as Array<{ externalSessionId: string; status: string }> | undefined) ?? [];
      for (const sid of turns.sessions) {
        const s = st.find((x) => x.externalSessionId === sid);
        check(!s || s.status === 'Running', `chat ${sid} is ${s?.status} after Start (expected Running)`);
      }
      await writeFile(RELEASE, 'go');
    }
    for (const [provider, id] of Object.entries(turns.ids))
      await waitFor(`${provider} turn completed`, () => acks(id).includes('Completed'), 180_000);
    await sleep(2_000);
    for (const [provider, id] of Object.entries(turns.ids) as Array<['claude-code' | 'codex', string]>) {
      const a = acks(id);
      check(
        a.filter((x) => x === 'Completed').length === 1,
        `${provider}: completed ${a.filter((x) => x === 'Completed').length}×`,
      );
      check(
        !a.some((x) => x.includes('interrupted') || x.startsWith('Failed')),
        `${provider} acks: ${a.join(',')}`,
      );
      check(
        turnsOf(provider) === turns.before[provider] + 1,
        `${provider}: the turn ran ${turnsOf(provider) - turns.before[provider]}×`,
      );
    }
    for (const sid of turns.sessions) {
      check(
        ![...stored.values()]
          .slice(turns.from)
          .some((f) => f.eventType === 'agent.session.ended' && f.sessionId === sid),
        `chat ${sid} was ended`,
      );
      const replies = [...stored.values()]
        .slice(turns.from)
        .filter((f) => f.eventType === 'agent.output')
        .filter(
          (f) =>
            f.sessionId === sid &&
            f.payload['role'] === 'assistant' &&
            String(f.payload['text']).startsWith('done'),
        );
      check(replies.length === 1, `chat ${sid}: ${replies.length} replies`);
    }
    for (const h of busy) check(isAlive(h.pid), `host ${h.name} gone after Start`);
    const d = `stopped ${Math.round(T.sessionHost.stoppedFor / 1000)} s (hosts ${hostsText(busy)}${opts.idle ? `; idle ${opts.idle} ended by the idle rule` : ''}); both turns completed once${opts.release === 'during' ? ' while stopped, replayed after Start' : ' after Start'}, not interrupted, not re-run, one reply each, chats kept`;
    results.push(`PASS  ${label}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(`FAIL  ${label}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
    await writeFile(RELEASE, 'go').catch(() => undefined);
    if ((await agentPid()) === null) await startFromApp().catch(() => undefined);
  }
}

async function stopCycles(baseVersion: string) {
  // 1. Turns started under the older version; the PC updated with their hosts kept.
  const old = await startTurns();
  log(`turns running under ${baseVersion}: hosts ${hostsText(listHosts(HOME))}`);
  const before = listHosts(HOME);
  const u = await cli(['update', '--package', tgz!], 600_000);
  if (u.code !== 0) {
    results.push(`FAIL  Update ${baseVersion} → new with turns running\n      ${u.out.slice(-400)}`);
    return;
  }
  await backOnline(null);
  const newVersion = (await cli(['--version'])).out.trim();
  const lock = await queryLock(HOME, 'agent');
  const kept = before.every((h) => listHosts(HOME).some((x) => x.name === h.name && x.pid === h.pid));
  results.push(
    `${kept && lock.state === 'held' ? 'PASS' : 'FAIL'}  Update ${baseVersion} → ${newVersion} with turns running keeps their hosts\n      runtime ${lock.state === 'held' ? lock.info.version : lock.state}; hosts ${hostsText(listHosts(HOME))}`,
  );
  await keepChatsCycle(
    `Mixed versions: Stop (chats kept) / Start with turns in ${baseVersion} hosts, runtime ${newVersion}`,
    old,
    {
      release: 'during',
      expectOld: baseVersion,
    },
  );

  // 2. Hosts of the new version, a stop longer than their idle rule (one host idle).
  await rm(RELEASE, { force: true });
  const known = new Set(listHosts(HOME).map((h) => h.name));
  const quick = createEvent('command.execute', {
    commandId: randomUUID(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    commandType: 'session.start',
    projectPath: PROJECT,
    text: `t${++nTurn} quick`,
  });
  send(quick);
  await waitFor('quick turn completed', () => acks(quick.payload.commandId).includes('Completed'), 60_000);
  const idle = listHosts(HOME).find((h) => !known.has(h.name) && h.name.startsWith('claude-'));
  const fresh = await startTurns();
  await keepChatsCycle(
    `New hosts: Stop (chats kept) longer than the hosts' idle rule (${T.sessionHost.hostIdleMs / 1000} s) / Start`,
    fresh,
    { release: 'after', ...(idle ? { idle: idle.name } : {}) },
  );

  // 3. Stop All: the chats end (hosts of every version), and nothing runs them again after Start.
  const label = 'Stop All with turns running ends every host; nothing re-runs after Start';
  log(`▶ ${label}`);
  try {
    const last = await startTurns();
    const hosts = listHosts(HOME);
    await stopFromApp(true);
    await waitFor(
      'every host ended',
      () => listHosts(HOME).length === 0 && hosts.every((h) => !isAlive(h.pid)),
      60_000,
    );
    await sleep(10_000);
    check((await agentPid()) === null, 'the agent was started after Stop All');
    await startFromApp();
    await writeFile(RELEASE, 'go');
    await sleep(10_000);
    for (const [provider, id] of Object.entries(last.ids) as Array<['claude-code' | 'codex', string]>) {
      check(!acks(id).includes('Completed'), `${provider}: completed after Stop All`);
      check(
        turnsOf(provider) === last.before[provider] + 1,
        `${provider}: the turn ran ${turnsOf(provider) - last.before[provider]}×`,
      );
    }
    const d = `${hosts.length} host(s) (${hostsText(hosts)}) ended; acks ${Object.values(last.ids)
      .map((id) => acks(id).join('/'))
      .join('; ')}`;
    results.push(`PASS  ${label}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(`FAIL  ${label}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
  }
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
    LEGACY ?? tgz,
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

  if (LEGACY) await stopCycles(baseVersion);
  else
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

  if (!LEGACY)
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
