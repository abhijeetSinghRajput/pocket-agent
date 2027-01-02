// Real-process test of Guardian G3 repairs (rollback, reinstall, update, reset-state-file,
// fix-api-url) and the security review around them: the real API (actions on, test action and
// release keys, its own temp database and Redis prefix) behind a loopback proxy, a fake npm
// registry on 127.0.0.1 serving tarballs packed here from the package under test, the packaged
// agent supervised and the Guardian with actions turned on, all in one temp root.
//
//   NODE_ENV=test DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/guardian-repairs-e2e.ts <package.tgz>
//   E2E_TIMING=fast|real (default fast): the length of the deliberate waits, see timing.ts.
//
// Never the real npm registry: every package here is the one under test with its one dependency,
// the Claude Agent SDK, replaced by a bundled stub (the agent loads it at start; no chat runs
// here), so npm needs no registry at all; npm's registry and cache point into this run (env and <prefix>/etc/npmrc), and
// the Guardian's guardian.json names the fake registry before the Guardian is (re)started.
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browser, createUserWithSession, pairDevice, startTestApp, type TestApp } from '../../../api/test/helpers.js';
import { ensureIndexes } from '../../../api/src/db/indexes.js';
import { createPrisma } from '../../../api/src/infra.js';
import { actionsJournalFile } from '../../src/guardian/actions.js';
import { packageFingerprint } from '../../src/guardian/fingerprint.js';
import {
  guardianConfigFile,
  guardianEventsFile,
  guardianLogFile,
  guardianMemoryFile,
  guardianTaskName,
  packagePaths,
} from '../../src/guardian/paths.js';
import { queryLock, type LockRole } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming, T, TIER } from './timing.js';
import { guardianOn } from './guardian-impl.js';

const [baseTgz] = process.argv.slice(2);
if (!baseTgz) throw new Error('usage: guardian-repairs-e2e.ts <package.tgz>');
if (!process.env['DATABASE_URL'] || !process.env['REDIS_URL'])
  throw new Error('DATABASE_URL and REDIS_URL are required (local Mongo + Redis)');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-grep-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PKGS = path.join(ROOT, 'pkgs');
const NPM_CACHE = path.join(ROOT, 'npm-cache');
const { cliPath: CLI, pkgDir: PKG_DIR } = packagePaths(PREFIX);
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const TAR = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'api');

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
const sha = (file: string) => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
};
const integrityOf = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;

// ── The fake npm registry (127.0.0.1 only) ──
type Served = { version: string; bytes: Buffer; integrity: string };
const served = new Map<string, Served>();
const registryLog: Array<{ at: number; url: string; status: number }> = [];
const registry = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url ?? '/');
  const reply = (status: number, body: string | Buffer, type = 'application/json') => {
    registryLog.push({ at: Date.now(), url, status });
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  const tar = /^\/tarballs\/(.+)\.tgz$/.exec(url);
  if (tar) {
    const s = served.get(tar[1]!);
    return s ? reply(200, s.bytes, 'application/octet-stream') : reply(404, '{"error":"not_found"}');
  }
  const doc = /^\/@mrcodium\/pocket-agent(?:\/([^/]+))?$/i.exec(url);
  if (doc) {
    const meta = (s: Served) => ({
      name: '@mrcodium/pocket-agent',
      version: s.version,
      dist: { tarball: `${REGISTRY}/tarballs/${s.version}.tgz`, integrity: s.integrity },
    });
    if (doc[1]) {
      const s = served.get(doc[1]);
      return s ? reply(200, JSON.stringify(meta(s))) : reply(404, '{"error":"not_found"}');
    }
    return reply(
      200,
      JSON.stringify({
        name: '@mrcodium/pocket-agent',
        versions: Object.fromEntries([...served.values()].map((s) => [s.version, meta(s)])),
      }),
    );
  }
  return reply(404, '{"error":"not_found"}');
});
await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
const REGISTRY = `http://127.0.0.1:${(registry.address() as net.AddressInfo).port}`;
const registryHits = (version: string, since = 0) =>
  registryLog.filter((r) => r.at >= since && r.url.includes(version));

const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  npm_config_registry: REGISTRY,
  npm_config_cache: NPM_CACHE,
  npm_config_update_notifier: 'false',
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
const cli = (args: string[], timeoutMs = 600_000) => run(process.execPath, [CLI, ...args], ENV, timeoutMs);
const lockOf = (role: LockRole) => queryLock(HOME, role);
const pidOf = async (role: LockRole) => {
  const l = await lockOf(role);
  return l.state === 'held' ? l.info.pid : null;
};
const agentRuns = async (version: string) => {
  const l = await lockOf('agent');
  return l.state === 'held' && l.info.version === version;
};
const kill = (pid: number) => run('taskkill.exe', ['/PID', String(pid), '/F'], process.env);
const fingerprint = () => packageFingerprint(PKG_DIR);
const installedVersion = () => {
  try {
    return (JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return null;
  }
};
const readJson = <X>(file: string): X | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as X;
  } catch {
    return null;
  }
};
const guardianLogSince = (offset: number) => {
  try {
    return readFileSync(guardianLogFile(HOME), 'utf8').slice(offset);
  } catch {
    return '';
  }
};
const guardianLogSize = () => {
  try {
    return statSync(guardianLogFile(HOME)).size;
  } catch {
    return 0;
  }
};
type JournalLine = { kind: string; actionId: string; at: number; outcome?: string; detail?: string };
const journalOf = (actionId: string): JournalLine[] =>
  (existsSync(actionsJournalFile(HOME)) ? readFileSync(actionsJournalFile(HOME), 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as JournalLine;
      } catch {
        return null;
      }
    })
    .filter((l): l is JournalLine => !!l && l.actionId === actionId);

// ── The packages: the one under test, its SDK dependency stubbed and bundled, at several versions ──
const SDK = '@anthropic-ai/claude-agent-sdk';
const SDK_STUB_VERSION = '0.0.0-e2e-stub';
type Pkg = { version: string; tgz: string; bytes: Buffer; integrity: string };
async function makePackages() {
  const src = path.join(PKGS, 'src');
  await mkdir(src, { recursive: true });
  const x = await run(TAR, ['-xzf', path.resolve(baseTgz!), '-C', src, '--strip-components=1'], process.env);
  check(x.code === 0, `extracting ${baseTgz}: ${x.out}`);
  const basePkg = JSON.parse(readFileSync(path.join(src, 'package.json'), 'utf8')) as Record<string, unknown>;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(basePkg['version']));
  check(m, `cannot read the version of ${baseTgz}`);
  const [maj, min, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = (p: number, tag = '') => `${maj}.${min}.${p}${tag ? `-${tag}` : ''}`;
  let n = 0;
  const pack = async (
    version: string,
    tweak?: (dir: string) => void,
  ): Promise<Pkg> => {
    const dir = path.join(PKGS, `v${n++}`);
    cpSync(src, dir, { recursive: true });
    // The Claude Agent SDK (and its peers) replaced by a bundled stub: npm installs the tarball
    // without any registry (see the header). The agent loads it at start; no chat calls it here.
    const pkg: Record<string, unknown> = {
      ...basePkg,
      version,
      dependencies: { [SDK]: SDK_STUB_VERSION },
      bundleDependencies: [SDK],
    };
    const stub = path.join(dir, 'node_modules', ...SDK.split('/'));
    await mkdir(stub, { recursive: true });
    writeFileSync(
      path.join(stub, 'package.json'),
      JSON.stringify({ name: SDK, version: SDK_STUB_VERSION, type: 'module', exports: { '.': './sdk.mjs' } }),
    );
    writeFileSync(
      path.join(stub, 'sdk.mjs'),
      "export function query() { throw new Error('claude-agent-sdk stub (guardian-repairs-e2e): no chats in this test'); }\n",
    );
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
    tweak?.(dir);
    const out = path.join(dir, '..', `out-${n}`);
    await mkdir(out, { recursive: true });
    const p = await run(
      process.execPath,
      [NPM_CLI, 'pack', '--pack-destination', out, '--ignore-scripts', '--loglevel=error'],
      ENV,
      300_000,
      dir,
    );
    const file = readdirSync(out).find((f) => f.endsWith('.tgz'));
    check(p.code === 0 && file, `npm pack ${version}: ${p.out}`);
    const tgz = path.join(out, file);
    const bytes = readFileSync(tgz);
    return { version, tgz, bytes, integrity: integrityOf(bytes) };
  };
  /** A cli.js that answers --version (as the version) and does nothing else (exit 1). */
  const noStart = (version: string) => (dir: string) =>
    writeFileSync(
      path.join(dir, 'dist', 'cli.js'),
      `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\nprocess.exit(1);\n`,
    );
  const v = {
    base: at(patch),
    good: at(patch + 1, 'g3good'),
    noVersion: at(patch + 2, 'g3noversion'),
    noStart: at(patch + 3, 'g3nostart'),
    tamper: at(patch + 4, 'g3tamper'),
    withdrawn: at(patch + 5, 'g3withdrawn'),
    cli: at(patch + 6, 'g3cli'),
    truncated: at(patch + 7, 'g3truncated'),
    interrupt: at(patch + 8, 'g3interrupt'),
    good2: at(patch + 9, 'g3good2'),
    old: patch > 0 ? at(patch - 1, 'g3old') : `${maj}.${Math.max(0, min - 1)}.99-g3old`,
  };
  const base = await pack(v.base);
  const good = await pack(v.good);
  const noVersion = await pack(v.noVersion, (dir) =>
    writeFileSync(path.join(dir, 'dist', 'cli.js'), '#!/usr/bin/env node\nprocess.exit(1);\n'),
  );
  const noStartPkg = await pack(v.noStart, noStart(v.noStart));
  const tamperGenuine = await pack(v.tamper);
  // The same version with one byte of code changed: what a compromised registry would serve.
  const tamperServed = await pack(v.tamper, (dir) =>
    writeFileSync(
      path.join(dir, 'dist', 'cli.js'),
      `${readFileSync(path.join(dir, 'dist', 'cli.js'), 'utf8')}\n// tampered\n`,
    ),
  );
  const withdrawn = await pack(v.withdrawn);
  const cliPkg = await pack(v.cli);
  // Corrupted, and signed as it is (the manifest has this tarball's own hash): cli.js cut in half.
  const truncated = await pack(v.truncated, (dir) => {
    const js = readFileSync(path.join(dir, 'dist', 'cli.js'));
    writeFileSync(path.join(dir, 'dist', 'cli.js'), js.subarray(0, Math.floor(js.length / 2)));
  });
  // Good code with 40 MB of incompressible padding: npm takes long enough to be killed half-way.
  const interrupt = await pack(v.interrupt, (dir) =>
    writeFileSync(path.join(dir, 'dist', 'padding.bin'), randomBytes(40 * 1024 * 1024)),
  );
  const good2 = await pack(v.good2);
  for (const p of [base, good, noVersion, noStartPkg, withdrawn, cliPkg, truncated, interrupt, good2])
    served.set(p.version, p);
  served.set(v.tamper, { ...tamperServed, integrity: tamperServed.integrity });
  return {
    v,
    base,
    good,
    noVersion,
    noStart: noStartPkg,
    tamperGenuine,
    tamperServed,
    withdrawn,
    cli: cliPkg,
    truncated,
    interrupt,
    good2,
  };
}

// ── Its own database on the local Mongo, schema pushed; dropped at the end ──
const dbUrl = (() => {
  const u = new URL(process.env['DATABASE_URL']!);
  if (u.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(u.hostname))
    throw new Error('guardian-repairs-e2e only runs against a local MongoDB (mongodb://127.0.0.1:…)');
  u.pathname = `/pa_grep_e2e_${randomBytes(4).toString('hex')}`;
  return u.toString();
})();

// ── Keys: the API's action key and its SEPARATE release key (both pinned on the PC as test keys) ──
const actionKey = generateKeyPairSync('ed25519');
const releaseKey = generateKeyPairSync('ed25519');
const attackerKey = generateKeyPairSync('ed25519');
const KEY_ID = 'test-e2e-action';
const RELEASE_KEY_ID = 'test-e2e-release';
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');
const pkcs8 = (k: KeyObject) => k.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const signText = (text: string, k: KeyObject) => sign(null, Buffer.from(text, 'utf8'), k).toString('base64');

// ── The loopback proxy in front of the API: passthrough, plus what an attacker could do ──
const proxyState = {
  /** Signed envelopes added to the next poll answer (not from the API). */
  inject: [] as Array<{ action: string; signature: string }>,
  injectedAt: 0,
  /** Served instead of the API's signed manifest. */
  manifest: null as null | object,
  /** Heartbeats and polls answered 401 with an unsigned or a forged revocation. */
  forgeRevocation: false,
  forged: [] as Array<{ at: number; path: string; kind: 'unsigned' | 'forged' }>,
  /** 401s the API itself answered on Guardian routes (with its signed statement, or not). */
  apiRevocations: [] as Array<{ at: number; path: string; signed: boolean; error?: string }>,
  /** Raw diagnostics uploads seen. */
  diagnostics: [] as Array<{ contentType?: string; device?: string; signature?: string; bytes: number }>,
  /** Every envelope the API delivered, by actionId (to deliver one again). */
  delivered: new Map<string, { action: string; signature: string }>(),
  /** The Guardian's result POSTs, by actionId (the exact signed bodies, to send one again). */
  resultBodies: new Map<string, Buffer[]>(),
};
let API_PORT = 0;
const GUARDIAN_PATHS = new Set(['/guardian/heartbeat', '/guardian/actions/poll']);
const proxy = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const url = req.url ?? '/';
    const pathname = url.split('?')[0]!;
    const send = (status: number, value: unknown) => {
      const text = JSON.stringify(value);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (/^\/guardian\/actions\/[^/]+\/diagnostics$/.test(pathname) && req.method === 'POST')
      proxyState.diagnostics.push({
        contentType: req.headers['content-type'],
        device: req.headers['x-pocket-device'] as string | undefined,
        signature: req.headers['x-pocket-signature'] as string | undefined,
        bytes: body.length,
      });
    const resultOf = /^\/guardian\/actions\/([^/]+)\/result$/.exec(pathname);
    if (resultOf && req.method === 'POST')
      proxyState.resultBodies.set(resultOf[1]!, [...(proxyState.resultBodies.get(resultOf[1]!) ?? []), body]);
    if (proxyState.forgeRevocation && GUARDIAN_PATHS.has(pathname)) {
      // The answer a fake API or a man in the middle would give: "you are revoked".
      let nonce = '';
      let deviceId = '';
      try {
        const p = JSON.parse((JSON.parse(body.toString('utf8')) as { payload: string }).payload) as {
          nonce: string;
          deviceId: string;
        };
        [nonce, deviceId] = [p.nonce, p.deviceId];
      } catch {
        /* not a signed body */
      }
      const kind = proxyState.forged.length % 2 === 0 ? 'unsigned' : 'forged';
      proxyState.forged.push({ at: Date.now(), path: pathname, kind });
      const statement = JSON.stringify({ kind: 'revocation', deviceId, reason: 'guardian_revoked', nonce, ts: new Date().toISOString() });
      return send(401, {
        error: 'guardian_revoked',
        ...(kind === 'forged'
          ? { revocation: { statement, signature: signText(statement, attackerKey.privateKey), keyId: KEY_ID } }
          : {}),
      });
    }
    if (pathname === '/releases/manifest' && proxyState.manifest) return send(200, proxyState.manifest);
    if (pathname === '/guardian/actions/poll' && proxyState.inject.length) {
      proxyState.injectedAt = Date.now();
      return send(200, { actions: proxyState.inject.splice(0) });
    }
    const headers = { ...req.headers };
    const up = http.request(
      { host: '127.0.0.1', port: API_PORT, method: req.method, path: url, headers },
      (ur) => {
        if (!GUARDIAN_PATHS.has(pathname)) {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
          return;
        }
        const out: Buffer[] = [];
        ur.on('data', (c: Buffer) => out.push(c));
        ur.on('end', () => {
          let text = Buffer.concat(out).toString('utf8');
          if (ur.statusCode === 401) {
            const b = (() => {
              try {
                return JSON.parse(text) as { error?: string; revocation?: { signature?: string } };
              } catch {
                return {};
              }
            })();
            proxyState.apiRevocations.push({
              at: Date.now(),
              path: pathname,
              signed: typeof b.revocation?.signature === 'string',
              ...(b.error ? { error: b.error } : {}),
            });
          }
          if (pathname === '/guardian/actions/poll' && ur.statusCode === 200) {
            try {
              for (const e of (JSON.parse(text) as { actions: Array<{ action: string; signature: string }> }).actions)
                proxyState.delivered.set((JSON.parse(e.action) as { actionId: string }).actionId, e);
            } catch {
              /* not ours to judge */
            }
          }
          if (pathname === '/guardian/actions/poll' && ur.statusCode === 200 && proxyState.inject.length) {
            const b = JSON.parse(text) as { actions: unknown[] };
            proxyState.injectedAt = Date.now();
            text = JSON.stringify({ actions: [...proxyState.inject.splice(0), ...b.actions] });
          }
          const h = { ...ur.headers, 'content-length': String(Buffer.byteLength(text)) };
          delete h['transfer-encoding'];
          res.writeHead(ur.statusCode ?? 502, h);
          res.end(text);
        });
      },
    );
    up.on('error', () => {
      if (!res.headersSent) send(502, { error: 'bad_gateway' });
      else res.destroy();
    });
    // A Guardian that went away: the held poll upstream goes too (the API claims nothing for it).
    res.on('close', () => {
      if (!res.writableEnded) up.destroy();
    });
    up.end(body);
  });
});
proxy.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
  const up = net.connect(API_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  const end = () => {
    socket.destroy();
    up.destroy();
  };
  up.on('error', end);
  socket.on('error', end);
  up.on('close', end);
  socket.on('close', end);
});
await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
const PROXY_URL = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;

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
  await mkdir(path.join(PREFIX, 'etc'), { recursive: true });
  log(`root ${ROOT}`);
  log(describeTiming());
  log(`fake npm registry ${REGISTRY}`);
  // npm run by the Guardian (Task Scheduler, the real user's environment) reads <prefix>/etc/npmrc.
  writeFileSync(
    path.join(PREFIX, 'etc', 'npmrc'),
    `registry=${REGISTRY}/\ncache=${NPM_CACHE}\nupdate-notifier=false\nfund=false\naudit=false\n`,
  );

  // ── Packages ──
  const P = await makePackages();
  log(`packages: ${Object.values(P.v).join(', ')}`);

  // ── The API on its own database ──
  const push = await run(
    'pnpm',
    ['exec', 'prisma', 'db', 'push', '--skip-generate'],
    { ...process.env, DATABASE_URL: dbUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    300_000,
    API_DIR,
  ).catch((e: Error) => ({ code: 1, out: e.message }));
  if (push.code !== 0) {
    // pnpm through a shell on Windows (as the API's own global setup runs it).
    const viaShell = await new Promise<{ code: number; out: string }>((resolve) =>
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
    check(viaShell.code === 0, `prisma db push: ${viaShell.out.slice(-500)}`);
  }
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
  API_PORT = Number(new URL(app.baseUrl).port);
  log(`API ${app.baseUrl} (database ${new URL(dbUrl).pathname.slice(1)}), proxy ${PROXY_URL}`);
  const owner = await createUserWithSession(app.ctx);
  const { cookie } = owner;
  await app.ctx.prisma.user.update({ where: { id: owner.user.id }, data: { isAdmin: true } });
  const paired = await pairDevice(app, cookie);
  const appPost = (url: string, payload: unknown, c = cookie) =>
    app.app.inject({ method: 'POST', url, headers: browser(c), payload: payload as object });
  const appGet = (url: string) => app.app.inject({ method: 'GET', url, headers: browser(cookie) });
  const deviceOnline = async () =>
    (await app.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } })).status === 'Online';
  const guardianView = async () =>
    (await appGet(`/devices/${paired.deviceId}/guardian`)).json().guardian as { status: string; reachable: boolean };

  // ── The release manifest, through the API's admin routes (append only; one withdrawn) ──
  const publish = async (version: string, integrity: string) => {
    const r = await appPost('/admin/releases', { version, integrity, publishedAt: new Date().toISOString() });
    check(r.statusCode === 201, `publish ${version}: ${r.statusCode} ${r.body}`);
  };
  await publish(P.v.old, P.base.integrity);
  await publish(P.v.base, P.base.integrity);
  await publish(P.v.good, P.good.integrity);
  await publish(P.v.noVersion, P.noVersion.integrity);
  await publish(P.v.noStart, P.noStart.integrity);
  // The manifest lists the genuine tarball; the registry serves another one.
  await publish(P.v.tamper, P.tamperGenuine.integrity);
  await publish(P.v.withdrawn, P.withdrawn.integrity);
  await publish(P.v.cli, P.cli.integrity);
  await publish(P.v.truncated, P.truncated.integrity);
  await publish(P.v.interrupt, P.interrupt.integrity);
  await publish(P.v.good2, P.good2.integrity);
  const w = await appPost(`/admin/releases/${P.v.withdrawn}/withdraw`, {});
  check(w.statusCode === 200 && w.json().release.withdrawn === true, `withdraw: ${w.statusCode} ${w.body}`);

  type ActionView = { id: string; type: string; status: string; detail: string | null; hasDiagnostics: boolean };
  const listActions = async () =>
    ((await appGet(`/devices/${paired.deviceId}/guardian/actions`)).json() as { actions: ActionView[] }).actions;
  const waitResult = async (id: string, what: string, ms = 180_000) => {
    let view: ActionView | undefined;
    await waitFor(
      `${what} result`,
      async () => {
        view = (await listActions()).find((a) => a.id === id);
        return !!view && ['done', 'failed', 'refused', 'expired'].includes(view.status);
      },
      ms,
    );
    return view!;
  };

  // The API's limits on one PC: ten actions an hour, one restart-class a minute.
  let lastRestartClass = 0;
  const RESTART_CLASS = ['restart', 'stop', 'stop-all', 'rollback', 'reinstall', 'update'];
  async function budget() {
    if (T.guardianRepairs.restartGapSleep > 0) {
      const wait = lastRestartClass + T.guardianRepairs.restartGapSleep - Date.now();
      if (wait > 0) await sleep(wait);
      await app.ctx.prisma.guardianAction.updateMany({
        where: { deviceId: paired.deviceId, issuedAt: { lt: new Date(Date.now() - 61_000) } },
        data: { issuedAt: new Date(Date.now() - 61 * 60_000) },
      });
    } else {
      await app.ctx.prisma.guardianAction.updateMany({
        where: { deviceId: paired.deviceId },
        data: { issuedAt: new Date(Date.now() - 61 * 60_000) },
      });
    }
  }
  // A step-up (password) is good for any number of repairs in five minutes: reused for four.
  let token: { value: string; at: number } | null = null;
  async function stepUp(c = cookie, password = owner.password) {
    const r = await appPost('/auth/step-up', { method: 'password', password }, c);
    check(r.statusCode === 200, `step-up: ${r.statusCode} ${r.body}`);
    return (r.json() as { stepUpToken: string }).stepUpToken;
  }
  async function freshToken() {
    if (!token || Date.now() - token.at > 4 * 60_000) token = { value: await stepUp(), at: Date.now() };
    return token.value;
  }
  const requestRepair = async (type: string, params: Record<string, unknown> = {}, stepUpToken?: string, c = cookie) => {
    const r = await appPost(
      `/devices/${paired.deviceId}/guardian/repairs`,
      { type, params, idempotencyKey: randomUUID(), ...(stepUpToken !== undefined ? { stepUpToken } : {}) },
      c,
    );
    if (r.statusCode === 201 && RESTART_CLASS.includes(type)) lastRestartClass = Date.now();
    return r;
  };
  /** A repair through the app with a fresh sign-in: queued (201), and its result. */
  async function repair(type: string, params: Record<string, unknown> = {}, ms = 240_000) {
    await budget();
    const t0 = Date.now();
    const r = await requestRepair(type, params, await freshToken());
    check(r.statusCode === 201, `${type} ${JSON.stringify(params)}: ${r.statusCode} ${r.body}`);
    const id = (r.json() as { action: ActionView }).action.id;
    return { view: await waitResult(id, type, ms), id, latencyMs: Date.now() - t0 };
  }
  async function action(type: string, ms = 180_000) {
    await budget();
    const r = await appPost(`/devices/${paired.deviceId}/guardian/actions`, { type, idempotencyKey: randomUUID() });
    check(r.statusCode === 201, `${type}: ${r.statusCode} ${r.body}`);
    if (RESTART_CLASS.includes(type)) lastRestartClass = Date.now();
    const id = (r.json() as { action: ActionView }).action.id;
    return { view: await waitResult(id, type, ms), id };
  }
  const runningOnline = async (version: string, ms = 180_000) => {
    await waitFor(`agent ${version} running`, () => agentRuns(version), ms);
    await waitFor('PC online', deviceOnline, ms);
  };

  // ── The PC: the base package installed, paired through the proxy, supervised, Guardian on ──
  const i = await run(process.execPath, [
    NPM_CLI,
    'install',
    '-g',
    P.base.tgz,
    '--prefix',
    PREFIX,
    `--registry=${REGISTRY}`,
    '--no-fund',
    '--no-audit',
    '--loglevel=error',
  ]);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: PROXY_URL,
      deviceId: paired.deviceId,
      deviceName: 'grep-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(paired.deviceSecret);
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({ projects: [], folderAccess: 'allowed', remoteApproval: false }),
  );
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const supFile = path.join(HOME, 'supervisor.json');
  const supCfg = JSON.parse(await readFile(supFile, 'utf8')) as Record<string, unknown>;
  await writeFile(supFile, JSON.stringify({ ...supCfg, env: AGENT_ENV }, null, 2));
  const started = await cli(['start', '--background']);
  log(`start: ${started.out.trim().slice(-200)}`);
  await waitFor('PC online', deviceOnline, 90_000);
  await mkdir(path.join(HOME, 'guardian'), { recursive: true });
  writeFileSync(path.join(HOME, 'guardian', 'test-timing.json'), JSON.stringify(T.guardianRepairs.timing));
  // The API's test keys, pinned for this run only (production keys are compiled in): the action
  // key in one file, the release key in the other. Neither is accepted in the other's place.
  writeFileSync(
    path.join(HOME, 'guardian', 'test-action-keys.json'),
    JSON.stringify({ [KEY_ID]: spki(actionKey.publicKey) }),
  );
  writeFileSync(
    path.join(HOME, 'guardian', 'test-release-keys.json'),
    JSON.stringify({ [RELEASE_KEY_ID]: spki(releaseKey.publicKey) }),
  );
  const on = await cli(guardianOn());
  check(on.code === 0, `guardian on failed: ${on.out}`);
  check((await cli(['guardian', 'actions', 'on'])).code === 0, 'guardian actions on failed');
  // guardian.json: downloads from the fake registry. Read once when the Guardian starts, so the
  // Guardian is restarted after (its own task, its own process).
  const gcfg = JSON.parse(readFileSync(guardianConfigFile(HOME), 'utf8')) as Record<string, unknown>;
  check(
    Array.isArray(gcfg['endpoints']) && gcfg['endpoints'][0] === PROXY_URL,
    `guardian.json endpoints ${JSON.stringify(gcfg['endpoints'])}`,
  );
  writeFileSync(guardianConfigFile(HOME), JSON.stringify({ ...gcfg, npmRegistry: REGISTRY }, null, 2));
  const g0 = await pidOf('guardian');
  if (g0) await kill(g0);
  await waitFor('Guardian stopped', async () => (await pidOf('guardian')) === null, 30_000);
  check(await new ScheduledTask(GTASK).runNow(), 'could not start the Guardian task');
  await waitFor('Guardian running again', async () => (await pidOf('guardian')) !== null, 60_000);
  const gPid = await pidOf('guardian');
  await waitFor('Guardian reachable', async () => (await guardianView()).reachable, 120_000);
  const lkgMs = await waitFor(
    `last known good ${P.v.base}`,
    () => readJson<{ lkg?: { version: string } }>(guardianMemoryFile(HOME))?.lkg?.version === P.v.base,
    T.guardianRepairs.lkgRecorded,
  );
  log(`setup done: Guardian PID ${gPid} with npmRegistry ${REGISTRY}; ${P.v.base} known good after ${Math.round(lkgMs / 1000)} s`);

  // ───────────── Step-up ─────────────
  await scenario(
    "fresh sign-in enforcement: no token, an unearned, an expired, another session's or another user's token: refused, nothing queued",
    async () => {
      const before = (await listActions()).length;
      const missing = await requestRepair('rollback', {}, undefined);
      check(missing.statusCode === 400 || missing.statusCode === 401, `no token: ${missing.statusCode} ${missing.body}`);
      const refusedWith = (r: { statusCode: number; json: () => { error?: string } }, what: string) =>
        check(
          r.statusCode === 401 && r.json().error === 'fresh_sign_in_required',
          `${what}: ${r.statusCode} ${JSON.stringify(r.json())}`,
        );
      refusedWith(await requestRepair('rollback', {}, randomBytes(32).toString('base64url')), 'an unearned token');
      // Expired: fast cuts the token's Redis life (Redis keeps the clock); real waits it out.
      const expiring = await stepUp();
      if (T.guardianRepairs.stepUpExpiry > 0) await sleep(T.guardianRepairs.stepUpExpiry);
      else {
        const keys = await app.ctx.redis.keys(`${app.ctx.env.REDIS_KEY_PREFIX}step-up:${owner.user.id}:*`);
        check(keys.length >= 1, 'no step-up key in Redis');
        for (const k of keys) await app.ctx.redis.pexpire(k, 1);
        await sleep(50);
      }
      refusedWith(await requestRepair('rollback', {}, expiring), 'an expired token');
      // Another login session of the same user.
      const other = randomBytes(32).toString('base64url');
      await app.ctx.prisma.authSession.create({
        data: {
          userId: owner.user.id,
          tokenHash: createHash('sha256').update(other).digest('hex'),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      const otherCookie = `pocket_agent_session=${other}`;
      const otherToken = await stepUp(otherCookie);
      refusedWith(await requestRepair('rollback', {}, otherToken), "another session's token");
      // Another user.
      const stranger = await createUserWithSession(app.ctx, 'stranger password 1');
      const strangerToken = await stepUp(stranger.cookie, stranger.password);
      refusedWith(await requestRepair('rollback', {}, strangerToken), "another user's token");
      // A wrong password earns nothing.
      const wrong = await appPost('/auth/step-up', { method: 'password', password: 'not it' });
      check(wrong.statusCode === 401, `wrong password: ${wrong.statusCode}`);
      const after = (await listActions()).length;
      check(after === before, `queued anyway: ${before} → ${after}`);
      return `missing token ${missing.statusCode} (${missing.json().error}); unearned, expired${T.guardianRepairs.stepUpExpiry ? ' (TTL waited out)' : ''}, other session, other user: 401 fresh_sign_in_required; wrong password 401; nothing queued`;
    },
  );

  // ───────────── Rollback ─────────────
  let sharedToken = '';
  let sharedAt = 0;
  await scenario('rollback with no verified last known good backup: refused, nothing changed', async () => {
    const fp = fingerprint();
    sharedToken = await stepUp();
    sharedAt = Date.now();
    token = { value: sharedToken, at: sharedAt };
    await budget();
    const r = await requestRepair('rollback', {}, sharedToken);
    check(r.statusCode === 201, `rollback: ${r.statusCode} ${r.body}`);
    const view = await waitResult((r.json() as { action: ActionView }).action.id, 'rollback');
    check(view.status === 'refused' && /no verified last known good/.test(view.detail ?? ''), JSON.stringify(view));
    check(fingerprint() === fp, 'the install changed');
    check(await agentRuns(P.v.base), 'the agent is not running the base version');
    return `refused: "${view.detail}"`;
  });

  await scenario(
    'update to a good version (same step-up as the rollback, inside 5 min): verified, installed, running',
    async () => {
      check(sharedToken, 'no shared step-up');
      const since = Date.now();
      const logAt = guardianLogSize();
      await budget();
      const t0 = Date.now();
      check(t0 - sharedAt < 5 * 60_000, `the shared step-up is ${Math.round((t0 - sharedAt) / 1000)} s old`);
      const r = await requestRepair('update', { version: P.v.good }, sharedToken);
      check(r.statusCode === 201, `update with the shared step-up: ${r.statusCode} ${r.body}`);
      const view = await waitResult((r.json() as { action: ActionView }).action.id, 'update', 240_000);
      const latencyMs = Date.now() - t0;
      check(view.status === 'done', JSON.stringify(view));
      await runningOnline(P.v.good);
      check(installedVersion() === P.v.good, `installed ${installedVersion()}`);
      const g = guardianLogSince(logAt);
      check(g.includes(`downloading from ${REGISTRY}`), 'the Guardian did not download from the fake registry');
      check(!/registry\.npmjs\.org/.test(readFileSync(guardianLogFile(HOME), 'utf8')), 'the Guardian named the real npm registry');
      check(registryHits(P.v.good, since).some((h) => h.url.endsWith('.tgz') && h.status === 200), 'no tarball download seen');
      check(existsSync(`${PKG_DIR}.previous`), 'no backup of the previous version');
      return `done in ${(latencyMs / 1000).toFixed(1)} s ("${view.detail}"); the same step-up served the rollback and this update; ${P.v.good} running, online`;
    },
  );

  await scenario('rollback to the verified last known good: done, and the agent runs it', async () => {
    const { view, latencyMs } = await repair('rollback');
    check(view.status === 'done', JSON.stringify(view));
    await runningOnline(P.v.base);
    check(installedVersion() === P.v.base, `installed ${installedVersion()}`);
    const mem = readJson<{ bad?: string[]; lkg?: { version: string } }>(guardianMemoryFile(HOME));
    check(mem?.lkg?.version === P.v.base, `lkg ${JSON.stringify(mem?.lkg)}`);
    check(mem?.bad?.includes(P.v.good), `the version rolled back from is not marked bad: ${JSON.stringify(mem?.bad)}`);
    return `done in ${(latencyMs / 1000).toFixed(1)} s ("${view.detail}"); ${P.v.base} running and online, ${P.v.good} marked bad`;
  });

  // ───────────── Reinstall / update ─────────────
  await scenario('a tarball whose sha512 is not the manifest\'s: refused before install, install unchanged', async () => {
    const fp = fingerprint();
    const pid = await pidOf('agent');
    const since = Date.now();
    const { view } = await repair('update', { version: P.v.tamper });
    check(view.status === 'refused' && /integrity mismatch/.test(view.detail ?? ''), JSON.stringify(view));
    check(registryHits(P.v.tamper, since).some((h) => h.url.endsWith('.tgz')), 'the tarball was never downloaded');
    check(fingerprint() === fp, 'the install changed');
    check((await pidOf('agent')) === pid, 'the agent was stopped or restarted');
    check(installedVersion() === P.v.base, `installed ${installedVersion()}`);
    return `refused ("${view.detail}"); fingerprint and agent PID ${pid} unchanged`;
  });

  await scenario('corrupted package 1/2 (hash matches the manifest, cli.js exits 1): fails --version, previous version put back, agent runs', async () => {
    const fp = fingerprint();
    const { view } = await repair('update', { version: P.v.noVersion }, 360_000);
    check(view.status === 'failed' && /put back/.test(view.detail ?? ''), JSON.stringify(view));
    await runningOnline(P.v.base);
    check(installedVersion() === P.v.base && fingerprint() === fp, `installed ${installedVersion()}, fingerprint changed: ${fingerprint() !== fp}`);
    return `failed ("${view.detail}"); ${P.v.base} back (same fingerprint), running, online`;
  });

  await scenario('a version that answers --version but never starts: put back automatically', async () => {
    const fp = fingerprint();
    const { view, latencyMs } = await repair('update', { version: P.v.noStart }, 480_000);
    check(view.status === 'failed' && /put back/.test(view.detail ?? ''), JSON.stringify(view));
    await runningOnline(P.v.base);
    check(installedVersion() === P.v.base && fingerprint() === fp, `installed ${installedVersion()}, fingerprint changed: ${fingerprint() !== fp}`);
    return `failed after ${Math.round(latencyMs / 1000)} s ("${view.detail}"); ${P.v.base} back (same fingerprint), running, online`;
  });

  await scenario('a withdrawn version: refused at the API (409), nothing queued', async () => {
    await budget();
    const before = (await listActions()).length;
    const r = await requestRepair('update', { version: P.v.withdrawn }, await freshToken());
    check(r.statusCode === 409 && r.json().error === 'withdrawn_version', `${r.statusCode} ${r.body}`);
    const re = await requestRepair('reinstall', { version: P.v.withdrawn }, await freshToken());
    check(re.statusCode === 409 && re.json().error === 'withdrawn_version', `reinstall: ${re.statusCode} ${re.body}`);
    const unknown = await requestRepair('update', { version: '99.0.0' }, await freshToken());
    check(unknown.statusCode === 409 && unknown.json().error === 'unknown_version', `unknown: ${unknown.statusCode} ${unknown.body}`);
    check((await listActions()).length === before, 'something was queued');
    return 'update and reinstall to it: 409 withdrawn_version; a version not in the manifest: 409 unknown_version';
  });

  await scenario(
    'update lock: a repair during `pocket-agent update` waits (or is refused), runs once',
    async () => {
      await budget();
      const since = Date.now();
      const updating = cli(['update', '--package', P.cli.tgz], 600_000);
      await waitFor('update lock held', async () => (await lockOf('update')).state !== 'free', 120_000);
      const r = await requestRepair('update', { version: P.v.cli }, await freshToken());
      check(r.statusCode === 201, `update repair: ${r.statusCode} ${r.body}`);
      const id = (r.json() as { action: ActionView }).action.id;
      let freedAt = 0;
      await waitFor('update lock released', async () => {
        if ((await lockOf('update')).state === 'free') freedAt = Date.now();
        return freedAt > 0;
      }, 600_000);
      const u = await updating;
      check(u.code === 0, `pocket-agent update: ${u.out.slice(-400)}`);
      const view = await waitResult(id, 'update during update', 300_000);
      const j = journalOf(id);
      const started = j.filter((e) => e.kind === 'started');
      const outcomes = j.filter((e) => e.kind === 'outcome');
      check(started.length <= 1 && outcomes.length === 1, `journal: ${JSON.stringify(j)}`);
      if (started.length) check(started[0]!.at >= freedAt - 3_000, `started while the update held the lock (${started[0]!.at} < ${freedAt})`);
      check(
        (view.status === 'refused' && /not newer/.test(view.detail ?? '')) ||
          (view.status === 'failed' && /update was running/.test(view.detail ?? '')),
        JSON.stringify(view),
      );
      check(registryHits(P.v.cli, since).length === 0, 'the Guardian downloaded the version too');
      await runningOnline(P.v.cli);
      return `pocket-agent update installed ${P.v.cli}; the repair waited for the lock, then ${view.status} ("${view.detail}"); journal: ${started.length} started, ${outcomes.length} outcome`;
    },
  );

  await scenario('downgrade refusal: an older version refused on the PC (only rollback goes back)', async () => {
    const fp = fingerprint();
    const a = await repair('reinstall', { version: P.v.old });
    check(a.view.status === 'refused' && /older than the installed/.test(a.view.detail ?? ''), JSON.stringify(a.view));
    const b = await repair('update', { version: P.v.base });
    check(b.view.status === 'refused' && /older than the installed/.test(b.view.detail ?? ''), JSON.stringify(b.view));
    check(fingerprint() === fp && installedVersion() === P.v.cli, 'the install changed');
    return `reinstall ${P.v.old} and update ${P.v.base}: refused ("${b.view.detail}")`;
  });

  // ───────────── State files and the API URL ─────────────
  await scenario(
    'reset-state-file: a corrupt desired-state.json moved aside, the agent recovers; credentials never',
    async () => {
      const secrets = ['credentials.dpapi', 'config.json', path.join('guardian', 'state', 'key.dpapi'), 'policy.json'];
      const hashes = () => secrets.map((f) => `${f}=${sha(path.join(HOME, f))}`).join(' ');
      const before = hashes();
      check(!before.includes('=null'), `a credentials file is missing: ${before}`);
      // Never a credentials file, whatever the name (the API's allow-list).
      const queued = (await listActions()).length;
      for (const file of [
        'credentials.dpapi',
        'credentials',
        'config.json',
        'guardian/state/key.dpapi',
        '../credentials.dpapi',
        path.join(HOME, 'credentials.dpapi'),
      ]) {
        const r = await requestRepair('reset-state-file', { file }, await freshToken());
        check(r.statusCode === 400, `"${file}": ${r.statusCode} ${r.body}`);
      }
      check((await listActions()).length === queued, 'a credentials reset was queued');
      // The Guardian's own memory is on the contract's list but this Guardian keeps it.
      const mem = sha(guardianMemoryFile(HOME));
      const m = await repair('reset-state-file', { file: 'guardian/state/memory.json' });
      check(m.view.status === 'refused', `memory.json: ${JSON.stringify(m.view)}`);
      check(existsSync(guardianMemoryFile(HOME)) && mem !== null, 'memory.json moved');
      // A corrupt desired-state.json.
      const pid = await pidOf('agent');
      const garbage = '{"state": "runn';
      writeFileSync(path.join(HOME, 'desired-state.json'), garbage);
      const { view } = await repair('reset-state-file', { file: 'desired-state.json' });
      check(view.status === 'done' && /moved aside/.test(view.detail ?? ''), JSON.stringify(view));
      const aside = readdirSync(HOME).filter((f) => f.startsWith('desired-state.json.broken-'));
      check(aside.length === 1 && readFileSync(path.join(HOME, aside[0]!), 'utf8') === garbage, `aside: ${aside.join(', ')}`);
      const now = readJson<{ state?: string }>(path.join(HOME, 'desired-state.json'));
      check(!existsSync(path.join(HOME, 'desired-state.json')) || now?.state === 'running', `desired-state now ${JSON.stringify(now)}`);
      await waitFor('a new agent', async () => {
        const p = await pidOf('agent');
        return p !== null && p !== pid;
      }, 120_000);
      await runningOnline(P.v.cli);
      check(hashes() === before, `a credentials file changed:\n${before}\n${hashes()}`);
      return `6 credential-ish names: 400 at the API, nothing queued; memory.json refused on the PC; desired-state.json → ${aside[0]}, agent PID ${pid} → ${await pidOf('agent')}, online; credentials hashes unchanged`;
    },
  );

  await scenario('fix-api-url: a wrong apiUrl reset to the Guardian\'s endpoint, the agent reconnects', async () => {
    const file = path.join(HOME, 'config.json');
    const c = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...c, apiUrl: 'http://127.0.0.1:9' }, null, 2));
    await kill((await pidOf('agent'))!);
    await waitFor('PC offline', async () => !(await deviceOnline()), 120_000);
    const { view, latencyMs } = await repair('fix-api-url');
    check(view.status === 'done', JSON.stringify(view));
    const after = readJson<{ apiUrl?: string; deviceId?: string }>(file);
    check(after?.apiUrl === PROXY_URL && after.deviceId === paired.deviceId, `config.json ${JSON.stringify(after)}`);
    const ms = await waitFor('PC online', deviceOnline, 180_000);
    return `done in ${(latencyMs / 1000).toFixed(1)} s ("${view.detail}"); online ${Math.round(ms / 1000)} s later`;
  });

  // ───────────── Key separation ─────────────
  await scenario('signing-key separation 1/2: an action signed with the release key refused, never run, never journalled', async () => {
    const pid = await pidOf('agent');
    const logAt = guardianLogSize();
    const envelope = (keyId: string) => {
      const now = Date.now();
      const text = JSON.stringify({
        v: 1,
        actionId: randomUUID(),
        deviceId: paired.deviceId,
        type: 'stop',
        params: {},
        requestedBy: owner.user.id,
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 90_000).toISOString(),
        keyId,
      });
      return { id: (JSON.parse(text) as { actionId: string }).actionId, signed: { action: text, signature: signText(text, releaseKey.privateKey) } };
    };
    // As the release key itself, and passing for the action key.
    const a = envelope(RELEASE_KEY_ID);
    const b = envelope(KEY_ID);
    proxyState.injectedAt = 0;
    proxyState.inject.push(a.signed, b.signed);
    await waitFor('the forged actions delivered', () => proxyState.injectedAt > 0, 120_000);
    await waitFor(
      'the Guardian refusing them',
      () => (guardianLogSince(logAt).match(/not signed by a trusted key/g) ?? []).length >= 2,
      30_000,
    );
    await sleep(T.guardianRepairs.forgedStays);
    const g = guardianLogSince(logAt);
    check(g.includes(`unknown key "${RELEASE_KEY_ID}"`) && g.includes('bad signature'), `guardian.log: ${g.slice(-600)}`);
    check(journalOf(a.id).length === 0 && journalOf(b.id).length === 0, 'journalled');
    check((await pidOf('agent')) === pid, 'the agent stopped');
    check(!/^stopped/.test(readJson<{ state: string }>(path.join(HOME, 'desired-state.json'))?.state ?? ''), 'a stop was recorded');
    const events = readFileSync(guardianEventsFile(HOME), 'utf8');
    check((events.match(/"action-forged"/g) ?? []).length >= 2, 'no action-forged events');
    return `both refused ("unknown key", "bad signature"); agent PID ${pid} still running ${Math.round(T.guardianRepairs.forgedStays / 1000)} s later; not journalled`;
  });

  await scenario('signing-key separation 2/2: a release manifest signed with the action key refused, nothing downloaded or changed', async () => {
    const real = (await app.app.inject({ method: 'GET', url: '/releases/manifest' })).json() as {
      manifest: string;
      keyId: string;
    };
    check(real.keyId === RELEASE_KEY_ID && real.manifest.startsWith('{"kind":"release-manifest",'), 'unexpected manifest');
    const fp = fingerprint();
    const since = Date.now();
    const sig = signText(real.manifest, actionKey.privateKey);
    const details: string[] = [];
    for (const keyId of [RELEASE_KEY_ID, KEY_ID]) {
      proxyState.manifest = { manifest: real.manifest, signature: sig, keyId };
      const { view } = await repair('reinstall', { version: P.v.cli });
      check(view.status === 'refused' && /release manifest/.test(view.detail ?? ''), JSON.stringify(view));
      details.push(view.detail ?? '');
    }
    proxyState.manifest = null;
    check(/bad signature/.test(details[0]!) && /unknown key/.test(details[1]!), details.join(' | '));
    check(registryHits(P.v.cli, since).length === 0, 'something was downloaded');
    check(fingerprint() === fp, 'the install changed');
    return details.map((d) => `"${d}"`).join('; ');
  });

  // ───────────── Diagnostics ─────────────
  await scenario('diagnostics: the raw signed upload end to end, no user name in the bundle', async () => {
    const seen = proxyState.diagnostics.length;
    const { view } = await action('diagnostics');
    check(view.status === 'done' && view.hasDiagnostics, JSON.stringify(view));
    const up = proxyState.diagnostics.slice(seen);
    check(
      up.length >= 1 &&
        up.every(
          (u) =>
            u.contentType === 'application/octet-stream' &&
            u.device === paired.deviceId &&
            /^[A-Za-z0-9+/=]{40,200}$/.test(u.signature ?? ''),
        ),
      `uploads: ${JSON.stringify(up)}`,
    );
    const bundle = (await appGet(`/devices/${paired.deviceId}/guardian/actions/${view.id}/diagnostics`)).body;
    check(bundle.length > 1000 && bundle.length <= 1_048_576, `size ${bundle.length}`);
    check(!bundle.includes(paired.deviceSecret), 'the device secret survived');
    const bs = String.fromCharCode(92);
    const me = os.userInfo().username.toLowerCase();
    const plain = bundle.split(bs + bs).join(bs).toLowerCase();
    check(!plain.includes(`users${bs}${me}${bs}`) && !plain.includes(`users/${me}/`), 'a profile path with the user name survived');
    check(!new RegExp('"userid"' + bs + 's*:' + bs + 's*"[^"]*' + me + '"').test(plain), 'the account name survived');
    check(!plain.includes(`${os.hostname().toLowerCase()}${bs}${me}`), 'DOMAIN\\user survived');
    return `${up[0]!.bytes} bytes as application/octet-stream with x-pocket-device and x-pocket-signature; ${Math.round(bundle.length / 1024)} KB stored, no user name, no secret`;
  });

  // ───────────── Exactly once, corrupted, interrupted, failed rollback ─────────────
  await scenario(
    'exactly-once: the same repair delivered twice (re-poll) and its result posted twice: runs once',
    async () => {
      const asideCount = () => readdirSync(HOME).filter((f) => f.startsWith('desired-state.json.broken-')).length;
      const resets = () => (readFileSync(guardianEventsFile(HOME), 'utf8').match(/"state-file-reset"/g) ?? []).length;
      check(existsSync(path.join(HOME, 'desired-state.json')), 'no desired-state.json to reset');
      const [n0, r0] = [asideCount(), resets()];
      const { view, id } = await repair('reset-state-file', { file: 'desired-state.json' });
      check(view.status === 'done', JSON.stringify(view));
      await runningOnline(installedVersion()!);
      const [n1, r1] = [asideCount(), resets()];
      check(n1 === n0 + 1 && r1 === r0 + 1, `the first run: ${n0} → ${n1} aside, ${r0} → ${r1} events`);
      const envelope = proxyState.delivered.get(id);
      check(envelope, 'the envelope was not seen on its way to the Guardian');
      const pid = await pidOf('agent');
      const logAt = guardianLogSize();
      // Delivered again (twice in one poll answer), still inside its two-minute life.
      proxyState.injectedAt = 0;
      proxyState.inject.push(envelope, envelope);
      await waitFor('the repeat delivered', () => proxyState.injectedAt > 0, 60_000);
      await waitFor(
        'the Guardian recognising the repeat',
        () =>
          (guardianLogSince(logAt).match(new RegExp(`action ${id} \\(reset-state-file\\) seen before: not run again`, 'g')) ?? [])
            .length >= 2,
        30_000,
      );
      // The Guardian's signed result, posted to the API again byte for byte.
      const bodies = proxyState.resultBodies.get(id) ?? [];
      check(bodies.length >= 1, 'no result POST seen');
      const again = await fetch(`${app.baseUrl}/guardian/actions/${id}/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodies[0]!,
      });
      check(again.status >= 400 && again.status < 500, `the repeated result POST: ${again.status}`);
      await sleep(T.guardianRepairs.forgedStays);
      const after = (await listActions()).find((a) => a.id === id);
      check(after?.status === 'done' && after.detail === view.detail, `the view changed: ${JSON.stringify(after)}`);
      const j = journalOf(id);
      const started = j.filter((e) => e.kind === 'started').length;
      check(started === 1, `journal: ${JSON.stringify(j)}`);
      check(asideCount() === n1 && resets() === r1, `ran again: ${asideCount()} aside, ${resets()} reset events`);
      check((await pidOf('agent')) === pid, 'the agent was restarted again');
      return `delivered 3 times, run once (journal: 1 started, ${j.filter((e) => e.kind === 'outcome').length} outcome lines incl. resends, 1 file moved aside, 1 reset event); the repeated result POST answered ${again.status}, the result unchanged`;
    },
  );

  await scenario(
    'corrupted package 2/2 (hash matches the manifest, cli.js truncated): fails --version, previous version put back, agent runs',
    async () => {
      const from = installedVersion()!;
      const fp = fingerprint();
      const { view } = await repair('update', { version: P.v.truncated }, 360_000);
      check(view.status === 'failed' && /put back/.test(view.detail ?? ''), JSON.stringify(view));
      await runningOnline(from);
      check(
        installedVersion() === from && fingerprint() === fp,
        `installed ${installedVersion()}, fingerprint changed: ${fingerprint() !== fp}`,
      );
      return `installed (its hash is the manifest's), then failed ("${view.detail}"); ${from} back (same fingerprint), running, online`;
    },
  );

  await scenario(
    'interrupted repair: the Guardian killed mid-update (after the install began): not run again, the install ends runnable',
    async () => {
      const from = installedVersion()!;
      await waitFor(
        `last known good ${from}`,
        () => readJson<{ lkg?: { version: string } }>(guardianMemoryFile(HOME))?.lkg?.version === from,
        T.guardianRepairs.lkgRecorded,
      );
      await budget();
      const since = Date.now();
      const logAt = guardianLogSize();
      const r = await requestRepair('update', { version: P.v.interrupt }, await freshToken());
      check(r.statusCode === 201, `update: ${r.statusCode} ${r.body}`);
      const id = (r.json() as { action: ActionView }).action.id;
      const t0 = Date.now();
      while (!/update: installing /.test(guardianLogSince(logAt))) {
        if (Date.now() - t0 > 240_000) throw new Error('npm never began installing the update');
        await sleep(50);
      }
      const began = Date.now();
      const gp = await pidOf('guardian');
      check(gp, 'no Guardian to kill');
      const cliAtKill = existsSync(CLI);
      await run('taskkill.exe', ['/PID', String(gp), '/T', '/F'], process.env);
      const killedAfter = Date.now() - began;
      await waitFor('Guardian gone', async () => (await pidOf('guardian')) === null, 30_000);
      const j0 = journalOf(id);
      check(
        j0.filter((e) => e.kind === 'started').length === 1 && !j0.some((e) => e.kind === 'outcome'),
        `journal at the kill: ${JSON.stringify(j0)}`,
      );
      // Its task starts it again (as the task's repetition would).
      await sleep(2_000);
      check(await new ScheduledTask(GTASK).runNow(), 'could not start the Guardian task');
      await waitFor('Guardian running again', async () => (await pidOf('guardian')) !== null, 60_000);
      const view = await waitResult(id, 'interrupted update', 180_000);
      check(
        view.status === 'failed' && /stopped during this action; not run again/.test(view.detail ?? ''),
        JSON.stringify(view),
      );
      let now = '';
      await waitFor(
        'an agent running the old or the new version',
        async () => {
          const l = await lockOf('agent');
          if (l.state === 'held' && (l.info.version === from || l.info.version === P.v.interrupt))
            now = l.info.version!;
          return now !== '';
        },
        300_000,
      );
      await waitFor('PC online', deviceOnline, 180_000);
      check(existsSync(CLI) && installedVersion() === now, `installed ${installedVersion()}, running ${now}`);
      await sleep(T.guardianRepairs.forgedStays); // nothing replays it later either
      const j = journalOf(id);
      check(
        j.filter((e) => e.kind === 'started').length === 1 && j.filter((e) => e.kind === 'outcome').length === 1,
        `journal: ${JSON.stringify(j)}`,
      );
      const downloads = registryHits(P.v.interrupt, since).filter((h) => h.url.endsWith('.tgz')).length;
      check(downloads === 1, `downloaded ${downloads} times`);
      const events = readFileSync(guardianEventsFile(HOME), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { at: string; kind: string })
        .filter((e) => Date.parse(e.at) >= since)
        .map((e) => e.kind);
      return `killed ${killedAfter} ms after npm began (cli.js ${cliAtKill ? 'present' : 'gone'} at the kill); reported failed ("${view.detail}"), journal 1 started / 1 outcome, downloaded once; ${now === from ? `${from} put back` : `${now} kept (it runs)`}, online; Guardian events: ${[...new Set(events)].join(', ')}`;
    },
  );

  await scenario(
    'failed rollback: the last known good backup damaged (fingerprint mismatch, then files deleted): refused, current install untouched and running',
    async () => {
      const lkgV = installedVersion()!;
      type Mem = { lkg?: { version: string; fingerprint: string } };
      const mem = () => readJson<Mem>(guardianMemoryFile(HOME));
      await waitFor(`last known good ${lkgV}`, () => mem()?.lkg?.version === lkgV, T.guardianRepairs.lkgRecorded);
      const u = await repair('update', { version: P.v.good2 });
      check(u.view.status === 'done', JSON.stringify(u.view));
      await runningOnline(P.v.good2);
      const prev = `${PKG_DIR}.previous`;
      const lkgFp = mem()!.lkg!.fingerprint;
      // Preconditions (else the refusal proves nothing): the backup is exactly the verified last
      // known good, no other backup is, and the new version has not become the last known good.
      check(packageFingerprint(prev) === lkgFp, 'the backup is not the verified last known good to begin with');
      const others = readdirSync(path.dirname(PKG_DIR)).filter(
        (n) =>
          /^pocket-agent\.previous-\d+$/.test(n) && packageFingerprint(path.join(path.dirname(PKG_DIR), n)) === lkgFp,
      );
      check(others.length === 0, `another backup is the last known good: ${others.join(', ')}`);
      const stillLkg = () =>
        check(mem()?.lkg?.version === lkgV, `the last known good moved on: ${JSON.stringify(mem()?.lkg)}`);
      const fp = fingerprint();
      const pid = await pidOf('agent');
      const untouched = async (what: string) => {
        check(fingerprint() === fp && installedVersion() === P.v.good2, `${what}: the current install changed`);
        check((await pidOf('agent')) === pid, `${what}: the agent was stopped or restarted`);
      };
      const cliPrev = path.join(prev, 'dist', 'cli.js');
      const original = readFileSync(cliPrev);
      writeFileSync(cliPrev, Buffer.concat([original, Buffer.from('\n// damaged\n')]));
      stillLkg();
      const a = await repair('rollback');
      check(
        a.view.status === 'refused' && /no verified last known good/.test(a.view.detail ?? ''),
        `mismatch: ${JSON.stringify(a.view)}`,
      );
      await untouched('fingerprint mismatch');
      // The backup put back byte for byte (it verifies again), then its code deleted.
      writeFileSync(cliPrev, original);
      check(packageFingerprint(prev) === lkgFp, 'the backup did not verify again');
      rmSync(path.join(prev, 'dist'), { recursive: true, force: true });
      stillLkg();
      const b = await repair('rollback');
      check(
        b.view.status === 'refused' && /no verified last known good/.test(b.view.detail ?? ''),
        `deleted: ${JSON.stringify(b.view)}`,
      );
      await untouched('files deleted');
      return `backup with a changed cli.js: refused ("${a.view.detail}"); backup with dist/ deleted: refused; ${P.v.good2} untouched (same fingerprint, agent PID ${pid})`;
    },
  );

  // ───────────── Revocation (M1) ─────────────
  await scenario('unsigned and forged 401 revocations: ignored, nothing turned off', async () => {
    const pid = await pidOf('guardian');
    proxyState.forged = [];
    proxyState.forgeRevocation = true;
    await sleep(T.guardianRepairs.forgedRevocationFor);
    proxyState.forgeRevocation = false;
    const f = proxyState.forged;
    const spread = f.length ? f.at(-1)!.at - f[0]!.at : 0;
    check(f.length >= 3 && spread >= 60_000, `only ${f.length} forged answers over ${Math.round(spread / 1000)} s`);
    check(f.some((x) => x.kind === 'unsigned') && f.some((x) => x.kind === 'forged'), 'not both kinds');
    check((await pidOf('guardian')) === pid, 'the Guardian exited');
    check((await new ScheduledTask(GTASK).status()).installed, 'the Guardian task was removed');
    check(readJson<{ guardian?: string }>(path.join(HOME, 'intent.json'))?.guardian === 'on', 'intent changed');
    check(existsSync(path.join(HOME, 'credentials.dpapi')), 'credentials removed');
    check(!readJson<{ revokedAt?: string }>(path.join(HOME, 'config.json'))?.revokedAt, 'config.json marked revoked');
    await waitFor('Guardian reachable again', async () => (await guardianView()).reachable, 180_000);
    return `${f.length} forged answers (${f.filter((x) => x.kind === 'unsigned').length} unsigned, ${f.filter((x) => x.kind === 'forged').length} signed by another key) over ${Math.round(spread / 1000)} s: Guardian PID ${pid} kept running, task, intent and credentials kept`;
  });

  await scenario('a signed revocation (Guardian turned off in the app): honoured', async () => {
    proxyState.apiRevocations = [];
    const r = await appPost(`/devices/${paired.deviceId}/guardian/revoke`, {});
    check(r.statusCode === 204, `revoke: ${r.statusCode}`);
    const ms = await waitFor(
      'Guardian off',
      async () => !(await pidOf('guardian')) && !(await new ScheduledTask(GTASK).status()).installed,
      300_000,
    );
    const seen = proxyState.apiRevocations.filter((x) => x.error === 'guardian_revoked');
    check(seen.length >= 2 && seen.every((x) => x.signed), `the API's 401s: ${JSON.stringify(proxyState.apiRevocations)}`);
    check(readJson<{ guardian?: string }>(path.join(HOME, 'intent.json'))?.guardian === 'off', 'intent not off');
    check(existsSync(path.join(HOME, 'credentials.dpapi')), 'credentials removed (only the Guardian was revoked)');
    check(await agentRuns(installedVersion() ?? ''), 'the agent stopped');
    return `Guardian off ${Math.round(ms / 1000)} s after the app turned it off, on ${seen.length} signed statements; the agent kept running`;
  });
} catch (e) {
  results.push(`FAIL  setup\n      ${(e as Error).stack ?? (e as Error).message}`);
  log(`setup failed: ${(e as Error).stack ?? (e as Error).message}`);
  for (const f of ['agent.log', 'supervisor.log', path.join('guardian', 'guardian.log')]) {
    const text = existsSync(path.join(HOME, f)) ? readFileSync(path.join(HOME, f), 'utf8') : '(none)';
    console.log(`--- ${f} (last lines)\n${text.split('\n').slice(-40).join('\n')}`);
  }
} finally {
  log('cleanup');
  if (existsSync(CLI)) await cli(['disconnect', '--yes'], 120_000).catch(() => undefined);
  // Only this run's tasks and processes (own task names, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK, GTASK])));
  await t?.close().catch(() => undefined);
  registry.close();
  proxy.close();
  proxy.closeAllConnections?.();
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
