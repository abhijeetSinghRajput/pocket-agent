// Real-process test of editor sessions that run our hooks, across restarts of the PC agent (1 Jan
// 2027: after the update to 3.18.4-beta.go.2, two idle VS Code sessions with our hooks loaded were
// shown as "started before Pocket Agent hooks were installed" and could not be messaged again).
//
// The real API (this repo's, on local Mongo + Redis), the packaged PC agent under its Task Scheduler
// supervisor, the real hook relay run the way Claude Code runs it (the command from settings.json,
// the hook's JSON on stdin), and stand-ins for Claude Code sessions: a live process, its
// <claude config>/sessions/<pid>.json and its transcript. After a restart, a crash, an update and a
// Guardian recovery, every session whose CURRENT process ran our hooks is messageable again with no
// new hook from it; a session with no proof never is (another home's hook, a hook from an earlier
// process of the session, settings.json alone, a dead process). Messages and approvals sent from an
// app-like client reach those sessions exactly once; nothing runs twice; history is not lost or
// repeated.
//
//   DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/hooked-sessions-e2e.ts <package.tgz> <newer.tgz>
//   GUARDIAN_IMPL=go GUARDIAN_GO_BINARY=<guardian.exe>: the Guardian scenario with the Go Guardian.
//   E2E_TIMING=fast|real: the Guardian's test ticks (see timing.ts); nothing else waits on purpose.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browser, createUserWithSession, pairDevice, startTestApp } from '../../../api/test/helpers.js';
import { guardianTaskName } from '../../src/guardian/paths.js';
import { queryLock, type LockRole } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { GO, GUARDIAN_IMPL, guardianOn } from './guardian-impl.js';
import { describeTiming, T } from './timing.js';

const [tgz, newerTgz] = process.argv.slice(2);
if (!tgz || !newerTgz) throw new Error('usage: hooked-sessions-e2e.ts <package.tgz> <newer.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-hooked-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const CLAUDE_DIR = path.join(PROFILE, '.claude');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const AGENT_LOG = path.join(HOME, 'agent.log');
const HOOKED_FILE = path.join(HOME, 'hooked-sessions.json');
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: CLAUDE_DIR,
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  // A message to an idle session wakes it through the SDK: this stand-in logs each turn it runs.
  POCKET_AGENT_CLAUDE_PATH: path.join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs'),
  FAKE_CLAUDE_LOG: path.join(ROOT, 'claude'),
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
// NODE_ENV=test is for the API in this process; the PC agent runs as it does for users.
for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER', 'NODE_ENV'])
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
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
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

// ── The real API (with Guardian actions on and a test key, as guardian-api-e2e) ──
const signing = generateKeyPairSync('ed25519');
const KEY_ID = 'test-hooked';
const release = generateKeyPairSync('ed25519');
const t = await startTestApp({
  offlineCheckMs: 2_000,
  env: {
    GUARDIAN_ACTIONS_ENABLED: 'true',
    GUARDIAN_ACTION_SIGNING_KEY: signing.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    GUARDIAN_ACTION_KEY_ID: KEY_ID,
    GUARDIAN_RELEASE_SIGNING_KEY: release.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    GUARDIAN_RELEASE_KEY_ID: 'test-hooked-release',
  },
});
const { cookie } = await createUserWithSession(t.ctx);
const paired = await pairDevice(t, cookie);
const inject = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  t.app.inject({ method, url, headers: browser(cookie), ...(payload ? { payload } : {}) });
const deviceOnline = async () =>
  (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } })).status === 'Online';
const dbCommand = (id: string) => t.ctx.prisma.command.findUniqueOrThrow({ where: { id } });
const apiSessions = (ext: string) =>
  t.ctx.prisma.agentSession.findMany({ where: { deviceId: paired.deviceId, externalSessionId: ext } });

// ── Claude Code stand-ins ──
const hookCommands = (): Record<string, string> => {
  const s = JSON.parse(readFileSync(path.join(CLAUDE_DIR, 'settings.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  const out: Record<string, string> = {};
  for (const [event, groups] of Object.entries(s.hooks))
    for (const g of groups) for (const h of g.hooks) if (h.command.includes('--pocket-agent-hook')) out[event] = h.command;
  return out;
};
interface StandIn {
  name: string;
  sessionId: string;
  cwd: string;
  transcript: string;
  proc: ChildProcess;
  pid: number;
  startedAt: number;
}
const standIns: StandIn[] = [];
const transcriptOf = (sessionId: string, cwd: string) =>
  path.join(CLAUDE_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
const writeSessionFile = (s: StandIn, status: 'idle' | 'busy') =>
  writeFileSync(
    path.join(SESSIONS_DIR, `${s.pid}.json`),
    JSON.stringify({
      pid: s.pid,
      sessionId: s.sessionId,
      cwd: s.cwd,
      startedAt: s.startedAt,
      kind: 'interactive',
      entrypoint: 'claude-vscode',
      status,
    }),
  );
/** A Claude Code process for `sessionId` (a new process of the same session when given one). */
async function standIn(name: string, status: 'idle' | 'busy', sessionId: string = randomUUID()): Promise<StandIn> {
  const cwd = path.join(PROJECT, name);
  await mkdir(cwd, { recursive: true });
  const startedAt = Date.now();
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true });
  const s: StandIn = { name, sessionId, cwd, transcript: transcriptOf(sessionId, cwd), proc, pid: proc.pid!, startedAt };
  await mkdir(path.dirname(s.transcript), { recursive: true });
  if (!existsSync(s.transcript)) writeFileSync(s.transcript, '');
  writeSessionFile(s, status);
  standIns.push(s);
  await sleep(20); // hooks of this process come strictly after its start
  return s;
}
async function endProcess(s: StandIn) {
  s.proc.kill();
  await waitFor(`${s.name} process gone`, () => s.proc.exitCode !== null || s.proc.signalCode !== null, 10_000);
  rmSync(path.join(SESSIONS_DIR, `${s.pid}.json`), { force: true });
}
/** One hook, as Claude Code runs it: the command from settings.json, the hook's JSON on stdin. */
function hook(s: StandIn, event: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> {
  const command = hookCommands()[event];
  if (!command) throw new Error(`no ${event} hook in settings.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...AGENT_ENV };
  for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_HOME', 'NODE_ENV']) delete env[k];
  return new Promise((resolve, reject) => {
    const p = spawn(command, { shell: true, env, cwd: s.cwd, windowsHide: true });
    let out = '';
    p.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${event} hook exited ${code}`));
      resolve(out.trim() ? (JSON.parse(out.trim()) as Record<string, unknown>) : null);
    });
    p.stdin.end(
      JSON.stringify({
        session_id: s.sessionId,
        transcript_path: s.transcript,
        cwd: s.cwd,
        hook_event_name: event,
        permission_mode: 'default',
        ...extra,
      }),
    );
  });
}
/** What Claude Code writes in the transcript after running the Stop hooks (with each hook's command). */
function stopHookSummary(s: StandIn, command: string, at = new Date()) {
  appendFileSync(
    s.transcript,
    `${JSON.stringify({
      type: 'system',
      subtype: 'stop_hook_summary',
      hookCount: 1,
      hookInfos: [{ command, durationMs: 120 }],
      timestamp: at.toISOString(),
      sessionId: s.sessionId,
      uuid: randomUUID(),
    })}\n`,
  );
}
/** Claude's answer as Claude Code writes it in the transcript (the agent also reads it from there). */
function assistantLine(s: StandIn, text: string) {
  appendFileSync(
    s.transcript,
    `${JSON.stringify({
      type: 'assistant',
      uuid: randomUUID(),
      sessionId: s.sessionId,
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`,
  );
}
/** The turn's end: the answer in the transcript, the Stop hook, then Claude Code's note of the hook. */
async function stop(s: StandIn, answer: string, active = false) {
  assistantLine(s, answer);
  await sleep(300);
  const out = await hook(s, 'Stop', { stop_hook_active: active, last_assistant_message: answer });
  stopHookSummary(s, hookCommands()['Stop']!);
  return out;
}
/** A turn typed in the editor. */
async function typedTurn(s: StandIn, prompt: string, answer: string) {
  await hook(s, 'UserPromptSubmit', { prompt });
  return stop(s, answer);
}

// ── What the app sees ──
type Want = 'connected' | 'not-connected' | 'absent';
async function stateOf(s: StandIn): Promise<string> {
  const rows = await apiSessions(s.sessionId);
  if (!rows.length) return 'absent';
  if (rows.length > 1) return `duplicated (${rows.length} rows)`;
  const r = rows[0]!;
  const m = (r.metadata ?? {}) as Record<string, unknown>;
  const c = r.capabilities as Record<string, unknown>;
  if (r.endedAt) return `ended (${r.status})`;
  if (r.status === 'Disconnected') return 'disconnected';
  if (m['hooks'] === 'connected' && c['instructAnytime'] === true && c['instructBetweenTurns'] === true && c['remoteApproval'] === true)
    return 'connected';
  if (m['hooks'] === 'not-connected' && c['instructAnytime'] === false && c['instructBetweenTurns'] === false && c['remoteApproval'] === false)
    return 'not-connected';
  return `unexpected (hooks=${String(m['hooks'])}, caps=${JSON.stringify(c)}, status=${r.status})`;
}
/** Waits until every session shows what it should, then holds it for a discovery scan and checks again. */
async function expectStates(want: Array<[StandIn, Want]>, ms = 120_000) {
  const describe = async () => (await Promise.all(want.map(async ([s]) => `${s.name}=${await stateOf(s)}`))).join(' ');
  const ok = async () => {
    for (const [s, w] of want) if ((await stateOf(s)) !== w) return false;
    return true;
  };
  try {
    await waitFor('the sessions to show their states', ok, ms);
  } catch {
    throw new Error(`states: ${await describe()}; wanted ${want.map(([s, w]) => `${s.name}=${w}`).join(' ')}`);
  }
  await sleep(12_000); // a further scan must not change anything
  check(await ok(), `states changed: ${await describe()}`);
  return describe();
}
/** The log of the current run of the agent (from its last start). */
const currentRunLog = () => {
  const lines = readFileSync(AGENT_LOG, 'utf8').split('\n');
  let i = lines.length - 1;
  while (i > 0 && !/Pocket Agent Local Agent .* starting/.test(lines[i]!)) i--;
  return lines.slice(i);
};
/** Exactly these sessions were reconnected from their proof in this run, each once. */
function restoredThisRun(expected: StandIn[], all: StandIn[]) {
  const lines = currentRunLog();
  for (const s of all) {
    const n = lines.filter((l) => l.includes(`session ${s.sessionId}: its hooks were running before the restart; reconnected`)).length;
    const want = expected.includes(s) ? 1 : 0;
    check(n === want, `${s.name}: reconnected ${n}× in this run (want ${want})`);
  }
  return `reconnected in this run: ${expected.map((s) => s.name).join(', ') || 'none'}`;
}

// ── Messages and approvals, as the app sends them ──
const sessionRow = async (s: StandIn) => (await apiSessions(s.sessionId))[0]!;
async function send(s: StandIn, text: string): Promise<{ status: number; id?: string; error?: string }> {
  const res = await inject('POST', `/sessions/${(await sessionRow(s)).id}/instructions`, {
    text,
    idempotencyKey: randomUUID(),
  });
  const body = res.json() as { command?: { id: string }; error?: string };
  return { status: res.statusCode, ...(body.command ? { id: body.command.id } : {}), ...(body.error ? { error: body.error } : {}) };
}
async function finalStatus(id: string, ms = 120_000) {
  await waitFor(`command ${id} to end`, async () => ['Completed', 'Failed', 'Expired'].includes((await dbCommand(id)).status), ms);
  const c = await dbCommand(id);
  return `${c.status}${c.error ? `:${c.error}` : ''}`;
}
/** Turns the woken Claude ran, by tag. */
const wokenTurns = (tag: string) =>
  readdirSync(ROOT)
    .filter((n) => n.startsWith('claude.'))
    .flatMap((n) => readFileSync(path.join(ROOT, n), 'utf8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => typeof e['turn'] === 'string' && (e['turn'] as string).includes(`[${tag}]`)).length;
const sentTags: string[] = [];
/** Every message sent so far ran exactly once: none again after a restart, crash, update or recovery. */
function noneAgain() {
  for (const tag of sentTags) {
    const n = wokenTurns(tag);
    check(n === 1, `[${tag}] has run ${n}×`);
  }
  return `earlier messages still ran once each (${sentTags.length})`;
}
/** A message to an idle rediscovered session: it is woken and runs the message exactly once. */
async function messageIdle(s: StandIn, tag: string) {
  const r = await send(s, `[${tag}] hello from the phone`);
  check(r.status === 201 && r.id, `send to ${s.name}: HTTP ${r.status} ${r.error ?? ''}`);
  const st = await finalStatus(r.id);
  await sleep(3_000); // a second run would show by now
  const n = wokenTurns(tag);
  check(st === 'Completed' && n === 1, `${s.name} [${tag}]: ran ${n}×, ${st}`);
  sentTags.push(tag);
  return `${s.name} messaged: ran once, Completed`;
}
/** The app refuses a message to a session without proven hooks (the phone shows why). */
async function refused(s: StandIn) {
  const r = await send(s, '[refused] must not be sent');
  check(r.status === 409 && r.error === 'not_supported' && !r.id, `${s.name}: HTTP ${r.status} ${r.error ?? ''} ${r.id ?? ''}`);
  return `${s.name} refused (not_supported)`;
}
/** The chat's messages (agent.output) of a session that contain `marker` (the API stores each event once by its id). */
async function eventsWith(s: StandIn, marker: string) {
  const row = await sessionRow(s);
  const ev = await t.ctx.prisma.agentEvent.findMany({ where: { sessionId: row.id, eventType: 'agent.output' } });
  return ev.filter((e) => JSON.stringify(e.payload).includes(marker)).length;
}
async function waitRecovered(before: number | null) {
  await waitFor(
    'the agent back online',
    async () => {
      const p = await pidOf('agent');
      return !!p && p !== before && (await deviceOnline());
    },
    180_000,
  );
}

const results: string[] = [];
async function scenario(name: string, fn: () => Promise<string>) {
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

try {
  for (const d of [HOME, PROFILE, PROJECT, SESSIONS_DIR]) await mkdir(d, { recursive: true });
  log(`root ${ROOT}`);
  log(`${describeTiming()}; Guardian ${GUARDIAN_IMPL}`);
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const i = await run(process.execPath, [npmCli, 'install', '-g', tgz, '--prefix', PREFIX, '--no-fund', '--no-audit', '--loglevel=error']);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  const baseVersion = (await cli(['--version'])).out.trim();
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({ apiUrl: t.baseUrl, deviceId: paired.deviceId, deviceName: 'hooked-e2e', pairedAt: new Date().toISOString() }),
  );
  await createSecretStore(HOME).save(paired.deviceSecret);
  // Messages to editor sessions allowed (they wake an idle one), remote approvals on: as on a typical install.
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({ projects: [{ name: 'p', path: PROJECT }], folderAccess: 'allowed', observedInstructions: true, remoteApproval: true }),
  );
  const hi = await cli(['hooks', 'install']);
  check(hi.code === 0 && existsSync(path.join(CLAUDE_DIR, 'settings.json')), `hooks install: ${hi.out}`);
  check(Object.keys(hookCommands()).includes('Stop'), 'no Stop hook installed');
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const cfgFile = path.join(HOME, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
  await cli(['start', '--background']);
  await waitFor('PC online in the API', deviceOnline, 90_000);
  log(`online (${baseVersion})`);

  // The sessions. A, B, C ran our hooks in their current process (C is mid-turn, working); H ran
  // them before hooked-sessions.json existed (only its transcript shows it); D never did (hooks in
  // settings.json alone); E's transcript shows a hook of ANOTHER Pocket Agent home; G's process is dead.
  const A = await standIn('A', 'idle');
  await hook(A, 'SessionStart', { source: 'startup' });
  await typedTurn(A, '[A-u1] typed in the editor before the restart', '[A-a1] answer before the restart');
  const B = await standIn('B', 'idle');
  await hook(B, 'SessionStart', { source: 'startup' });
  const C = await standIn('C', 'busy');
  await hook(C, 'SessionStart', { source: 'startup' });
  await hook(C, 'UserPromptSubmit', { prompt: '[C-u1] a long task' });
  await hook(C, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'x' }, tool_use_id: 'toolu_c1' });
  await hook(C, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'x' }, tool_use_id: 'toolu_c1', tool_response: 'ok' });
  const H = await standIn('H', 'idle');
  stopHookSummary(H, hookCommands()['Stop']!);
  const D = await standIn('D', 'idle');
  const E = await standIn('E', 'idle');
  stopHookSummary(E, hookCommands()['Stop']!.replace(/--home\s+"[^"]+"/, '--home "C:/Users/someone/AppData/Roaming/PocketAgent-test"'));
  const G = await standIn('G', 'idle');
  await endProcess(G);
  writeSessionFile(G, 'idle'); // its file outlived it
  const all = [A, B, C, D, E, G, H];
  const hooked: Array<[StandIn, Want]> = [
    [A, 'connected'],
    [B, 'connected'],
    [C, 'connected'],
    [H, 'connected'],
    [D, 'not-connected'],
    [E, 'not-connected'],
    [G, 'absent'],
  ];

  await scenario('First start: sessions with proven hooks connected, the others status only, a dead one not listed', async () => {
    const s = await expectStates(hooked);
    check(existsSync(HOOKED_FILE), 'hooked-sessions.json not written');
    const ids = (JSON.parse(readFileSync(HOOKED_FILE, 'utf8')) as Array<{ sessionId: string }>).map((e) => e.sessionId);
    check([A, B, C].every((x) => ids.includes(x.sessionId)) && ![D, E, G, H].some((x) => ids.includes(x.sessionId)), `hooked-sessions.json: ${ids.join(',')}`);
    return `${s}; ${restoredThisRun([H], all)} (transcript only); ${await refused(D)}`;
  });

  await scenario('Supervised restart: the idle and the working hooked sessions reconnect with no new hook; a message runs once', async () => {
    const before = await pidOf('agent');
    const r = await cli(['restart']);
    check(r.code === 0, `restart: ${r.out}`);
    await waitRecovered(before);
    const s = await expectStates(hooked);
    const st = (await sessionRow(C)).status;
    check(st === 'Running', `C (working) shows ${st}`);
    return `${s}; C Running; ${restoredThisRun([A, B, C, H], all)}; ${noneAgain()}; ${await messageIdle(A, 'r1')}; ${await refused(D)}`;
  });

  await scenario('Crash: the agent killed, the supervisor brings it back; hooked sessions reconnect; a message runs once', async () => {
    const before = (await pidOf('agent'))!;
    await kill(before, true);
    await waitRecovered(before);
    const s = await expectStates(hooked);
    return `${s}; ${restoredThisRun([A, B, C, H], all)}; ${noneAgain()}; ${await messageIdle(B, 'k1')}; ${await refused(E)}`;
  });

  await scenario(
    'Remote approval and a message to the working session (C), then a restart: each decided / run exactly once, nothing again after',
    async () => {
      const toolUseId = `toolu_${randomUUID().slice(0, 8)}`;
      const input = { command: 'git status' };
      await hook(C, 'PreToolUse', { tool_name: 'Bash', tool_input: input, tool_use_id: toolUseId });
      const asked = hook(C, 'PermissionRequest', { tool_name: 'Bash', tool_input: input, permission_suggestions: [] });
      let approvalId = '';
      await waitFor(
        'the approval on the phone',
        async () => {
          const list = (await inject('GET', '/approvals')).json() as { approvals: Array<{ id: string; requestId: string; status: string }> };
          approvalId = list.approvals.find((a) => a.requestId === toolUseId && a.status === 'Pending')?.id ?? '';
          return !!approvalId;
        },
        60_000,
      );
      const d = await inject('POST', `/approvals/${approvalId}/decision`, { decision: 'allow' });
      check(d.statusCode === 200, `decision: HTTP ${d.statusCode} ${d.body}`);
      const answer = await asked;
      const behavior = ((answer?.['hookSpecificOutput'] as Record<string, unknown> | undefined)?.['decision'] as Record<string, unknown> | undefined)?.['behavior'];
      check(behavior === 'allow', `the hook answered ${JSON.stringify(answer)}`);
      await waitFor('approval Approved', async () => (await t.ctx.prisma.approval.findUniqueOrThrow({ where: { id: approvalId } })).status === 'Approved', 60_000);
      await hook(C, 'PostToolUse', { tool_name: 'Bash', tool_input: input, tool_use_id: toolUseId, tool_response: 'clean' });

      // A message while C works: delivered at the end of its turn (Stop), exactly once.
      const m = await send(C, '[c-msg] do this next');
      check(m.status === 201 && m.id, `send to C: HTTP ${m.status} ${m.error ?? ''}`);
      await waitFor('the message queued on the PC', async () => ['Delivered', 'Accepted'].includes((await dbCommand(m.id!)).status), 60_000);
      const first = await stop(C, '[C-a1] task done');
      check(first?.['decision'] === 'block' && String(first['reason']).includes('[c-msg]'), `first Stop answered ${JSON.stringify(first)}`);
      const second = await stop(C, '[C-a2] did it', true);
      check(second === null, `the message came again: ${JSON.stringify(second)}`);
      check((await finalStatus(m.id!)) === 'Completed', `C message ${await finalStatus(m.id!)}`);

      // A restart afterwards: the decision and the message are not delivered again.
      const before = await pidOf('agent');
      check((await cli(['restart'])).code === 0, 'restart failed');
      await waitRecovered(before);
      await expectStates(hooked);
      const after = await stop(C, '[C-a3] idle now');
      check(after === null, `after the restart the Stop hook answered ${JSON.stringify(after)}`);
      const approvals = await t.ctx.prisma.approval.findMany({ where: { requestId: toolUseId } });
      check(approvals.length === 1 && approvals[0]!.status === 'Approved', `approvals for the request: ${approvals.map((a) => a.status).join(',')}`);
      check((await dbCommand(m.id!)).status === 'Completed', 'the message changed after the restart');
      return 'approval asked once, allowed from the app, the hook got "allow" once, Approved; the message delivered at the first Stop only, Completed; nothing again after a restart';
    },
  );

  await scenario('History: what the sessions said before and after the restarts is in the chat exactly once', async () => {
    const counts: string[] = [];
    for (const [s, marker] of [
      [A, '[A-u1]'],
      [A, '[A-a1]'],
      [C, '[C-u1]'],
      [C, '[C-a1]'],
      [C, '[C-a2]'],
      [C, '[C-a3]'],
      [C, '[c-msg]'],
    ] as Array<[StandIn, string]>) {
      await waitFor(`${marker} at the API`, async () => (await eventsWith(s, marker)) >= 1, 30_000).catch(() => 0);
      const n = await eventsWith(s, marker);
      counts.push(`${marker}×${n}`);
      check(n === 1, `${s.name} ${marker}: ${n} events`);
    }
    return counts.join(' ');
  });

  await scenario('Update to a newer runtime (its own safe update): hooked sessions reconnect on the new version; a message runs once', async () => {
    const before = await pidOf('agent');
    const r = await cli(['update', '--package', newerTgz], 600_000);
    check(r.code === 0, `update failed: ${r.out.slice(-400)}`);
    await waitRecovered(before);
    const v = (await cli(['--version'])).out.trim();
    check(v !== baseVersion, `still ${v}`);
    const s = await expectStates(hooked);
    return `${baseVersion} → ${v}; ${s}; ${restoredThisRun([A, B, C, H], all)}; ${noneAgain()}; ${await messageIdle(H, 'u1')}`;
  });

  await scenario(
    `Guardian recovery (${GUARDIAN_IMPL}): supervisor task deleted, supervisor and agent killed; the Guardian restores them; hooked sessions reconnect`,
    async () => {
      await mkdir(path.join(HOME, 'guardian'), { recursive: true });
      writeFileSync(path.join(HOME, 'guardian', 'test-timing.json'), JSON.stringify(T.guardianApi.timing));
      writeFileSync(
        path.join(HOME, 'guardian', 'test-action-keys.json'),
        JSON.stringify({ [KEY_ID]: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }),
      );
      const on = await cli(guardianOn());
      check(on.code === 0, `guardian on: ${on.out}`);
      await waitFor('the Guardian running', async () => !!(await pidOf('guardian')), 60_000);
      const before = (await pidOf('agent'))!;
      const sup = (await pidOf('supervisor'))!;
      await run('schtasks.exe', ['/Delete', '/TN', TASK, '/F'], process.env);
      await kill(sup);
      await kill(before, true);
      const t0 = Date.now();
      await waitFor('the supervisor task put back', async () => (await new ScheduledTask(TASK).status()).installed, 180_000);
      await waitRecovered(before);
      const ms = Date.now() - t0;
      const s = await expectStates(hooked);
      return `back online ${Math.round(ms / 1000)} s after the kill${GO ? ' (Go Guardian)' : ''}; ${s}; ${restoredThisRun([A, B, C, H], all)}; ${noneAgain()}; ${await messageIdle(A, 'g1')}`;
    },
  );

  await scenario(
    'A hook from an EARLIER process of a session proves nothing: reopened in a process that never ran our hooks, it is status only after a restart',
    async () => {
      // F ran our hooks; its editor process then died (no SessionEnd) and the session was reopened in
      // a new process that never ran them (it read settings without our hooks). hooked-sessions.json
      // and the transcript both show F's hooks, but from before the new process started.
      const F1 = await standIn('F', 'idle');
      await hook(F1, 'SessionStart', { source: 'startup' });
      await typedTurn(F1, '[F-u1] hi', '[F-a1] hello');
      await expectStates([[F1, 'connected']]);
      await endProcess(F1);
      await sleep(1_100);
      const F2 = await standIn('F', 'idle', F1.sessionId); // the same session, a process started later
      const before = await pidOf('agent');
      check((await cli(['restart'])).code === 0, 'restart failed');
      await waitRecovered(before);
      const s = await expectStates([...hooked, [F2, 'not-connected']]);
      return `${s}; ${restoredThisRun([A, B, C, H], [...all, F2])}; ${noneAgain()}; ${await refused(F2)}`;
    },
  );

  await scenario(
    'hooked-sessions.json lost: only sessions whose transcript shows our Stop hook since their start reconnect (A, C, H), B has no proof',
    async () => {
      const before = await pidOf('agent');
      rmSync(HOOKED_FILE, { force: true });
      check((await cli(['restart'])).code === 0, 'restart failed');
      await waitRecovered(before);
      const s = await expectStates([
        [A, 'connected'],
        [C, 'connected'],
        [H, 'connected'],
        [B, 'not-connected'],
        [D, 'not-connected'],
        [E, 'not-connected'],
        [G, 'absent'],
      ]);
      return `${s}; ${restoredThisRun([A, C, H], all)}; ${noneAgain()}; ${await messageIdle(A, 'f1')}; ${await refused(B)}`;
    },
  );

  await scenario('No session listed twice, none ended by the restarts', async () => {
    const rows = await t.ctx.prisma.agentSession.findMany({ where: { deviceId: paired.deviceId, provider: 'claude-code', mode: 'observed' } });
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.externalSessionId, (counts.get(r.externalSessionId) ?? 0) + 1);
    const dup = [...counts].filter(([, n]) => n > 1);
    check(!dup.length, `duplicated: ${dup.map(([id, n]) => `${id}×${n}`).join(', ')}`);
    for (const s of [A, B, C, D, E, H]) {
      const r = (await apiSessions(s.sessionId))[0]!;
      check(!r.endedAt, `${s.name} ended (${r.status})`);
    }
    return `${rows.length} observed sessions, each once; A B C D E H still open; G never listed`;
  });
} finally {
  log('cleanup');
  await cli(['guardian', 'off']).catch(() => undefined);
  await cli(['disconnect', '--yes']).catch(() => undefined);
  await new ScheduledTask(TASK).remove().catch(() => false);
  await new ScheduledTask(GTASK).remove().catch(() => false);
  for (const s of standIns) s.proc.kill();
  const a = await pidOf('agent');
  if (a) await kill(a, true);
  // Only this run's tasks and processes (own task names, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK, GTASK])));
  await t.close().catch(() => undefined);
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
