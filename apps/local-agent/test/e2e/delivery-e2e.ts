// Real-process test of message delivery: the real API (this repo's, on local Mongo + Redis), the
// packaged PC agent under its Task Scheduler supervisor with session hosts on, a stand-in for
// Claude Code, and a client that behaves like the app (a message refused because the PC is
// offline is held and sent again once the PC is back). Messages are sent while a turn runs,
// during a restart, and while the runtime is killed. Each must run exactly once and complete:
// none lost, none refused wrongly, none run twice.
//
//   DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/delivery-e2e.ts <package.tgz>
//   E2E_TIMING=fast|real: accepted for uniformity; this suite has no deliberate long waits, so the
//   tiers run the same (see timing.ts).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browser, createUserWithSession, pairDevice, startTestApp } from '../../../api/test/helpers.js';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { listHosts } from '../../src/session-host/client.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming } from './timing.js';

const [tgz] = process.argv.slice(2);
if (!tgz) throw new Error('usage: delivery-e2e.ts <package.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-delivery-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, defaultAgentHome());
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
// NODE_ENV=test is for the API in this process; the PC agent runs as it does for users.
for (const k of [
  'POCKET_AGENT_MANAGED_SESSION',
  'POCKET_AGENT_RUNTIME_PID',
  'POCKET_AGENT_SHELL_OWNER',
  'NODE_ENV',
])
  delete ENV[k];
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
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
  return Date.now() - t0;
}
const agentPid = async () => {
  const s = await queryLock(HOME, 'agent');
  return s.state === 'held' ? s.info.pid : null;
};
const turns = () =>
  readdirSync(ROOT)
    .filter((n) => n.startsWith('claude.'))
    .flatMap((n) =>
      readFileSync(path.join(ROOT, n), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    )
    .filter((e) => typeof e['turn'] === 'string')
    .map((e) => e['turn'] as string);
const ranTimes = (tag: string) => turns().filter((t) => t.includes(`[${tag}]`)).length;

// ── The real API ──
const t = await startTestApp({ offlineCheckMs: 2_000 });
const { user, cookie } = await createUserWithSession(t.ctx);
const paired = await pairDevice(t, cookie);
const post = (url: string, payload: Record<string, unknown>) =>
  t.app.inject({ method: 'POST', url, headers: browser(cookie), payload });
type Cmd = { id: string; status: string; error: string | null; sessionId: string | null };
const dbCommand = (id: string) => t.ctx.prisma.command.findUniqueOrThrow({ where: { id } });
const deviceOnline = async () => {
  const d = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } });
  return d.status === 'Online';
};

/**
 * Sends like the app: a message refused only because the PC is offline (it never reached the PC)
 * is held and sent again, as a new message, once the PC is back. Returns the command that carries
 * the message to the PC, and how many times the app had to send it.
 */
async function appSend(
  sessionId: string,
  text: string,
  key = randomUUID(),
): Promise<{ id: string; sends: number }> {
  let sends = 0;
  for (;;) {
    sends++;
    const res = await post(`/sessions/${sessionId}/instructions`, { text, idempotencyKey: key });
    check(
      res.statusCode === 201 || res.statusCode === 200,
      `send ${text}: HTTP ${res.statusCode} ${res.body}`,
    );
    const c = (res.json() as { command: Cmd }).command;
    if (!(c.status === 'Failed' && c.error === 'device_offline')) return { id: c.id, sends };
    await waitFor('PC online (held on the phone)', deviceOnline, 120_000);
    key = randomUUID();
  }
}
async function finalStatus(id: string, ms = 120_000) {
  await waitFor(
    `command ${id} to end`,
    async () => ['Completed', 'Failed', 'Expired'].includes((await dbCommand(id)).status),
    ms,
  );
  const c = await dbCommand(id);
  return `${c.status}${c.error ? `:${c.error}` : ''}`;
}

const results: string[] = [];
async function scenario(name: string, fn: () => Promise<string>) {
  log(`▶ ${name}`);
  try {
    await rm(RELEASE, { force: true });
    const d = await fn();
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(`FAIL  ${name}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
  }
}
/** Every tagged message ran exactly once and its command completed. */
async function exactlyOnce(sent: Record<string, { id: string; sends: number }>) {
  await waitFor(
    'all to finish',
    async () => {
      for (const s of Object.values(sent))
        if (!['Completed', 'Failed', 'Expired'].includes((await dbCommand(s.id)).status)) return false;
      return true;
    },
    180_000,
  );
  await sleep(3_000); // anything run twice would show by now
  const bad: string[] = [];
  const parts: string[] = [];
  for (const [tag, s] of Object.entries(sent)) {
    const st = await finalStatus(s.id);
    const n = ranTimes(tag);
    parts.push(`${tag}: ran ${n}×, ${st}${s.sends > 1 ? ` (held on the phone, sent ${s.sends}×)` : ''}`);
    if (n !== 1 || st !== 'Completed') bad.push(`${tag} ran ${n}× and ended ${st}`);
  }
  check(!bad.length, bad.join('; '));
  return parts.join('; ');
}

let chat = '';
try {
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
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: t.baseUrl,
      deviceId: paired.deviceId,
      deviceName: 'delivery-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(paired.deviceSecret);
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
  await waitFor('PC online in the API', deviceOnline, 90_000);
  log(`online (${(await cli(['--version'])).out.trim()}), user ${user.id}`);

  // The PC's project list reaches the API just after it connects (device.settings): wait for it.
  await waitFor(
    'project list at the API',
    async () => {
      const d = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } });
      return JSON.stringify(d.projects).includes(JSON.stringify(PROJECT).slice(1, -1));
    },
    60_000,
  );
  // A chat to talk to.
  const start = await post(`/devices/${paired.deviceId}/sessions`, {
    projectPath: PROJECT,
    text: '[s0] hello',
    idempotencyKey: randomUUID(),
  });
  check(start.statusCode === 201, `start: ${start.statusCode} ${start.body}`);
  const startCmd = (start.json() as { command: Cmd }).command;
  const first = await finalStatus(startCmd.id);
  const agentLog = readFileSync(path.join(HOME, 'agent.log'), 'utf8').split(String.fromCharCode(10));
  check(first === 'Completed', `first turn: ${first}; agent log: ${agentLog.slice(-12).join(' | ')}`);
  chat = (await dbCommand(startCmd.id)).sessionId!;
  check(chat, 'no chat linked');

  await scenario('Messages sent while a turn runs are queued and run once each, in order', async () => {
    const sent = {
      a1: await appSend(chat, '[a1] long WAIT'),
      a2: await appSend(chat, '[a2] next'),
      a3: await appSend(chat, '[a3] and next'),
    };
    await waitFor('a1 running', () => ranTimes('a1') === 1, 30_000);
    await writeFile(RELEASE, 'go');
    const r = await exactlyOnce(sent);
    const order = turns()
      .filter((x) => /\[a\d\]/.test(x))
      .map((x) => /\[(a\d)\]/.exec(x)![1]);
    check(order.join(',') === 'a1,a2,a3', `order ${order.join(',')}`);
    return `${r}; order a1,a2,a3`;
  });

  await scenario(
    'A restart while a turn runs and a message waits; another message sent during the restart',
    async () => {
      const sent: Record<string, { id: string; sends: number }> = {
        b1: await appSend(chat, '[b1] long WAIT'),
      };
      await waitFor('b1 running', () => ranTimes('b1') === 1, 30_000);
      sent['b2'] = await appSend(chat, '[b2] waiting behind it');
      const before = await agentPid();
      const restart = cli(['restart']);
      await waitFor(
        'runtime going down',
        async () => (await agentPid()) !== before || !(await deviceOnline()),
        30_000,
      ).catch(() => 0);
      sent['b3'] = await appSend(chat, '[b3] sent during the restart');
      await restart;
      await waitFor(
        'back online',
        async () => (await agentPid()) !== before && (await deviceOnline()),
        120_000,
      );
      await writeFile(RELEASE, 'go');
      return exactlyOnce(sent);
    },
  );

  await scenario(
    'The runtime process tree is killed mid-turn with a message waiting; one more sent right after the kill',
    async () => {
      const sent: Record<string, { id: string; sends: number }> = {
        c1: await appSend(chat, '[c1] long WAIT'),
      };
      await waitFor('c1 running', () => ranTimes('c1') === 1, 30_000);
      sent['c2'] = await appSend(chat, '[c2] waiting behind it');
      const pid = (await agentPid())!;
      await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
      // At once: the API may not know yet that the PC is gone (the message is pending, sent on reconnect).
      sent['c3'] = await appSend(chat, '[c3] sent right after the kill');
      await waitFor(
        'back online',
        async () => {
          const p = await agentPid();
          return !!p && p !== pid && (await deviceOnline());
        },
        180_000,
      );
      await writeFile(RELEASE, 'go');
      return exactlyOnce(sent);
    },
  );

  await scenario('The same message sent twice (a network retry with the same key) runs once', async () => {
    const key = randomUUID();
    const one = await appSend(chat, '[d1] retried', key);
    const two = await post(`/sessions/${chat}/instructions`, { text: '[d1] retried', idempotencyKey: key });
    check((two.json() as { command: Cmd }).command.id === one.id, 'a second command was created');
    return exactlyOnce({ d1: one });
  });

  await scenario('A message sent while the PC is stopped is held and runs once when it is back', async () => {
    const pid = (await agentPid())!;
    // Stop the runtime only (the supervisor brings it back): the API sees the PC offline.
    await run('taskkill.exe', ['/PID', String(pid), '/F'], process.env);
    await waitFor('API sees the PC offline', async () => !(await deviceOnline()), 60_000);
    const e1 = await appSend(chat, '[e1] sent while offline');
    check(e1.sends >= 2, 'expected the API to refuse while offline (held on the phone)');
    return exactlyOnce({ e1 });
  });
} finally {
  log('cleanup');
  await cli(['disconnect', '--yes']).catch(() => undefined);
  await new ScheduledTask(TASK).remove().catch(() => false);
  for (const h of listHosts(HOME))
    await run('taskkill.exe', ['/PID', String(h.pid), '/T', '/F'], process.env);
  const a = await agentPid();
  if (a) await run('taskkill.exe', ['/PID', String(a), '/T', '/F'], process.env);
  // Only this run's task and processes (own task name, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK])));
  await t.close().catch(() => undefined);
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
