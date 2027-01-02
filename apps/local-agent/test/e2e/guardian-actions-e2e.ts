// Real-process test of Guardian G2 remote actions: the real API (with actions on, a test signing
// key) behind a proxy, the packaged agent supervised, the Guardian with actions turned on on the PC.
// Every action is triggered from "the app" (the API's user routes) with the runtime unavailable.
//
//   NODE_ENV=test DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/guardian-actions-e2e.ts <package.tgz>
//   E2E_TIMING=fast|real (default fast): the length of the deliberate waits, see timing.ts.
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browser, createUserWithSession, pairDevice, startTestApp } from '../../../api/test/helpers.js';
import { guardianTaskName, packagePaths } from '../../src/guardian/paths.js';
import { queryLock, type LockRole } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming, T } from './timing.js';
import { guardianOn } from './guardian-impl.js';

const [tgz] = process.argv.slice(2);
if (!tgz) throw new Error('usage: guardian-actions-e2e.ts <package.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-gact-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const CLI = packagePaths(PREFIX).cliPath;
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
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
    if (Date.now() - t0 > ms) throw new Error(`timed out (${Math.round(ms / 1000)} s) waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}
const pidOf = async (role: LockRole) => {
  const l = await queryLock(HOME, role);
  return l.state === 'held' ? l.info.pid : null;
};
const kill = (pid: number) => run('taskkill.exe', ['/PID', String(pid), '/F'], process.env);
const desired = () =>
  JSON.parse(readFileSync(path.join(HOME, 'desired-state.json'), 'utf8')) as {
    state: string;
    reason?: string;
  };

// ── The real API, with actions on and a test signing key ──
const signing = generateKeyPairSync('ed25519');
const KEY_ID = 'test-e2e';
// The API (G3) also wants a separate release-manifest key when actions are on; unused here.
const release = generateKeyPairSync('ed25519');
const t = await startTestApp({
  env: {
    GUARDIAN_ACTIONS_ENABLED: 'true',
    GUARDIAN_ACTION_SIGNING_KEY: signing.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64'),
    GUARDIAN_ACTION_KEY_ID: KEY_ID,
    GUARDIAN_RELEASE_SIGNING_KEY: release.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64'),
    GUARDIAN_RELEASE_KEY_ID: 'test-e2e-release',
  },
});
const { cookie } = await createUserWithSession(t.ctx);
const paired = await pairDevice(t, cookie);
const appPost = (url: string, payload: unknown) =>
  t.app.inject({ method: 'POST', url, headers: browser(cookie), payload: payload as object });
const appGet = (url: string) => t.app.inject({ method: 'GET', url, headers: browser(cookie) });
const deviceOnline = async () =>
  (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } })).status === 'Online';
const guardianView = async () =>
  (await appGet(`/devices/${paired.deviceId}/guardian`)).json().guardian as {
    status: string;
    reachable: boolean;
  };
type ActionView = {
  id: string;
  type: string;
  status: string;
  detail: string | null;
  hasDiagnostics: boolean;
};
async function act(type: string, ms = 120_000): Promise<{ view: ActionView; latencyMs: number }> {
  const t0 = Date.now();
  const r = await appPost(`/devices/${paired.deviceId}/guardian/actions`, {
    type,
    idempotencyKey: randomUUID(),
  });
  check(r.statusCode === 201, `create ${type}: ${r.statusCode} ${r.body}`);
  const id = (r.json() as { action: ActionView }).action.id;
  let view: ActionView | undefined;
  await waitFor(
    `${type} result`,
    async () => {
      const list = (await appGet(`/devices/${paired.deviceId}/guardian/actions`)).json() as {
        actions: ActionView[];
      };
      view = list.actions.find((a) => a.id === id);
      return !!view && ['done', 'failed', 'refused', 'expired'].includes(view.status);
    },
    ms,
  );
  return { view: view!, latencyMs: Date.now() - t0 };
}

/**
 * The API allows one restart/stop a minute per PC. real: wait the minute out. fast: age this
 * test's earlier restart/stop actions in its own test database by that minute instead; the API's
 * rule runs unchanged on what it then sees.
 */
async function restartStopGap() {
  if (T.guardianActions.restartStopGapSleep > 0) return sleep(T.guardianActions.restartStopGapSleep);
  await t.ctx.prisma.guardianAction.updateMany({
    where: { deviceId: paired.deviceId, type: { in: ['restart', 'stop', 'stop-all'] } },
    data: { issuedAt: new Date(Date.now() - 61_000) },
  });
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
  await mkdir(HOME, { recursive: true });
  await mkdir(PROFILE, { recursive: true });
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
      deviceName: 'gact-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(paired.deviceSecret);
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({ projects: [], folderAccess: 'allowed', remoteApproval: false }),
  );
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const cfgFile = path.join(HOME, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
  await cli(['start', '--background']);
  await waitFor('PC online', deviceOnline, 90_000);
  await mkdir(path.join(HOME, 'guardian'), { recursive: true });
  writeFileSync(path.join(HOME, 'guardian', 'test-timing.json'), JSON.stringify(T.guardianActions.timing));
  // The API's test action key, pinned for this test only (production keys are compiled in).
  writeFileSync(
    path.join(HOME, 'guardian', 'test-action-keys.json'),
    JSON.stringify({
      [KEY_ID]: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    }),
  );
  check((await cli(guardianOn())).code === 0, 'guardian on failed');
  await waitFor('Guardian reachable', async () => (await guardianView()).reachable, 90_000);

  await scenario('Remote actions are off on the PC until its owner turns them on there', async () => {
    const r = await act('status', 60_000).catch((e: Error) => ({ error: e.message }));
    const refusedOrNever = 'error' in r || r.view.status === 'refused' || r.view.status === 'expired';
    check(refusedOrNever, `ran without the PC opt-in: ${JSON.stringify(r)}`);
    check((await cli(['guardian', 'actions', 'on'])).code === 0, 'guardian actions on failed');
    return 'not run while off on the PC; turned on with "pocket-agent guardian actions on"';
  });

  await scenario('status: a fresh health report', async () => {
    const { view, latencyMs } = await act('status');
    check(view.status === 'done', JSON.stringify(view));
    return `done in ${(latencyMs / 1000).toFixed(1)} s (tap to result)`;
  });

  await scenario('stop then start from the app, with no help from the runtime', async () => {
    const s = await act('stop');
    check(s.view.status === 'done', JSON.stringify(s.view));
    await waitFor('agent stopped', async () => !(await pidOf('agent')), 90_000);
    check(
      // Its own state on disk: hosts started by older versions end their chats on any "stopped".
      desired().state === 'stopped-keep-chats' &&
        desired().reason === 'user_stop' &&
        (desired() as { keepChats?: boolean }).keepChats === true,
      JSON.stringify(desired()),
    );
    await sleep(T.guardianActions.stoppedStays);
    check(!(await pidOf('agent')), 'something started it again');
    const g = await act('start');
    check(g.view.status === 'done', JSON.stringify(g.view));
    const ms = await waitFor('online', deviceOnline, 120_000);
    return `stop ${(s.latencyMs / 1000).toFixed(1)} s, stayed stopped; start ${(g.latencyMs / 1000).toFixed(1)} s, online ${(ms / 1000).toFixed(0)} s later`;
  });

  await scenario('restart when the runtime is hung (killed, supervisor down too): back online', async () => {
    await restartStopGap(); // one restart or stop a minute (the stop above)
    await kill((await pidOf('supervisor'))!);
    await kill((await pidOf('agent'))!);
    const { view, latencyMs } = await act('restart', 180_000);
    check(view.status === 'done', JSON.stringify(view));
    await waitFor('online', deviceOnline, 180_000);
    return `done in ${(latencyMs / 1000).toFixed(1)} s; supervisor and agent running, online`;
  });

  await scenario('repair-supervision: the supervisor task deleted, repaired at once', async () => {
    await run('schtasks.exe', ['/Delete', '/TN', TASK, '/F'], process.env);
    await kill((await pidOf('supervisor'))!);
    const { view, latencyMs } = await act('repair-supervision');
    check(view.status === 'done', JSON.stringify(view));
    await waitFor(
      'supervisor',
      async () => (await new ScheduledTask(TASK).status()).installed && !!(await pidOf('supervisor')),
      60_000,
    );
    return `task and supervisor back ${(latencyMs / 1000).toFixed(1)} s after the tap (no 90 s grace)`;
  });

  await scenario('diagnostics: uploaded, redacted', async () => {
    // A secret-shaped line in the agent log must not survive.
    const secret = `PocketAgent-Device ${paired.deviceId}:${paired.deviceSecret}`;
    await writeFile(
      path.join(HOME, 'agent.log'),
      `${readFileSync(path.join(HOME, 'agent.log'), 'utf8')}\nleak ${secret}\nghp_${'a'.repeat(36)}\n`,
    );
    const { view } = await act('diagnostics', 180_000);
    check(view.status === 'done' && view.hasDiagnostics, JSON.stringify(view));
    const bundle = (await appGet(`/devices/${paired.deviceId}/guardian/actions/${view.id}/diagnostics`)).body;
    check(bundle.length > 1000 && bundle.length <= 1_048_576, `size ${bundle.length}`);
    check(
      !bundle.includes(paired.deviceSecret) && !bundle.includes(`ghp_${'a'.repeat(36)}`),
      'a secret survived',
    );
    // Real leaks only: a profile path, a domain-qualified name, or the account field (not the word "user" in text).
    const bs = String.fromCharCode(92);
    const me = os.userInfo().username.toLowerCase();
    const plain = bundle
      .split(bs + bs)
      .join(bs)
      .toLowerCase();
    check(
      !plain.includes(`users${bs}${me}${bs}`) && !plain.includes(`users/${me}/`),
      'a profile path with the user name survived',
    );
    check(
      !new RegExp('"userid"' + bs + 's*:' + bs + 's*"[^"]*' + me + '"').test(plain),
      'the account name survived',
    );
    return `${Math.round(bundle.length / 1024)} KB, no device secret, token or user name`;
  });

  await scenario(
    'Stop All: refused without the explicit confirmation; with it, the runtime and its chats stop',
    async () => {
      await restartStopGap(); // one restart or stop a minute
      const no = await appPost(`/devices/${paired.deviceId}/guardian/actions`, {
        type: 'stop-all',
        idempotencyKey: randomUUID(),
      });
      check(
        no.statusCode === 400 && no.json().error === 'confirmation_required',
        `without confirmation: ${no.statusCode} ${no.body}`,
      );
      const r = await appPost(`/devices/${paired.deviceId}/guardian/actions`, {
        type: 'stop-all',
        idempotencyKey: randomUUID(),
        confirmStopAll: true,
      });
      check(r.statusCode === 201, `with confirmation: ${r.statusCode} ${r.body}`);
      const id = (r.json() as { action: ActionView }).action.id;
      await waitFor(
        'stop-all result',
        async () => {
          const list = (await appGet(`/devices/${paired.deviceId}/guardian/actions`)).json() as {
            actions: ActionView[];
          };
          return ['done', 'failed', 'refused'].includes(list.actions.find((a) => a.id === id)?.status ?? '');
        },
        120_000,
      );
      await waitFor('agent stopped', async () => !(await pidOf('agent')), 90_000);
      check(
        desired().state === 'stopped' && (desired() as { keepChats?: boolean }).keepChats === undefined,
        JSON.stringify(desired()),
      );
      await restartStopGap();
      const g = await act('start');
      check(g.view.status === 'done', JSON.stringify(g.view));
      await waitFor('online', deviceOnline, 120_000);
      return 'refused without confirmation (400 confirmation_required); with it: stopped, chats not kept; started again';
    },
  );

  await scenario('Remote actions turned off on the PC again: refused', async () => {
    check((await cli(['guardian', 'actions', 'off'])).code === 0, 'actions off failed');
    const r = await act('status', 60_000).catch((e: Error) => ({ error: e.message }));
    check('error' in r || r.view.status === 'refused' || r.view.status === 'expired', JSON.stringify(r));
    return 'refused / never run';
  });
} finally {
  log('cleanup');
  await cli(['disconnect', '--yes']).catch(() => undefined);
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
