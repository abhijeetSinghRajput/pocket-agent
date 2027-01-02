// Real-process test of the Go Guardian recovering a PC whose Node is gone (docs/guardian-node-runtime.md
// §5 and §6b): the PC agent installed and supervised on a COPY of this process's node.exe (the
// PC's "system Node", <root>\sysnode\node.exe), the Go Guardian on, the real API (own database,
// a test release key) listing a runtime in its signed manifest, and a loopback server serving a
// zip of the real node.exe in nodejs.org's layout (test-runtime-base.json; loopback API only).
// Then the copy is deleted and the supervisor and agent killed: the Guardian must report
// node-missing, provision the runtime under <home>\runtime\, switch the supervisor task to it and
// bring everything back. Also: a tampered zip (sha256 mismatch) is refused and nothing switched;
// with a working system Node again, `autostart enable` + `guardian on` switch back (§6b: they
// write their own node).
//
//   GUARDIAN_IMPL=go GUARDIAN_GO_BINARY=<guardian.exe> NODE_ENV=test DATABASE_URL=... REDIS_URL=... \
//     npx tsx test/e2e/guardian-node-missing-e2e.ts <package.tgz>
//   E2E_TIMING=fast|real (default fast): the Guardian's probe gap, see timing.ts.
//
// Never the runner's real Node: only the copy is deleted. Never nodejs.org: the manifest names the
// canonical URL (the Guardian refuses any other), the bytes come from 127.0.0.1.
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GO, guardianOn } from './guardian-impl.js';

if (!GO || process.platform !== 'win32') {
  console.log(
    `not run: needs GUARDIAN_IMPL=go${process.platform === 'win32' ? '' : ' on Windows'} (only the Go Guardian provisions a Node runtime)`,
  );
  process.exit(0);
}

const { browser, createUserWithSession, pairDevice, startTestApp } = await import('../../../api/test/helpers.js');
type TestApp = Awaited<ReturnType<typeof startTestApp>>;
const { ensureIndexes } = await import('../../../api/src/db/indexes.js');
const { createPrisma } = await import('../../../api/src/infra.js');
const { guardianConfigFile, guardianHealthFile, guardianLogFile, guardianTaskName, packagePaths } = await import(
  '../../src/guardian/paths.js'
);
const { queryLock } = await import('../../src/instance-lock.js');
type LockRole = Parameters<typeof queryLock>[1];
const { defaultAgentHome } = await import('../../src/paths.js');
const { taskName } = await import('../../src/scheduled-task.js');
const { createSecretStore } = await import('../../src/secret-store.js');
const { cleanupIsolation, describeCleanup } = await import('./cleanup.js');
const { describeTiming, T, TIER } = await import('./timing.js');

const [baseTgz] = process.argv.slice(2);
if (!baseTgz) throw new Error('usage: guardian-node-missing-e2e.ts <package.tgz>');
if (!process.env['DATABASE_URL'] || !process.env['REDIS_URL'])
  throw new Error('DATABASE_URL and REDIS_URL are required (local Mongo + Redis)');
// The long form of %TEMP% (a runner's is often RUNNER~1): the paths compared below are the real ones.
const ROOT = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'pa-gnode-')));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const SYSNODE_DIR = path.join(ROOT, 'sysnode');
const SYSNODE = path.join(SYSNODE_DIR, 'node.exe');
const ZIPS = path.join(ROOT, 'zips');
const { cliPath: CLI, pkgDir: PKG_DIR } = packagePaths(PREFIX);
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'api');
const NODE = process.versions.node;
const ARCHIVE_ROOT = `node-v${NODE}-win-x64`;
const CANONICAL_PATH = `/dist/v${NODE}/${ARCHIVE_ROOT}.zip`;
const CANONICAL_URL = `https://nodejs.org${CANONICAL_PATH}`;
const RUNTIME_DIR = path.join(HOME, 'runtime', `node-${NODE}-win32-x64`);
const RUNTIME_NODE = path.join(RUNTIME_DIR, 'node.exe');
const RUNTIME_JSON = path.join(HOME, 'guardian', 'state', 'runtime.json');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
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
const same = (a: string | null | undefined, b: string) =>
  !!a && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const readJson = <X>(file: string): X | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as X;
  } catch {
    return null;
  }
};

const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER', 'NODE_ENV'])
  delete ENV[k];
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = ENV, timeoutMs = 600_000, cwd?: string) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(
      cmd,
      args,
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20, ...(cwd ? { cwd } : {}) },
      (e, so, se) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
/** The CLI on the PC's "system Node" (the copy): what it writes as nodePath is the copy. */
const cli = (args: string[], timeoutMs = 600_000) => run(SYSNODE, [CLI, ...args], ENV, timeoutMs);
const lockOf = (role: LockRole) => queryLock(HOME, role);
const pidOf = async (role: LockRole) => {
  const l = await lockOf(role);
  return l.state === 'held' ? l.info.pid : null;
};
const installedVersion = () =>
  readJson<{ version: string }>(path.join(PKG_DIR, 'package.json'))?.version ?? null;
const agentRuns = async () => {
  const l = await lockOf('agent');
  return l.state === 'held' && l.info.version === installedVersion();
};
const killTree = (pid: number) => run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
const ps = (command: string) => run('powershell.exe', ['-NoProfile', '-Command', command], process.env, 60_000);
/** The executable of a process (Win32_Process.ExecutablePath), or null. */
async function exeOf(pid: number | null): Promise<string | null> {
  if (!pid) return null;
  const r = await ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`);
  const p = r.out.trim();
  return r.code === 0 && p ? p : null;
}
/** The supervisor task's <Command> and <Arguments>, from Task Scheduler itself. */
async function taskAction(): Promise<{ command: string; args: string }> {
  const r = await run('schtasks.exe', ['/Query', '/TN', TASK, '/XML'], process.env);
  check(r.code === 0, `schtasks /Query ${TASK}: ${r.out.slice(0, 300)}`);
  const unescape = (s: string) =>
    s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return {
    command: unescape(/<Command>([\s\S]*?)<\/Command>/.exec(r.out)?.[1] ?? ''),
    args: unescape(/<Arguments>([\s\S]*?)<\/Arguments>/.exec(r.out)?.[1] ?? ''),
  };
}
const taskNames = async (node: string) => (await taskAction()).args.toLowerCase().includes(node.toLowerCase());
type Health = { condition: string; note?: string; supervisor?: { state: string } };
const localHealth = () => readJson<Health>(guardianHealthFile(HOME));
const guardianLog = () => {
  try {
    return readFileSync(guardianLogFile(HOME), 'utf8');
  } catch {
    return '';
  }
};
type RuntimeJson = {
  current?: { node: string; sha256: string } | null;
  ready?: { node: string } | null;
  switching?: unknown;
  systemNodePath?: string | null;
  attempts?: number[];
};
const runtimeJson = () => readJson<RuntimeJson>(RUNTIME_JSON);
const guardianJson = () =>
  readJson<{ nodePath: string; supervisorAction: { args: string[] } }>(guardianConfigFile(HOME));
const supervisorJson = () => readJson<{ nodePath: string }>(path.join(HOME, 'supervisor.json'));

// ── A zip in nodejs.org's layout (stored, no compression; '/' names, DOS attributes) ──
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b: Buffer): number {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function zipOf(entries: Array<{ name: string; data?: Buffer }>): Buffer {
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.data ?? Buffer.alloc(0);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // made by MS-DOS (attributes below are DOS ones)
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(e.name.endsWith('/') ? 0x10 : 0x20, 38);
    cd.writeUInt32LE(offset, 42);
    parts.push(local, name, data);
    central.push(cd, name);
    offset += local.length + name.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

// ── The "nodejs.org" stand-in (127.0.0.1 only): serves one path, the canonical one ──
let serving: Buffer | null = null;
const zipHits: Array<{ at: number; url: string; status: number }> = [];
const files = http.createServer((req, res) => {
  const url = req.url ?? '/';
  const status = url === CANONICAL_PATH && serving ? 200 : 404;
  zipHits.push({ at: Date.now(), url, status });
  if (status !== 200) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': serving!.length });
  res.end(serving);
});
await new Promise<void>((r) => files.listen(0, '127.0.0.1', r));
const FILES_URL = `http://127.0.0.1:${(files.address() as net.AddressInfo).port}`;
const hitsSince = (since: number) => zipHits.filter((h) => h.at >= since && h.url === CANONICAL_PATH);

// ── Its own database on the local Mongo (as guardian-repairs-e2e); dropped at the end ──
const dbUrl = (() => {
  const u = new URL(process.env['DATABASE_URL']!);
  if (u.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(u.hostname))
    throw new Error('guardian-node-missing-e2e only runs against a local MongoDB (mongodb://127.0.0.1:…)');
  u.pathname = `/pa_gnode_e2e_${randomBytes(4).toString('hex')}`;
  return u.toString();
})();
const actionKey = generateKeyPairSync('ed25519');
const releaseKey = generateKeyPairSync('ed25519');
const KEY_ID = 'test-gnode-action';
const RELEASE_KEY_ID = 'test-gnode-release';
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');
const pkcs8 = (k: KeyObject) => k.export({ format: 'der', type: 'pkcs8' }).toString('base64');

let t: TestApp | undefined;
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
  await mkdir(ZIPS, { recursive: true });
  log(`root ${ROOT}`);
  log(describeTiming());

  // ── The PC's "system Node": a copy of this process's node.exe ──
  mkdirSync(SYSNODE_DIR, { recursive: true });
  copyFileSync(process.execPath, SYSNODE);
  const v = await run(SYSNODE, ['--version'], process.env);
  check(v.code === 0 && v.out.trim() === `v${NODE}`, `the copy of node.exe answers ${v.out.trim()}`);
  log(`system Node: ${SYSNODE} (v${NODE}); runtime stand-in ${FILES_URL}${CANONICAL_PATH}`);

  // ── The runtime zip: the real node.exe (signed by the OpenJS Foundation), npm present ──
  const nodeExe = readFileSync(process.execPath);
  const genuine = zipOf([
    { name: `${ARCHIVE_ROOT}/` },
    { name: `${ARCHIVE_ROOT}/node.exe`, data: nodeExe },
    { name: `${ARCHIVE_ROOT}/node_modules/` },
    { name: `${ARCHIVE_ROOT}/node_modules/npm/` },
    { name: `${ARCHIVE_ROOT}/node_modules/npm/bin/` },
    // Only its presence is checked (§4.5); nothing here runs npm from the runtime.
    { name: `${ARCHIVE_ROOT}/node_modules/npm/bin/npm-cli.js`, data: Buffer.from('// npm stand-in (guardian-node-missing-e2e)\n') },
    { name: `${ARCHIVE_ROOT}/LICENSE`, data: Buffer.from('MIT\n') },
  ]);
  // Same size, one byte of node.exe changed: what a compromised mirror would serve.
  const tampered = Buffer.from(genuine);
  const flip = 30 + `${ARCHIVE_ROOT}/`.length + 30 + `${ARCHIVE_ROOT}/node.exe`.length + (nodeExe.length >> 1);
  tampered.writeUInt8(tampered.readUInt8(flip) ^ 0xff, flip);
  check(sha256(tampered) !== sha256(genuine) && tampered.length === genuine.length, 'the tampered zip is not tampered');
  writeFileSync(path.join(ZIPS, 'genuine.zip'), genuine);
  log(`runtime zip: ${genuine.length} bytes, sha256 ${sha256(genuine)}`);

  // ── The API on its own database ──
  const push = await new Promise<{ code: number; out: string }>((resolve) =>
    execFile(
      'pnpm exec prisma db push --skip-generate',
      [],
      {
        cwd: API_DIR,
        shell: true,
        windowsHide: true,
        env: { ...process.env, DATABASE_URL: dbUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      },
      (e, so, se) => resolve({ code: e ? 1 : 0, out: `${so}${se}` }),
    ),
  );
  check(push.code === 0, `prisma db push: ${push.out.slice(-500)}`);
  {
    const p = createPrisma(dbUrl);
    try {
      await ensureIndexes(p);
    } finally {
      await p.$disconnect();
    }
  }
  t = await startTestApp({
    env: {
      DATABASE_URL: dbUrl,
      GUARDIAN_ACTIONS_ENABLED: 'true',
      GUARDIAN_ACTION_SIGNING_KEY: pkcs8(actionKey.privateKey),
      GUARDIAN_ACTION_KEY_ID: KEY_ID,
      GUARDIAN_RELEASE_SIGNING_KEY: pkcs8(releaseKey.privateKey),
      GUARDIAN_RELEASE_KEY_ID: RELEASE_KEY_ID,
    },
  });
  const app = t;
  log(`API ${app.baseUrl} (database ${new URL(dbUrl).pathname.slice(1)})`);
  const owner = await createUserWithSession(app.ctx);
  const { cookie } = owner;
  await app.ctx.prisma.user.update({ where: { id: owner.user.id }, data: { isAdmin: true } });
  const paired = await pairDevice(app, cookie);
  const appPost = (url: string, payload: unknown) =>
    app.app.inject({ method: 'POST', url, headers: browser(cookie), payload: payload as object });
  const appGet = (url: string) => app.app.inject({ method: 'GET', url, headers: browser(cookie) });
  const deviceOnline = async () =>
    (await app.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } })).status === 'Online';
  const apiHealth = async () =>
    ((await appGet(`/devices/${paired.deviceId}/guardian`)).json().guardian as {
      reachable: boolean;
      health: Health | null;
    });

  // ── The runtime in the signed manifest, through the admin route (canonical URL, the zip's sha256 and size) ──
  const added = await appPost('/admin/runtimes', {
    node: NODE,
    platform: 'win32',
    arch: 'x64',
    url: CANONICAL_URL,
    sha256: sha256(genuine),
    size: genuine.length,
    publishedAt: new Date().toISOString(),
  });
  check(added.statusCode === 201, `POST /admin/runtimes: ${added.statusCode} ${added.body}`);
  {
    const m = (await app.app.inject({ method: 'GET', url: '/releases/manifest' })).json() as { manifest: string };
    const listed = (JSON.parse(m.manifest) as { runtimes?: Array<{ node: string; url: string; sha256: string }> })
      .runtimes;
    check(
      listed?.some((r) => r.node === NODE && r.url === CANONICAL_URL && r.sha256 === sha256(genuine)),
      `the signed manifest does not list the runtime: ${m.manifest.slice(0, 400)}`,
    );
  }

  // ── The PC: installed, paired, supervised and Guardian on, all on the system Node copy ──
  const i = await run(process.execPath, [NPM_CLI, 'install', '-g', path.resolve(baseTgz), '--prefix', PREFIX, '--no-fund', '--no-audit', '--loglevel=error']);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({ apiUrl: app.baseUrl, deviceId: paired.deviceId, deviceName: 'gnode-e2e', pairedAt: new Date().toISOString() }),
  );
  await createSecretStore(HOME).save(paired.deviceSecret);
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({ projects: [], folderAccess: 'allowed', remoteApproval: false }),
  );
  const auto = await cli(['autostart', 'enable']);
  check(auto.code === 0, `autostart enable failed: ${auto.out}`);
  const supFile = path.join(HOME, 'supervisor.json');
  const supCfg = JSON.parse(await readFile(supFile, 'utf8')) as Record<string, unknown>;
  await writeFile(supFile, JSON.stringify({ ...supCfg, env: AGENT_ENV }, null, 2));
  await cli(['start', '--background']);
  await waitFor('PC online', deviceOnline, 90_000);
  await mkdir(path.join(HOME, 'guardian'), { recursive: true });
  writeFileSync(path.join(HOME, 'guardian', 'test-timing.json'), JSON.stringify(T.guardianNodeMissing.timing));
  writeFileSync(path.join(HOME, 'guardian', 'test-action-keys.json'), JSON.stringify({ [KEY_ID]: spki(actionKey.publicKey) }));
  writeFileSync(
    path.join(HOME, 'guardian', 'test-release-keys.json'),
    JSON.stringify({ [RELEASE_KEY_ID]: spki(releaseKey.publicKey) }),
  );
  writeFileSync(path.join(HOME, 'guardian', 'test-runtime-base.json'), JSON.stringify({ base: FILES_URL }));
  const on = await cli(guardianOn());
  check(on.code === 0, `guardian on failed: ${on.out}`);
  const g0 = guardianJson();
  check(
    same(g0?.nodePath, SYSNODE) && same(g0?.supervisorAction.args[1], SYSNODE),
    `guardian.json does not name the system Node copy: ${JSON.stringify(g0)}`,
  );
  check(await taskNames(SYSNODE), `the supervisor task does not run the copy: ${JSON.stringify(await taskAction())}`);
  await waitFor('supervisor on the system Node copy', async () => same(await exeOf(await pidOf('supervisor')), SYSNODE), 120_000);
  await waitFor('health ok', () => localHealth()?.condition === 'ok', 120_000);
  await waitFor('Guardian reachable', async () => (await apiHealth()).reachable, 180_000);
  log(`setup done: supervisor and agent on ${SYSNODE}, Go Guardian on, health ok`);

  /** The system Node gone: renamed (a running exe can be), its processes killed, then deleted. */
  async function removeSystemNode() {
    const gone = `${SYSNODE}.gone`;
    renameSync(SYSNODE, gone);
    for (const role of ['supervisor', 'agent'] as const) {
      const pid = await pidOf(role);
      if (pid) await killTree(pid);
    }
    const dir = SYSNODE_DIR.replace(/'/g, "''");
    await waitFor(
      'the system Node copy deleted',
      async () => {
        await ps(
          `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${dir}', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
        );
        try {
          rmSync(gone, { force: true });
        } catch {
          return false;
        }
        return !existsSync(gone) && !existsSync(SYSNODE);
      },
      60_000,
    );
    await waitFor('supervisor and agent down', async () => !(await pidOf('supervisor')) && !(await pidOf('agent')), 60_000);
  }
  const RESULT_LINE = 'provision-runtime (on its own): ';
  const attemptsAfter = (offset: number) =>
    guardianLog()
      .slice(offset)
      .split('\n')
      .filter((l) => l.includes(RESULT_LINE));

  // ───────────── Tampered zip ─────────────
  await scenario(
    'Node gone, the runtime served tampered (sha256 mismatch): node-missing reported, the download refused, nothing switched',
    async () => {
      serving = tampered;
      const since = Date.now();
      const logAt = guardianLog().length;
      await removeSystemNode();
      const ms = await waitFor('node-missing in health.json', () => localHealth()?.condition === 'node-missing', 120_000);
      await waitFor('an automatic attempt ended', () => attemptsAfter(logAt).length > 0, T.guardianNodeMissing.attempt);
      const line = attemptsAfter(logAt)[0]!;
      check(
        line.includes('refused: the downloaded runtime does not match the signed manifest; nothing was changed'),
        `attempt: ${line}`,
      );
      check(hitsSince(since).some((h) => h.status === 200), 'the zip was never downloaded from the test base');
      check(
        guardianLog().slice(logAt).includes(`test-runtime-base.json: downloading ${FILES_URL}${CANONICAL_PATH} instead of ${CANONICAL_URL}`),
        'the Guardian did not log the test base',
      );
      // Nothing switched or placed.
      const g = guardianJson();
      check(same(g?.nodePath, SYSNODE) && same(g?.supervisorAction.args[1], SYSNODE), `guardian.json changed: ${JSON.stringify(g)}`);
      check(same(supervisorJson()?.nodePath, SYSNODE), `supervisor.json changed: ${JSON.stringify(supervisorJson())}`);
      check(await taskNames(SYSNODE), `the supervisor task changed: ${JSON.stringify(await taskAction())}`);
      check(!runtimeJson()?.current, `runtime.json has a current runtime: ${JSON.stringify(runtimeJson())}`);
      const left = existsSync(path.join(HOME, 'runtime'))
        ? readdirSync(path.join(HOME, 'runtime')).filter((n) => n.startsWith('node-') || n.startsWith('.staging-'))
        : [];
      check(left.length === 0, `left under runtime\\: ${left.join(', ')}`);
      check(!(await pidOf('supervisor')), 'a supervisor runs (on what?)');
      // Reported: in health.json (with the reason) and in the signed heartbeat. The note carries the
      // attempt's result from the next tick on; the path is compared by its tail, because the
      // Guardian reports the long form of a path the test may hold in 8.3 form (RUNNER~1 on CI).
      const tail = path.join(path.basename(path.dirname(path.dirname(SYSNODE))), 'sysnode', 'node.exe').toLowerCase();
      await waitFor(
        'the refusal in health.json',
        () => {
          const h = localHealth();
          return h?.condition === 'node-missing' && (h.note ?? '').toLowerCase().includes(tail) && /does not match/.test(h.note ?? '');
        },
        T.guardianNodeMissing.attempt,
      ).catch(() => check(false, `health.json ${JSON.stringify(localHealth())}`));
      await waitFor('node-missing in the heartbeat', async () => (await apiHealth()).health?.condition === 'node-missing', 180_000);
      return `node-missing after ${Math.round(ms / 1000)} s; "${line.slice(line.indexOf(RESULT_LINE))}"; guardian.json, supervisor.json, the task and runtime.json unchanged; the heartbeat says node-missing`;
    },
  );

  // ───────────── Provisioned ─────────────
  await scenario(
    'Node still gone, the genuine runtime served: provisioned under <home>\\runtime, the supervisor task switched to it, supervisor and agent back online',
    async () => {
      check(!existsSync(SYSNODE), 'the system Node copy is back');
      serving = genuine;
      const since = Date.now();
      const logAt = guardianLog().length;
      // The Guardian tries on its own at most once in 6 h (runtime.json attempts); there is no
      // timing hook for that, so the tampered try is forgotten here.
      const st = runtimeJson() ?? {};
      writeFileSync(RUNTIME_JSON, JSON.stringify({ ...st, attempts: [] }));
      const t0 = Date.now();
      await waitFor('an automatic attempt ended', () => attemptsAfter(logAt).length > 0, T.guardianNodeMissing.attempt);
      const line = attemptsAfter(logAt)[0]!;
      check(line.includes(`done: Node ${NODE} provisioned (runtime/node-${NODE}-win32-x64); supervisor running on it`), `attempt: ${line}`);
      const took = Date.now() - t0;
      check(hitsSince(since).some((h) => h.status === 200), 'not downloaded from the test base');
      check(existsSync(RUNTIME_NODE), `no ${RUNTIME_NODE}`);
      // runtime.json: current, nothing half-switched, the system Node remembered.
      const r = runtimeJson();
      check(
        r?.current?.node === NODE && r.current.sha256 === sha256(genuine) && !r.switching && same(r.systemNodePath, SYSNODE),
        `runtime.json ${JSON.stringify(r)}`,
      );
      // guardian.json, supervisor.json and the task (what checkTaskAction accepted) name the runtime.
      const g = guardianJson();
      check(same(g?.nodePath, RUNTIME_NODE) && same(g?.supervisorAction.args[1], RUNTIME_NODE), `guardian.json ${JSON.stringify(g)}`);
      check(same(supervisorJson()?.nodePath, RUNTIME_NODE), `supervisor.json ${JSON.stringify(supervisorJson())}`);
      const action = await taskAction();
      check(
        action.args.toLowerCase().includes(RUNTIME_NODE.toLowerCase()) && /conhost\.exe$/i.test(action.command),
        `the supervisor task ${JSON.stringify(action)}`,
      );
      // Running on it, and back online.
      await waitFor('supervisor on the runtime', async () => same(await exeOf(await pidOf('supervisor')), RUNTIME_NODE), 120_000);
      await waitFor('agent running', agentRuns, 180_000);
      check(same(await exeOf(await pidOf('agent')), RUNTIME_NODE), `the agent runs on ${await exeOf(await pidOf('agent'))}`);
      await waitFor('PC online', deviceOnline, 180_000);
      await waitFor('health ok', () => localHealth()?.condition === 'ok', 120_000);
      await waitFor('ok in the heartbeat', async () => (await apiHealth()).health?.condition === 'ok', 180_000);
      return `"${line.slice(line.indexOf(RESULT_LINE))}" ${Math.round(took / 1000)} s after the retry was allowed; task args name ${RUNTIME_NODE}; supervisor and agent run on it; online; health ok`;
    },
  );

  // ───────────── Back to the system Node ─────────────
  await scenario(
    'a working system Node again, then `autostart enable` + `guardian on`: back on the system Node, the runtime kept on disk (§6b)',
    async () => {
      copyFileSync(process.execPath, SYSNODE);
      const a = await cli(['autostart', 'enable']);
      check(a.code === 0, `autostart enable: ${a.out}`);
      const o = await cli(guardianOn());
      check(o.code === 0, `guardian on: ${o.out}`);
      const g = guardianJson();
      check(same(g?.nodePath, SYSNODE) && same(g?.supervisorAction.args[1], SYSNODE), `guardian.json ${JSON.stringify(g)}`);
      check(same(supervisorJson()?.nodePath, SYSNODE), `supervisor.json ${JSON.stringify(supervisorJson())}`);
      check(await taskNames(SYSNODE), `the supervisor task ${JSON.stringify(await taskAction())}`);
      check(!(await taskNames(RUNTIME_NODE)), 'the supervisor task still names the runtime');
      // The running supervisor and agent were started on the runtime: restarted, they use the system Node.
      for (const role of ['supervisor', 'agent'] as const) {
        const pid = await pidOf(role);
        if (pid) await killTree(pid);
      }
      await waitFor('supervisor on the system Node', async () => same(await exeOf(await pidOf('supervisor')), SYSNODE), 180_000);
      await waitFor('agent running', agentRuns, 180_000);
      check(same(await exeOf(await pidOf('agent')), SYSNODE), `the agent runs on ${await exeOf(await pidOf('agent'))}`);
      await waitFor('PC online', deviceOnline, 180_000);
      await waitFor('health ok', () => localHealth()?.condition === 'ok', 120_000);
      check(existsSync(RUNTIME_NODE), 'the provisioned runtime was deleted');
      return `guardian.json, supervisor.json and the task name ${SYSNODE}; supervisor and agent run on it; ${RUNTIME_DIR} kept; health ok`;
    },
  );
} catch (e) {
  results.push(`FAIL  setup\n      ${(e as Error).stack ?? (e as Error).message}`);
  log(`setup failed: ${(e as Error).stack ?? (e as Error).message}`);
} finally {
  if (results.some((r) => r.startsWith('FAIL')))
    for (const f of ['agent.log', 'supervisor.log', path.join('guardian', 'guardian.log'), path.join('guardian', 'state', 'runtime.json')]) {
      const text = existsSync(path.join(HOME, f)) ? readFileSync(path.join(HOME, f), 'utf8') : '(none)';
      console.log(`--- ${f} (last lines)\n${text.split('\n').slice(-40).join('\n')}`);
    }
  log('cleanup');
  // The runner's own Node (the copy may be gone): only this run's home is disconnected.
  if (existsSync(CLI)) await run(process.execPath, [CLI, 'disconnect', '--yes'], ENV, 120_000).catch(() => undefined);
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK, GTASK])));
  await t?.close().catch(() => undefined);
  files.close();
  files.closeAllConnections?.();
  {
    const p = createPrisma(dbUrl);
    await p.$runCommandRaw({ dropDatabase: 1 }).catch(() => undefined);
    await p.$disconnect().catch(() => undefined);
  }
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${TIER} timing`);
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
