import {
  GuardianRepairEnvelope,
  GuardianRepairType,
  MANIFEST_MAX_RUNTIMES as P_MAX_RUNTIMES,
  MAX_RUNTIME_ARCHIVE_BYTES as P_MAX_RUNTIME_BYTES,
  nodeRuntimeUrl as pNodeRuntimeUrl,
  RUNTIME_ARCHS as P_RUNTIME_ARCHS,
  RUNTIME_PLATFORMS as P_RUNTIME_PLATFORMS,
  RuntimeEntry as PRuntimeEntry,
  ReleaseManifest,
  RELEASE_MANIFEST_PATH as P_MANIFEST,
  RESETTABLE_STATE_FILES as P_RESETTABLE,
} from '@pocket-agent/protocol';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readDesiredState, setDesiredStopped } from '../src/desired-state.js';
import {
  ActionJournal,
  actionsJournalFile,
  EXPIRED_BEFORE_RUN,
  GuardianActions,
  STOPPED_MID_ACTION,
  STOPPED_ON_PURPOSE,
  UPDATE_RUNNING,
  verifyAction,
  type ActionContext,
} from '../src/guardian/actions.js';
import { actionKeys, testActionKeysFile } from '../src/guardian/action-keys.js';
import { packageFingerprint, packageVersion } from '../src/guardian/fingerprint.js';
import { MAX_JSON_BODY, MutedChannel, readJsonCapped, resetGuardianKey } from '../src/guardian/identity.js';
import { ensureGuardianTask } from '../src/guardian/install.js';
import {
  guardianConfigFile,
  guardianSlotDir,
  guardianStateDir,
  packagePaths,
} from '../src/guardian/paths.js';
import { redact } from '../src/guardian/redact.js';
import { PINNED_RELEASE_KEYS, releaseKeys, testReleaseKeysFile } from '../src/guardian/release-keys.js';
import {
  fetchManifest,
  INTEGRITY_MISMATCH,
  manifestRuntimes,
  MAX_MANIFEST_RUNTIMES,
  MAX_RUNTIME_ARCHIVE_BYTES,
  NO_RUNTIME_PROVISIONING,
  nodeRuntimeUrl,
  RUNTIME_ARCHS,
  RUNTIME_PLATFORMS,
  selectRuntime,
  verifyRuntimeEntry,
  NO_LAST_KNOWN_GOOD,
  NO_STEP_UP,
  RELEASE_MANIFEST_KIND,
  RELEASE_MANIFEST_PATH,
  REPAIR_TYPES,
  RESETTABLE_STATE_FILES,
  STEP_UP_TOO_OLD,
  verifyManifest,
} from '../src/guardian/repairs.js';
import { checkTaskAction, isLoopbackUrl, isPinnedApiUrl, PINNED_API_HOSTS } from '../src/guardian/trust.js';
import { findNpmCli } from '../src/install-core.js';
import { InstanceLock, type LockRole, type LockState } from '../src/instance-lock.js';
import { setIntent } from '../src/intent.js';
import type { Run } from '../src/scheduled-task.js';
import { supervisorScript } from '../src/supervisor-config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

const DEVICE = '0190c1a0-0000-7000-8000-000000000001';
const USER = '0190c1a0-0000-7000-8000-0000000000aa';
const LOOPBACK_API = 'http://127.0.0.1:9';
const CONHOST = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'conhost.exe');
const actionKey = generateKeyPairSync('ed25519');
const releaseKey = generateKeyPairSync('ed25519');
const guardianKey = generateKeyPairSync('ed25519');
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');
const downloads = (h: string) => {
  const d = path.join(guardianStateDir(h), 'downloads');
  return existsSync(d) ? readdirSync(d) : [];
};
const integrityOf = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;

// ── Fixtures ──

/** A fake install: package.json + dist/cli.js that prints its version. */
function pkg(dir: string, version: string) {
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@mrcodium/pocket-agent', version }));
  writeFileSync(path.join(dir, 'dist', 'cli.js'), `console.log(${JSON.stringify(version)});`);
}

function makeHome(endpoint = LOOPBACK_API) {
  const h = tmp('pa-grep-');
  const prefix = path.join(h, 'npm');
  mkdirSync(guardianSlotDir(h, 'a'), { recursive: true });
  writeFileSync(path.join(guardianSlotDir(h, 'a'), 'supervisor.js'), '// known supervisor');
  writeFileSync(
    guardianConfigFile(h),
    JSON.stringify({
      schema: 1,
      slot: 'a',
      version: 't',
      home: h,
      nodePath: process.execPath,
      prefix,
      userId: 'PC\\me',
      supervisorTask: 'Pocket Agent repairs-test',
      guardianTask: 'Pocket Agent Guardian repairs-test',
      guardianAction: { command: CONHOST, args: [] },
      supervisorAction: { command: CONHOST, args: ['--headless', process.execPath, supervisorScript(h)] },
      endpoints: [endpoint],
    }),
  );
  writeFileSync(
    path.join(h, 'supervisor.json'),
    JSON.stringify({ version: 't', nodePath: 'node', cliPath: 'c' }),
  );
  mkdirSync(path.dirname(supervisorScript(h)), { recursive: true });
  writeFileSync(supervisorScript(h), '// known supervisor');
  writeFileSync(
    path.join(h, 'config.json'),
    JSON.stringify({ apiUrl: 'https://wrong.example', deviceId: DEVICE, deviceName: 'pc', pairedAt: 'x' }),
  );
  writeFileSync(path.join(h, 'credentials.dpapi'), 'SECRET');
  writeFileSync(testActionKeysFile(h), JSON.stringify({ 'act-key': spki(actionKey.publicKey) }));
  writeFileSync(testReleaseKeysFile(h), JSON.stringify({ 'rel-key': spki(releaseKey.publicKey) }));
  setIntent(h, { supervision: 'on', guardian: 'on', guardianActions: 'on' });
  pkg(packagePaths(prefix).pkgDir, '3.19.0');
  return { h, prefix, p: packagePaths(prefix) };
}

function signRepair(
  over: Record<string, unknown> = {},
  now = Date.now(),
  key: KeyObject = actionKey.privateKey,
) {
  const env: Record<string, unknown> = {
    v: 1,
    actionId: randomUUID(),
    deviceId: DEVICE,
    type: 'rollback',
    params: {},
    requestedBy: USER,
    issuedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 110_000).toISOString(),
    keyId: 'act-key',
    stepUpAt: new Date(now - 60_000).toISOString(),
    ...over,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const action = JSON.stringify(env);
  return { env, signed: { action, signature: sign(null, Buffer.from(action), key).toString('base64') } };
}

function signManifest(
  releases: Array<{ version: string; integrity: string; minFrom?: string }>,
  opts: { key?: KeyObject; keyId?: string; kind?: string | null; runtimes?: unknown[] } = {},
) {
  const m: Record<string, unknown> = {
    v: 1,
    ...(opts.kind === null ? {} : { kind: opts.kind ?? RELEASE_MANIFEST_KIND }),
    package: '@mrcodium/pocket-agent',
    issuedAt: new Date().toISOString(),
    releases: releases.map((r) => ({ publishedAt: new Date().toISOString(), ...r })),
    ...(opts.runtimes ? { runtimes: opts.runtimes } : {}),
  };
  const manifest = JSON.stringify(m);
  return {
    manifest,
    signature: sign(null, Buffer.from(manifest), opts.key ?? releaseKey.privateKey).toString('base64'),
    keyId: opts.keyId ?? 'rel-key',
  };
}

// ── A fake npm registry (node http, loopback only) and a fake package tarball ──

let registry: http.Server;
let registryUrl = '';
const hits: string[] = [];
const tarballs = new Map<string, Buffer>();
let tgz320: Buffer;
const npmCli = findNpmCli(process.execPath);
const npmCache = mkdtempSync(path.join(os.tmpdir(), 'pa-grep-npmcache-'));
const savedCache = process.env['npm_config_cache'];

beforeAll(async () => {
  // npm never touches the user's cache, nor the real registry.
  process.env['npm_config_cache'] = npmCache;
  registry = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    const m = /^\/@mrcodium%2[Ff]pocket-agent\/([^/]+)$/.exec(req.url ?? '');
    if (m && tarballs.has(m[1]!)) {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ dist: { tarball: `${registryUrl}/t/${m[1]}.tgz` } }));
    }
    const t = /^\/t\/(.+)\.tgz$/.exec(req.url ?? '');
    if (t && tarballs.has(t[1]!)) return void res.end(tarballs.get(t[1]!));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
  registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  // A tiny real package: its cli prints its version; its postinstall must never run.
  const src = mkdtempSync(path.join(os.tmpdir(), 'pa-grep-src-'));
  pkg(src, '3.20.0');
  writeFileSync(
    path.join(src, 'package.json'),
    JSON.stringify({
      name: '@mrcodium/pocket-agent',
      version: '3.20.0',
      bin: { 'pocket-agent': 'dist/cli.js' },
      scripts: { postinstall: "node -e \"require('fs').writeFileSync('POSTINSTALL-RAN','x')\"" },
    }),
  );
  writeFileSync(path.join(src, 'dist', 'cli.js'), '#!/usr/bin/env node\nconsole.log("3.20.0");\n');
  execFileSync(process.execPath, [npmCli!, 'pack', src, '--pack-destination', src, '--loglevel=error'], {
    cwd: src,
    windowsHide: true,
  });
  const file = readdirSync(src).find((f) => f.endsWith('.tgz'))!;
  tgz320 = readFileSync(path.join(src, file));
  tarballs.set('3.20.0', tgz320);
  rmSync(src, { recursive: true, force: true });
}, 120_000);

afterAll(async () => {
  await new Promise<void>((r) => registry.close(() => r()));
  if (savedCache === undefined) delete process.env['npm_config_cache'];
  else process.env['npm_config_cache'] = savedCache;
  rmSync(npmCache, { recursive: true, force: true });
});

/** Fake schtasks.exe: installed names, every call. */
function schtasks(installed: Set<string>) {
  const calls: string[] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args.slice(0, 2).join(' '));
    const name = args[args.indexOf('/TN') + 1]!;
    if (args[0] === '/Query')
      return installed.has(name)
        ? { code: 0, stdout: `"${name}","N/A","Ready"`, stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    if (args[0] === '/Create') installed.add(name);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

/**
 * The Guardian's actions with a fake API (poll, results, the manifest), the real npm registry fake
 * above, and a fake supervisor: the agent's lock is held by the installed version unless starts
 * are paused or the agent was asked to stop; a restart request gives it a new PID.
 */
function harness(h: string, opts: Partial<ActionContext> & { manifest?: unknown } = {}) {
  let clock = Date.now();
  const results: Array<Record<string, unknown>> = [];
  const polls: unknown[][] = [];
  const cfg = () => JSON.parse(readFileSync(guardianConfigFile(h), 'utf8'));
  const locks: Partial<Record<LockRole, LockState>> = {
    supervisor: { state: 'held', info: { role: 'supervisor', pid: 50, version: 'x', since: 0 } },
    update: { state: 'free' },
  };
  const lockOf = async (role: LockRole): Promise<LockState> => {
    if (role !== 'agent') return locks[role] ?? { state: 'free' };
    if (locks.agent) return locks.agent;
    const d = readDesiredState(h);
    if (d.state === 'stopped' || (d.pauseUntil && Date.parse(d.pauseUntil) > Date.now()))
      return { state: 'free' };
    const v = packageVersion(packagePaths(cfg().prefix).pkgDir) ?? '?';
    return { state: 'held', info: { role: 'agent', pid: d.restart ? 101 : 100, version: v, since: 0 } };
  };
  const manifestHits: number[] = [];
  const fetchFn = (async (url: URL | string, init?: RequestInit) => {
    const u = new URL(String(url));
    // Anything but the fake API (the registry fake, an unreachable registry) is real HTTP.
    if (u.hostname !== 'api.test') return fetch(url, init);
    if (u.pathname === RELEASE_MANIFEST_PATH) {
      manifestHits.push(1);
      return new Response(JSON.stringify(opts.manifest ?? {}), { status: 200 });
    }
    if (u.pathname === '/guardian/actions/poll')
      return new Response(JSON.stringify({ actions: polls.shift() ?? [] }), { status: 200 });
    if (u.pathname.endsWith('/result')) {
      const body = JSON.parse(String(init?.body)) as { payload: string };
      results.push(JSON.parse(body.payload) as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const logs: string[] = [];
  const g = new GuardianActions({
    home: h,
    guardianVersion: '1.1.0',
    cfg,
    identity: async () => ({ apiUrl: 'https://api.test', deviceId: DEVICE, key: guardianKey.privateKey }),
    log: (_l, m) => logs.push(m),
    fetchFn,
    lockOf,
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    askAgentToStop: async () => true,
    npmRegistry: registryUrl,
    waits: { effectMs: 5_000, stepMs: 500, onlineMs: 5_000, rollbackMs: 2_000 },
    ...opts,
  } as ActionContext);
  return {
    g,
    polls,
    locks,
    logs,
    manifestHits,
    results,
    get clock() {
      return clock;
    },
    set clock(v: number) {
      clock = v;
    },
    async run(signed: unknown) {
      polls.push([signed]);
      await g.pollOnce();
      return results.at(-1)!;
    },
  };
}

// ── The contract ──

describe('the contract (the bundle repeats it)', () => {
  it('repair types, the manifest path and the resettable files match the protocol', () => {
    expect([...REPAIR_TYPES]).toEqual(GuardianRepairType.options);
    expect(RELEASE_MANIFEST_PATH).toBe(P_MANIFEST);
    // The PC resets the protocol's list except the Guardian's own memory (by the security review).
    expect([...RESETTABLE_STATE_FILES]).toEqual(
      P_RESETTABLE.filter((f) => f !== 'guardian/state/memory.json'),
    );
  });
  it('a repair envelope as signed here is a protocol GuardianRepairEnvelope', () => {
    const { env } = signRepair({ type: 'update', params: { version: '3.20.0' } });
    expect(GuardianRepairEnvelope.safeParse(env).success).toBe(true);
  });
  it('a manifest as verified here is a protocol ReleaseManifest', () => {
    const m = signManifest([{ version: '3.20.0', integrity: integrityOf(Buffer.from('x')) }]);
    expect(ReleaseManifest.safeParse(JSON.parse(m.manifest)).success).toBe(true);
  });
  it('the runtime rules match the protocol (platforms, archs, limits, the one URL per build)', () => {
    expect([...RUNTIME_PLATFORMS]).toEqual([...P_RUNTIME_PLATFORMS]);
    expect([...RUNTIME_ARCHS]).toEqual([...P_RUNTIME_ARCHS]);
    expect(MAX_MANIFEST_RUNTIMES).toBe(P_MAX_RUNTIMES);
    expect(MAX_RUNTIME_ARCHIVE_BYTES).toBe(P_MAX_RUNTIME_BYTES);
    for (const p of RUNTIME_PLATFORMS)
      for (const a of RUNTIME_ARCHS)
        expect(nodeRuntimeUrl('24.12.0', p, a)).toBe(pNodeRuntimeUrl('24.12.0', p, a));
    // What the API's schema accepts, the Guardian accepts (and the other way round, for the fields).
    const entry = {
      node: '24.12.0',
      platform: 'win32',
      arch: 'x64',
      url: nodeRuntimeUrl('24.12.0', 'win32', 'x64'),
      sha256: 'a'.repeat(64),
      size: 30_000_000,
      publishedAt: '2026-12-27T00:00:00.000Z',
      withdrawn: false,
    };
    expect(PRuntimeEntry.parse(entry)).toEqual(entry);
    expect(verifyRuntimeEntry(entry)).toEqual({ ok: true, entry });
    for (const bad of [
      { ...entry, url: nodeRuntimeUrl('24.12.0', 'win32', 'arm64') },
      { ...entry, sha256: 'A'.repeat(64) },
      { ...entry, node: '24.12.0-rc.1' },
      { ...entry, size: 0 },
    ]) {
      expect(PRuntimeEntry.safeParse(bad).success).toBe(false);
      expect(verifyRuntimeEntry(bad).ok).toBe(false);
    }
  });
  it('a manifest with runtimes still verifies, and is a protocol ReleaseManifest', () => {
    const m = signManifest([{ version: '3.20.0', integrity: integrityOf(Buffer.from('x')) }], {
      runtimes: [
        {
          node: '24.12.0',
          platform: 'win32',
          arch: 'x64',
          url: nodeRuntimeUrl('24.12.0', 'win32', 'x64'),
          sha256: 'b'.repeat(64),
          size: 30_000_000,
          publishedAt: '2026-12-27T00:00:00.000Z',
          withdrawn: false,
        },
      ],
    });
    expect(ReleaseManifest.safeParse(JSON.parse(m.manifest)).success).toBe(true);
    const v = verifyManifest(m, new Map([[m.keyId, releaseKey.publicKey]]));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(manifestRuntimes(v.manifest)).toMatchObject({ ok: true, skipped: [] });
    expect(selectRuntime(v.manifest, { platform: 'win32', arch: 'x64' })).toMatchObject({
      ok: true,
      layout: { nodePath: 'runtime/node-24.12.0-win32-x64/node.exe' },
    });
  });
  it('production pins no release key yet; the API host is pinned', () => {
    expect(Object.keys(PINNED_RELEASE_KEYS)).toEqual(['gr-2026-12']);
    expect(PINNED_API_HOSTS).toContain('pocket-agent-api.onrender.com');
    expect(isPinnedApiUrl('https://pocket-agent-api.onrender.com')).toBe(true);
    expect(isPinnedApiUrl('http://pocket-agent-api.onrender.com')).toBe(false);
    expect(isPinnedApiUrl('https://pocket-agent-api.onrender.com.evil.example')).toBe(false);
    expect(isLoopbackUrl('http://127.0.0.1:4000')).toBe(true);
    expect(isLoopbackUrl('http://localhost')).toBe(true);
    expect(isLoopbackUrl('https://127.0.0.1.evil.example')).toBe(false);
  });
});

describe('repair envelopes: verified like G2, plus the fresh sign-in and their params', () => {
  const keys = () => new Map([['act-key', actionKey.publicKey]]);
  const check = (over: Record<string, unknown>) =>
    verifyAction(signRepair(over).signed, DEVICE, keys(), Date.now());
  it('accepts good ones', () => {
    expect(check({}).ok).toBe(true);
    expect(check({ type: 'reinstall', params: { version: '3.20.0' } }).ok).toBe(true);
    expect(check({ type: 'reset-state-file', params: { file: 'desired-state.json' } }).ok).toBe(true);
    expect(check({ type: 'fix-api-url' }).ok).toBe(true);
    expect(check({ type: 'provision-runtime', params: { node: '24.12.0' } }).ok).toBe(true);
  });
  it('refuses a missing, unreadable, too old or future stepUpAt', () => {
    const now = Date.now();
    expect(check({ stepUpAt: undefined })).toMatchObject({ ok: false, trusted: true, reason: NO_STEP_UP });
    expect(check({ stepUpAt: 'yesterday' })).toMatchObject({ ok: false, reason: NO_STEP_UP });
    expect(check({ stepUpAt: new Date(now - 20 * 60_000).toISOString() })).toMatchObject({
      ok: false,
      reason: STEP_UP_TOO_OLD,
    });
    expect(check({ stepUpAt: new Date(now + 10 * 60_000).toISOString() })).toMatchObject({
      ok: false,
      reason: STEP_UP_TOO_OLD,
    });
  });
  it('refuses unknown types and bad params', () => {
    expect(check({ type: 'rotate-device-secret' }).ok).toBe(false);
    expect(check({ type: 'shell', params: { cmd: 'x' } }).ok).toBe(false);
    for (const params of [{}, { version: 'latest' }, { version: '3.20' }, { version: 3 }])
      expect(check({ type: 'update', params })).toMatchObject({ ok: false, trusted: true });
    for (const file of [
      undefined,
      'credentials.dpapi',
      'config.json',
      '../config.json',
      'guardian/../credentials.dpapi',
      'C:\\Windows\\win.ini',
      '/etc/passwd',
      'guardian/state/memory.json',
      'vault.json',
    ])
      expect(check({ type: 'reset-state-file', params: { file } })).toMatchObject({
        ok: false,
        trusted: true,
      });
    expect(check({ type: 'rollback', params: [] })).toMatchObject({ ok: false });
    for (const params of [{}, { node: 'latest' }, { node: 'v24.12.0' }, { node: '24.12' }, { node: 24 }])
      expect(check({ type: 'provision-runtime', params })).toMatchObject({ ok: false, trusted: true });
  });
});

describe('the two keys never cross', () => {
  it('an action signed with the release key is never run (not even answered)', async () => {
    const { h } = makeHome();
    const t = harness(h);
    for (const keyId of ['rel-key', 'act-key'])
      t.polls.push([signRepair({ type: 'fix-api-url', keyId }, t.clock, releaseKey.privateKey).signed]);
    await t.g.pollOnce();
    await t.g.pollOnce();
    expect(t.results).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(h, 'config.json'), 'utf8')).apiUrl).toBe(
      'https://wrong.example',
    );
  });
  it('a manifest signed with the action key is refused; and the release keys are a separate set', () => {
    const { h } = makeHome();
    const rel = releaseKeys(h);
    expect([...rel.keys()].sort()).toEqual(['gr-2026-12', 'rel-key']);
    expect([...actionKeys(h).keys()].sort()).toEqual(['act-key', 'ga-2026-12']);
    const entry = [{ version: '3.20.0', integrity: integrityOf(tgz320) }];
    expect(verifyManifest(signManifest(entry), rel).ok).toBe(true);
    expect(
      verifyManifest(signManifest(entry, { key: actionKey.privateKey, keyId: 'act-key' }), rel),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('unknown key'),
    });
    expect(verifyManifest(signManifest(entry, { key: actionKey.privateKey }), rel)).toMatchObject({
      ok: false,
      reason: 'the release manifest has a bad signature',
    });
  });
  it('domain separation: signed text that is not a release manifest is refused', () => {
    const { h } = makeHome();
    const rel = releaseKeys(h);
    expect(verifyManifest(signManifest([], { kind: null }), rel)).toMatchObject({ ok: false });
    expect(verifyManifest(signManifest([], { kind: 'action' }), rel)).toMatchObject({ ok: false });
    // An action envelope signed by the release key, presented as a manifest.
    const { signed } = signRepair({}, Date.now(), releaseKey.privateKey);
    expect(
      verifyManifest({ manifest: signed.action, signature: signed.signature, keyId: 'rel-key' }, rel),
    ).toMatchObject({ ok: false, reason: 'the signed text is not a release manifest' });
  });
});

describe('test overrides are honoured only by a Guardian on a loopback API (M2)', () => {
  it('a production endpoint ignores test-action-keys.json and test-release-keys.json', () => {
    const { h } = makeHome('https://pocket-agent-api.onrender.com');
    const logs: string[] = [];
    expect([...actionKeys(h, (m) => logs.push(m)).keys()]).toEqual(['ga-2026-12']);
    expect([...releaseKeys(h, (m) => logs.push(m)).keys()]).toEqual(['gr-2026-12']);
    expect(logs.join('\n')).toMatch(/ignored/);
  });
  it('no guardian.json endpoint: config.json apiUrl decides', () => {
    const { h } = makeHome();
    const c = JSON.parse(readFileSync(guardianConfigFile(h), 'utf8'));
    delete c.endpoints;
    writeFileSync(guardianConfigFile(h), JSON.stringify(c));
    expect([...actionKeys(h).keys()]).toEqual(['ga-2026-12']); // config.json says https://wrong.example
    writeFileSync(path.join(h, 'config.json'), JSON.stringify({ apiUrl: 'http://localhost:4000' }));
    expect([...actionKeys(h).keys()].sort()).toEqual(['act-key', 'ga-2026-12']);
  });
});

// ── Each repair ──

describe('rollback', () => {
  it('to the verified last known good, reported with versions', async () => {
    const { h, p } = makeHome();
    pkg(p.previous, '3.18.0');
    const to = { dir: p.previous, version: '3.18.0', fingerprint: packageFingerprint(p.previous)! };
    const rolled: unknown[] = [];
    const t = harness(h, { rollbackTarget: async () => to, onRollback: (r) => void rolled.push(r) });
    const r = await t.run(signRepair({ type: 'rollback' }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'done' });
    expect(String(r['detail'])).toMatch(/rolled back 3\.19\.0 → 3\.18\.0; running \(PID \d+\)/);
    expect(packageVersion(p.pkgDir)).toBe('3.18.0');
    expect(rolled).toEqual([{ from: '3.19.0', to: '3.18.0' }]);
    expect(readFileSync(path.join(h, 'credentials.dpapi'), 'utf8')).toBe('SECRET');
    expect(readDesiredState(h).pauseUntil).toBeUndefined();
  });
  it('refused when there is none (and nothing changes)', async () => {
    const { h, p } = makeHome();
    const t = harness(h, { rollbackTarget: async () => null });
    expect(await t.run(signRepair({ type: 'rollback' }, t.clock).signed)).toMatchObject({
      outcome: 'refused',
      detail: NO_LAST_KNOWN_GOOD,
    });
    const t2 = harness(h); // no memory at all
    expect(await t2.run(signRepair({ type: 'rollback' }, t2.clock).signed)).toMatchObject({
      outcome: 'refused',
    });
    expect(packageVersion(p.pkgDir)).toBe('3.19.0');
  });
});

describe('reinstall / update from npm, verified against the signed manifest', () => {
  const good = () => signManifest([{ version: '3.20.0', integrity: integrityOf(tgz320) }]);
  const before = () => hits.length;

  it('a bad or wrong-key manifest signature: refused before any download', async () => {
    const { h, p } = makeHome();
    const m = good();
    for (const manifest of [
      {
        ...m,
        signature: sign(null, Buffer.from(`${m.manifest} `), releaseKey.privateKey).toString('base64'),
      },
      signManifest([{ version: '3.20.0', integrity: integrityOf(tgz320) }], { key: actionKey.privateKey }),
      { ...m, keyId: 'act-key' },
    ]) {
      const n = before();
      const t = harness(h, { manifest });
      const r = await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed);
      expect(r).toMatchObject({ outcome: 'refused' });
      expect(hits.length).toBe(n); // the registry was never asked
    }
    expect(packageVersion(p.pkgDir)).toBe('3.19.0');
  });

  it('a version not in the manifest, or lower than the installed one: refused', async () => {
    const { h, p } = makeHome();
    const t = harness(h, { manifest: good() });
    expect(
      await t.run(signRepair({ type: 'reinstall', params: { version: '3.21.0' } }, t.clock).signed),
    ).toMatchObject({ outcome: 'refused', detail: 'version 3.21.0 is not in the signed release manifest' });
    const n = t.manifestHits.length;
    const r = await t.run(signRepair({ type: 'reinstall', params: { version: '3.18.0' } }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'refused' });
    expect(String(r['detail'])).toMatch(/older than the installed 3\.19\.0; only rollback goes back/);
    expect(t.manifestHits.length).toBe(n); // decided before asking anything
    expect(packageVersion(p.pkgDir)).toBe('3.19.0');
  });

  it('a withdrawn version: refused before any download', async () => {
    const { h } = makeHome();
    const n = hits.length;
    const t = harness(h, {
      manifest: signManifest([
        { version: '3.20.0', integrity: integrityOf(tgz320), withdrawn: true } as never,
      ]),
    });
    const r = await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'refused', detail: expect.stringMatching(/withdrawn/) });
    expect(hits.length).toBe(n);
  });

  it('integrity mismatch: refused, and nothing on the PC changed', async () => {
    const { h, p } = makeHome();
    const fp = packageFingerprint(p.pkgDir);
    const t = harness(h, {
      manifest: signManifest([{ version: '3.20.0', integrity: integrityOf(Buffer.from('another tarball')) }]),
    });
    const r = await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'refused', detail: INTEGRITY_MISMATCH });
    expect(packageFingerprint(p.pkgDir)).toBe(fp);
    expect(existsSync(p.previous)).toBe(false);
    expect(readDesiredState(h).pauseUntil).toBeUndefined();
    expect(downloads(h)).toEqual([]);
  });

  it('a download failure: failed, nothing changed', async () => {
    const { h, p } = makeHome();
    const t = harness(h, { manifest: good(), npmRegistry: 'http://127.0.0.1:9' });
    const r = await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'failed' });
    expect(String(r['detail'])).toMatch(/could not reach the npm registry/);
    expect(packageVersion(p.pkgDir)).toBe('3.19.0');
  });

  it('happy path: the verified tarball installs through the safe install (no install scripts), and runs', async () => {
    const { h, p, prefix } = makeHome();
    const t = harness(h, { manifest: good() });
    const r = await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'done', detail: 'updated 3.19.0 → 3.20.0 and it is running' });
    expect(packageVersion(p.pkgDir)).toBe('3.20.0');
    expect(execFileSync(process.execPath, [p.cliPath, '--version']).toString().trim()).toBe('3.20.0');
    expect(packageVersion(p.previous)).toBe('3.19.0'); // kept aside
    expect(existsSync(path.join(p.pkgDir, 'POSTINSTALL-RAN'))).toBe(false);
    expect(existsSync(path.join(prefix, 'POSTINSTALL-RAN'))).toBe(false);
    expect(readDesiredState(h).pauseUntil).toBeUndefined();
    expect(downloads(h)).toEqual([]);
    expect(readFileSync(path.join(h, 'credentials.dpapi'), 'utf8')).toBe('SECRET');
    expect(hits.some((u) => u.endsWith('/3.20.0'))).toBe(true);
    // The same action again (a replay): never installed twice.
    const n = hits.length;
    const signed = signRepair({ type: 'reinstall', params: { version: '3.20.0' } }, t.clock);
    await t.run(signed.signed);
    const again = hits.length;
    t.polls.push([signed.signed]);
    await t.g.pollOnce();
    expect(hits.length).toBe(again);
    expect(again).toBeGreaterThan(n);
  }, 120_000);

  it('an update holding the lock: waits while the action is valid, else "an update was running"', async () => {
    const { h, p } = makeHome();
    const t = harness(h, { manifest: good() });
    t.locks.update = { state: 'held', info: { role: 'update', pid: 9, version: 'x', since: 0 } };
    const n = hits.length;
    expect(
      await t.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t.clock).signed),
    ).toMatchObject({
      outcome: 'failed',
      detail: UPDATE_RUNNING,
    });
    expect(hits.length).toBe(n);
    // The real OS lock held by another process at install time: the same answer, nothing changed.
    const held = await InstanceLock.acquire(h, 'update', 'other');
    if (!('lock' in held)) throw new Error('could not take the lock');
    try {
      const t2 = harness(h, { manifest: good() });
      expect(
        await t2.run(signRepair({ type: 'update', params: { version: '3.20.0' } }, t2.clock).signed),
      ).toMatchObject({ outcome: 'failed', detail: 'an update was running' });
    } finally {
      held.lock.release();
    }
    expect(packageVersion(p.pkgDir)).toBe('3.19.0');
  });

  it('the manifest answer is size-capped (L3): too large is refused, never read whole', async () => {
    const big = { manifest: 'x'.repeat(300 * 1024), signature: 'A'.repeat(88), keyId: 'rel-key' };
    const fetchFn = (async () => new Response(JSON.stringify(big))) as unknown as typeof fetch;
    expect(await fetchManifest('https://api.test', new Map(), fetchFn)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/too large/),
    });
    expect(await readJsonCapped(new Response('{"a":"' + 'y'.repeat(MAX_JSON_BODY) + '"}'))).toBeUndefined();
    expect(await readJsonCapped(new Response('not json'))).toBeUndefined();
    expect(await readJsonCapped(new Response('{"ok":1}'))).toEqual({ ok: 1 });
  });
});

describe('reset-state-file', () => {
  it('moves only the named allow-listed file aside, then restarts; credentials untouched', async () => {
    const { h } = makeHome();
    writeFileSync(path.join(h, 'desired-state.json'), '{corrupt');
    const hash = () =>
      createHash('sha256')
        .update(readFileSync(path.join(h, 'credentials.dpapi')))
        .digest('hex');
    const cred = hash();
    const t = harness(h);
    const r = await t.run(
      signRepair({ type: 'reset-state-file', params: { file: 'desired-state.json' } }, t.clock).signed,
    );
    expect(r).toMatchObject({ outcome: 'done' });
    expect(String(r['detail'])).toMatch(/desired-state\.json moved aside .*restarted/);
    expect(readdirSync(h).some((f) => /^desired-state\.json\.broken-\d+$/.test(f))).toBe(true);
    expect(readDesiredState(h)).toMatchObject({ state: 'running', reason: 'restart' });
    expect(hash()).toBe(cred);
  });
  it('credentials, traversal, absolute paths and the Guardian memory: refused, nothing moved', async () => {
    const { h } = makeHome();
    mkdirSync(guardianStateDir(h), { recursive: true });
    writeFileSync(path.join(guardianStateDir(h), 'memory.json'), '{}');
    const t = harness(h);
    for (const file of [
      'credentials.dpapi',
      '../credentials.dpapi',
      'C:\\x.json',
      'guardian/state/memory.json',
    ]) {
      const r = await t.run(signRepair({ type: 'reset-state-file', params: { file } }, t.clock).signed);
      expect(r).toMatchObject({ outcome: 'refused' });
    }
    expect(readFileSync(path.join(h, 'credentials.dpapi'), 'utf8')).toBe('SECRET');
    expect(existsSync(path.join(guardianStateDir(h), 'memory.json'))).toBe(true);
    expect(readdirSync(h).some((f) => f.includes('.broken-'))).toBe(false);
    // Even called directly (past the envelope check).
    expect(await t.g.repairs.resetStateFile('../credentials.dpapi')).toMatchObject({ outcome: 'refused' });
  });
});

describe('fix-api-url', () => {
  it("sets apiUrl to the Guardian's own (pinned or loopback-test) endpoint, keeps the rest, restarts", async () => {
    const { h } = makeHome();
    const t = harness(h);
    const r = await t.run(signRepair({ type: 'fix-api-url' }, t.clock).signed);
    expect(r).toMatchObject({ outcome: 'done' });
    expect(String(r['detail'])).toMatch(/apiUrl https:\/\/wrong\.example → http:\/\/127\.0\.0\.1:9/);
    const c = JSON.parse(readFileSync(path.join(h, 'config.json'), 'utf8'));
    expect(c).toEqual({ apiUrl: LOOPBACK_API, deviceId: DEVICE, deviceName: 'pc', pairedAt: 'x' });
    expect(readDesiredState(h).reason).toBe('restart');
  });
  it('an endpoint that is not a pinned API host, or none: refused, config unchanged', async () => {
    for (const endpoints of [['https://evil.example'], [], ['http://127.0.0.1.evil.example']]) {
      const { h } = makeHome();
      const c = JSON.parse(readFileSync(guardianConfigFile(h), 'utf8'));
      writeFileSync(guardianConfigFile(h), JSON.stringify({ ...c, endpoints }));
      const t = harness(h);
      expect(await t.g.repairs.fixApiUrl()).toMatchObject({ outcome: 'refused' });
      expect(JSON.parse(readFileSync(path.join(h, 'config.json'), 'utf8')).apiUrl).toBe(
        'https://wrong.example',
      );
    }
  });
});

describe('provision-runtime', () => {
  it('this (Node) Guardian accepts the envelope but never provisions a runtime: refused, nothing changed', async () => {
    const { h } = makeHome();
    const before = readFileSync(guardianConfigFile(h), 'utf8');
    const t = harness(h);
    const r = await t.run(
      signRepair({ type: 'provision-runtime', params: { node: '24.12.0' } }, t.clock).signed,
    );
    expect(r).toMatchObject({ outcome: 'refused', detail: NO_RUNTIME_PROVISIONING });
    expect(readFileSync(guardianConfigFile(h), 'utf8')).toBe(before);
    expect(existsSync(path.join(h, 'runtime'))).toBe(false);
  });
});

describe('journal: exactly once, as G2', () => {
  it('started but no outcome (the Guardian died): failed, never run again', async () => {
    const { h } = makeHome();
    const { env, signed } = signRepair({ type: 'fix-api-url' });
    new ActionJournal(actionsJournalFile(h)).started(String(env['actionId']), 'fix-api-url');
    const t = harness(h);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(t.results[0]).toMatchObject({ outcome: 'failed', detail: STOPPED_MID_ACTION });
    expect(JSON.parse(readFileSync(path.join(h, 'config.json'), 'utf8')).apiUrl).toBe(
      'https://wrong.example',
    );
  });
  it('the same opt-in: actions off refuses repairs too', async () => {
    const { h } = makeHome();
    setIntent(h, { guardianActions: 'off' });
    const t = harness(h);
    await t.g.handle({ apiUrl: 'https://api.test', deviceId: DEVICE, key: guardianKey.privateKey }, [
      signRepair({ type: 'fix-api-url' }, t.clock).signed,
    ]);
    expect(t.results[0]).toMatchObject({ outcome: 'refused' });
    expect(JSON.parse(readFileSync(path.join(h, 'config.json'), 'utf8')).apiUrl).toBe(
      'https://wrong.example',
    );
  });
});

describe('security review fixes in the G2 paths', () => {
  it('L1: an action that expired while an earlier one ran is refused, never run', async () => {
    const { h } = makeHome();
    const t = harness(h);
    t.locks.agent = { state: 'held', info: { role: 'agent', pid: 100, version: 'x', since: 0 } }; // never restarts
    const now = t.clock;
    const first = signRepair(
      { type: 'restart', stepUpAt: undefined, issuedAt: new Date(now - 2_000).toISOString() },
      now,
    );
    const second = signRepair({
      type: 'stop',
      stepUpAt: undefined,
      issuedAt: new Date(now - 1_000).toISOString(),
      expiresAt: new Date(now + 3_000).toISOString(),
    });
    t.polls.push([first.signed, second.signed]);
    await t.g.pollOnce();
    const r = t.results.find((x) => x['actionId'] === second.env['actionId']);
    expect(r).toMatchObject({ outcome: 'refused', detail: EXPIRED_BEFORE_RUN });
    expect(readDesiredState(h).state).toBe('running'); // the stop never ran
  });
  it('I2: restart while stopped by the user is refused (start still overrides)', async () => {
    const { h } = makeHome();
    setDesiredStopped(h, 'user_stop');
    const t = harness(h);
    expect(await t.run(signRepair({ type: 'restart', stepUpAt: undefined }, t.clock).signed)).toMatchObject({
      outcome: 'refused',
      detail: STOPPED_ON_PURPOSE,
    });
    expect(readDesiredState(h)).toMatchObject({ state: 'stopped', reason: 'user_stop' });
  });
  it('L4: a poll answered 409 is reported as replayed; the muted channel resets after 5 in a row', async () => {
    const seen: boolean[] = [];
    const { h } = makeHome();
    const fetchFn = (async () => new Response('{}', { status: 409 })) as unknown as typeof fetch;
    const t = harness(h, { fetchFn, onReplayed: (r) => void seen.push(r) });
    await t.g.pollOnce();
    expect(seen).toEqual([true]);
    const m = new MutedChannel();
    expect([true, true, true, true].map((r) => m.observe(r))).toEqual([false, false, false, false]);
    expect(m.observe(false)).toBe(false); // an accepted answer starts over
    expect([1, 2, 3, 4, 5].map(() => m.observe(true))).toEqual([false, false, false, false, true]);
    mkdirSync(guardianStateDir(h), { recursive: true });
    for (const f of ['key.dpapi', 'key.pub', 'key.registered'])
      writeFileSync(path.join(guardianStateDir(h), f), 'x');
    resetGuardianKey(h);
    for (const f of ['key.dpapi', 'key.pub', 'key.registered'])
      expect(existsSync(path.join(guardianStateDir(h), f))).toBe(false);
  });
  it('L6: only a conhost → this node → Guardian/supervisor script task is ever registered', async () => {
    const { h } = makeHome();
    const cfg = { nodePath: process.execPath, home: h };
    const good = {
      command: CONHOST,
      args: ['--headless', process.execPath, supervisorScript(h), '--home', h],
    };
    expect(checkTaskAction(good, cfg).ok).toBe(true);
    const slot = path.join(guardianSlotDir(h, 'a'), 'guardian.js');
    expect(checkTaskAction({ command: CONHOST, args: ['--headless', process.execPath, slot] }, cfg).ok).toBe(
      true,
    );
    for (const bad of [
      { command: 'C:\\evil\\conhost.exe', args: good.args },
      { command: 'cmd.exe', args: ['/c', 'calc'] },
      { command: CONHOST, args: ['--headless', 'C:\\evil\\node.exe', supervisorScript(h)] },
      { command: CONHOST, args: ['--headless', process.execPath, path.join(os.tmpdir(), 'evil.js')] },
      {
        command: CONHOST,
        args: ['--headless', process.execPath, path.join(h, 'supervisor', '..', 'evil.js')],
      },
      { command: CONHOST, args: [process.execPath, supervisorScript(h)] },
    ])
      expect(checkTaskAction(bad, cfg).ok).toBe(false);
    // The Guardian's repair and the supervisor's restore both refuse a tampered guardian.json.
    const c = JSON.parse(readFileSync(guardianConfigFile(h), 'utf8'));
    const tampered = { command: 'cmd.exe', args: ['/c', 'calc'] };
    writeFileSync(
      guardianConfigFile(h),
      JSON.stringify({ ...c, supervisorAction: tampered, guardianAction: tampered }),
    );
    const fake = schtasks(new Set());
    const t = harness(h, { run: fake.run });
    t.locks.supervisor = { state: 'free' };
    expect(await t.g.repairSupervision()).toMatchObject({ outcome: 'refused' });
    writeFileSync(
      guardianConfigFile(h),
      JSON.stringify({
        ...c,
        guardianAction: { command: 'cmd.exe', args: ['/c', 'x', supervisorScript(h)] },
      }),
    );
    expect(await ensureGuardianTask(h, fake.run)).toBe('refused');
    expect(fake.calls).not.toContain('/Create /TN');
  });
  it('M3: chat fragments in log lines are blanked, the rest kept', () => {
    const out = redact(
      [
        '2026-12-26T10:00:00Z WARN  client sent something unreadable: my secret plan is to sell',
        '2026-12-26T10:00:01Z INFO  host h-7 started (PID 4242): claude --resume abc "fix the payroll bug"',
        '{"type":"assistant","text":"here is the private answer","n":1}',
        '2026-12-26T10:00:02Z INFO  connected to the API',
      ].join('\n'),
      { userNames: [] },
    );
    expect(out).not.toMatch(/secret plan|payroll|private answer/);
    expect(out).toContain('host h-7 started (PID 4242): [redacted]');
    expect(out).toContain('sent something unreadable: [redacted]');
    expect(out).toContain('connected to the API');
  });
});
