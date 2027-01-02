// Guardian G3: repairs that need a fresh sign-in (rollback, reinstall, update, reset a state file,
// fix the API URL). They travel on the G2 channel (actions.ts: signed envelopes, journal, results)
// with two more checks: the owner's fresh sign-in is recorded in the envelope, and a reinstall or
// update only installs a tarball whose sha512 a release manifest signed with a SEPARATE pinned
// key lists. Node built-ins only (types from the protocol): part of the Guardian's frozen bundle.
import { createHash, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GuardianRepairType } from '@pocket-agent/protocol';
import { pauseStarts, readDesiredState, resumeStarts } from '../desired-state.js';
import { ANOTHER_UPDATE_RUNNING, safeInstallPackage } from '../install-core.js';
import type { LockRole, LockState } from '../instance-lock.js';
import { olderThan } from './brain.js';
import type { GuardianConfig } from './config.js';
import { packageFingerprint, packageVersion } from './fingerprint.js';
import { readBodyCapped, readJsonCapped } from './identity.js';
import { guardianStateDir, packagePaths } from './paths.js';
import { releaseKeys } from './release-keys.js';
import { runRollback, startRollback } from './rollback.js';
import { isLoopbackUrl, isPinnedApiUrl, testOverridesAllowed } from './trust.js';

// The protocol's constants, repeated (the bundle can't import it at run time; a test pins them).
export const REPAIR_TYPES: readonly GuardianRepairType[] = [
  'rollback',
  'reinstall',
  'update',
  'reset-state-file',
  'fix-api-url',
  'provision-runtime',
];
/**
 * State files that may be reset; never credentials, the vault, pairing, chats or approvals. The
 * contract also lists the Guardian's own memory (guardian/state/memory.json); this Guardian does
 * not reset it on request (its memory is what tells a known good version from a bad one).
 */
export const RESETTABLE_STATE_FILES: readonly string[] = [
  'desired-state.json',
  'features.json',
  'inflight-commands.json',
  'supervisor-state.json',
];
export const RELEASE_MANIFEST_PATH = '/releases/manifest';
/** The signed manifest text must say what it is: a manifest can never be mistaken for an action. */
export const RELEASE_MANIFEST_KIND = 'release-manifest';
/** Largest signed manifest answer read (the manifest text itself is at most 64 KB). */
export const MAX_MANIFEST_BODY = 256 * 1024;
export const NPM_PACKAGE = '@mrcodium/pocket-agent';
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
/**
 * A sanity bound on the envelope: the sign-in it records must be at most this long before the
 * action was issued. The API enforces the real rule (a 5-minute step-up); this only catches an
 * API that forgot to.
 */
export const STEP_UP_WINDOW_MS = 15 * 60_000;
export const VERSION_RE = /^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/;
export const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/=]{80,100}$/;
const SIGNATURE = /^[A-Za-z0-9+/=]{40,200}$/;
const KEY_ID = /^[A-Za-z0-9_-]{4,64}$/;
/** Largest tarball accepted (the runtime package without the Claude Code binary is a few MB). */
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;

export const NO_STEP_UP = 'no fresh sign-in recorded (stepUpAt)';
export const STEP_UP_TOO_OLD = 'the fresh sign-in is too old for this action';
export const NO_LAST_KNOWN_GOOD = 'no verified last known good version to roll back to';
export const NO_RELEASE_KEY = 'this Guardian pins no release key: reinstall and update are not possible yet';
export const NO_RUNTIME_PROVISIONING =
  'this Guardian runs on Node and cannot provision a Node runtime; the native Guardian does';
export const INTEGRITY_MISMATCH =
  'the downloaded package does not match the signed release (integrity mismatch); nothing was changed';

export const isRepairType = (t: unknown): t is GuardianRepairType =>
  typeof t === 'string' && REPAIR_TYPES.includes(t as GuardianRepairType);

/**
 * The checks a repair envelope needs beyond a G2 one (after its signature verified): the fresh
 * sign-in, and the parameters of its type. Returns why it is refused, or null.
 */
export function checkRepairFields(a: Record<string, unknown>, issuedAt: number): string | null {
  const stepUp = typeof a['stepUpAt'] === 'string' ? Date.parse(a['stepUpAt']) : NaN;
  if (Number.isNaN(stepUp)) return NO_STEP_UP;
  // A minute of slack for the API's own clocks; never a sign-in older than the window.
  if (stepUp > issuedAt + 60_000 || issuedAt - stepUp > STEP_UP_WINDOW_MS) return STEP_UP_TOO_OLD;
  const params = (a['params'] ?? {}) as Record<string, unknown>;
  switch (a['type']) {
    case 'reinstall':
    case 'update':
      if (typeof params['version'] !== 'string' || !VERSION_RE.test(params['version']))
        return 'bad params: a version like 3.18.0 is required';
      return null;
    case 'reset-state-file':
      if (typeof params['file'] !== 'string' || !RESETTABLE_STATE_FILES.includes(params['file']))
        return `bad params: not a resettable state file${typeof params['file'] === 'string' ? ` ("${params['file'].slice(0, 60)}")` : ''}`;
      return null;
    case 'provision-runtime':
      if (typeof params['node'] !== 'string' || !NODE_RUNTIME_VERSION_RE.test(params['node']))
        return 'bad params: a Node version like 24.12.0 is required';
      return null;
    default:
      return null;
  }
}

// ── The signed release manifest ──

export interface ReleaseEntry {
  version: string;
  /** npm's integrity for the tarball: "sha512-<base64>". */
  integrity: string;
  publishedAt: string;
  minFrom?: string;
  /** Pulled after publishing: never installed again. */
  withdrawn?: boolean;
}
export interface ReleaseManifest {
  v: 1;
  kind: typeof RELEASE_MANIFEST_KIND;
  package: typeof NPM_PACKAGE;
  issuedAt: string;
  releases: ReleaseEntry[];
  /**
   * Pinned Node runtimes (provision-runtime). verifyManifest does not look at them (a Guardian
   * that never provisions a runtime must accept the manifest as before); manifestRuntimes does.
   */
  runtimes?: unknown;
}
export type ManifestCheck =
  { ok: true; manifest: ReleaseManifest; keyId: string } | { ok: false; reason: string };

/** Nothing in the manifest is believed before its signature verifies against a pinned RELEASE key. */
export function verifyManifest(signed: unknown, keys: Map<string, KeyObject>): ManifestCheck {
  const s = signed as { manifest?: unknown; signature?: unknown; keyId?: unknown } | null;
  if (
    !s ||
    typeof s.manifest !== 'string' ||
    s.manifest.length > 65536 ||
    typeof s.signature !== 'string' ||
    !SIGNATURE.test(s.signature) ||
    typeof s.keyId !== 'string' ||
    !KEY_ID.test(s.keyId)
  )
    return { ok: false, reason: 'the release manifest is malformed' };
  const key = keys.get(s.keyId);
  if (!key) return { ok: false, reason: `the release manifest is signed by an unknown key "${s.keyId}"` };
  let good: boolean;
  try {
    good = verify(null, Buffer.from(s.manifest, 'utf8'), key, Buffer.from(s.signature, 'base64'));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: 'the release manifest has a bad signature' };
  let m: ReleaseManifest;
  try {
    m = JSON.parse(s.manifest) as ReleaseManifest;
  } catch {
    return { ok: false, reason: 'the release manifest is not JSON' };
  }
  if (!m || typeof m !== 'object' || m.kind !== RELEASE_MANIFEST_KIND)
    return { ok: false, reason: 'the signed text is not a release manifest' };
  if (
    m.v !== 1 ||
    m.package !== NPM_PACKAGE ||
    !Array.isArray(m.releases) ||
    m.releases.length > 200 ||
    !m.releases.every(
      (r) =>
        r &&
        typeof r === 'object' &&
        typeof r.version === 'string' &&
        VERSION_RE.test(r.version) &&
        typeof r.integrity === 'string' &&
        INTEGRITY_RE.test(r.integrity) &&
        (r.minFrom === undefined || (typeof r.minFrom === 'string' && VERSION_RE.test(r.minFrom))) &&
        (r.withdrawn === undefined || typeof r.withdrawn === 'boolean'),
    )
  )
    return { ok: false, reason: 'the release manifest has an unexpected shape' };
  return { ok: true, manifest: m, keyId: s.keyId };
}

// ── Pinned Node runtimes (provision-runtime; docs/guardian-node-runtime.md) ──
// Pure rules the native Guardian follows byte for byte (fixtures verify-action, select-runtime).

export const RUNTIME_PLATFORMS = ['win32', 'linux', 'darwin'] as const;
export const RUNTIME_ARCHS = ['x64', 'arm64'] as const;
export type RuntimePlatform = (typeof RUNTIME_PLATFORMS)[number];
export type RuntimeArch = (typeof RUNTIME_ARCHS)[number];
/** Official Node releases only: "24.12.0" (no "v", no pre-release). */
export const NODE_RUNTIME_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** UTC ISO time as the API writes it (strict, so a port needs no lenient date parser). */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export const MAX_RUNTIME_ARCHIVE_BYTES = 200 * 1024 * 1024;
export const MAX_MANIFEST_RUNTIMES = 48;
/** <home>/runtime: the only place a provisioned Node lives (and the only nodePath it may set). */
export const RUNTIME_DIR = 'runtime';

/** nodejs.org's dist file for one build: the only URL an entry may name (protocol nodeRuntimeUrl). */
export function nodeRuntimeUrl(node: string, platform: RuntimePlatform, arch: RuntimeArch): string {
  const os = platform === 'win32' ? 'win' : platform;
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return `https://nodejs.org/dist/v${node}/node-v${node}-${os}-${arch}.${ext}`;
}

export interface RuntimeEntry {
  node: string;
  platform: RuntimePlatform;
  arch: RuntimeArch;
  url: string;
  /** Lowercase hex sha256 of the archive. */
  sha256: string;
  /** Exact archive size in bytes. */
  size: number;
  publishedAt: string;
  withdrawn: boolean;
}

/** One `runtimes` entry: every field checked, unknown fields dropped, withdrawn defaulted to false. */
export function verifyRuntimeEntry(
  r: unknown,
): { ok: true; entry: RuntimeEntry } | { ok: false; reason: string } {
  const bad = (what: string) => ({ ok: false as const, reason: `bad runtime entry: ${what}` });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('not an object');
  const e = r as Record<string, unknown>;
  if (typeof e['node'] !== 'string' || !NODE_RUNTIME_VERSION_RE.test(e['node'])) return bad('node');
  if (typeof e['platform'] !== 'string' || !(RUNTIME_PLATFORMS as readonly string[]).includes(e['platform']))
    return bad('platform');
  if (typeof e['arch'] !== 'string' || !(RUNTIME_ARCHS as readonly string[]).includes(e['arch']))
    return bad('arch');
  const node = e['node'];
  const platform = e['platform'] as RuntimePlatform;
  const arch = e['arch'] as RuntimeArch;
  if (e['url'] !== nodeRuntimeUrl(node, platform, arch)) return bad('url is not the nodejs.org file');
  if (typeof e['sha256'] !== 'string' || !SHA256_HEX.test(e['sha256'])) return bad('sha256');
  const size = e['size'];
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > MAX_RUNTIME_ARCHIVE_BYTES)
    return bad('size');
  if (
    typeof e['publishedAt'] !== 'string' ||
    !ISO_UTC.test(e['publishedAt']) ||
    Number.isNaN(Date.parse(e['publishedAt']))
  )
    return bad('publishedAt');
  if (e['withdrawn'] !== undefined && typeof e['withdrawn'] !== 'boolean') return bad('withdrawn');
  return {
    ok: true,
    entry: {
      node,
      platform,
      arch,
      url: e['url'] as string,
      sha256: e['sha256'],
      size,
      publishedAt: e['publishedAt'],
      withdrawn: e['withdrawn'] === true,
    },
  };
}

/**
 * The usable runtimes of a VERIFIED manifest. Absent: none. Not a list, or too long: the whole
 * field is refused (never the manifest: reinstall and update don't depend on it). A malformed
 * entry, or one whose node/platform/arch appears more than once, is skipped and reported.
 */
export function manifestRuntimes(
  m: Pick<ReleaseManifest, 'runtimes'>,
):
  | { ok: true; runtimes: RuntimeEntry[]; skipped: Array<{ index: number; reason: string }> }
  | { ok: false; reason: string } {
  if (m.runtimes === undefined) return { ok: true, runtimes: [], skipped: [] };
  if (!Array.isArray(m.runtimes))
    return { ok: false, reason: "the release manifest's runtimes are not a list" };
  if (m.runtimes.length > MAX_MANIFEST_RUNTIMES)
    return { ok: false, reason: 'the release manifest lists too many runtimes' };
  const checked = m.runtimes.map((r) => verifyRuntimeEntry(r));
  const key = (e: RuntimeEntry) => `${e.node}/${e.platform}/${e.arch}`;
  const seen = new Map<string, number>();
  for (const c of checked) if (c.ok) seen.set(key(c.entry), (seen.get(key(c.entry)) ?? 0) + 1);
  const runtimes: RuntimeEntry[] = [];
  const skipped: Array<{ index: number; reason: string }> = [];
  checked.forEach((c, index) => {
    if (!c.ok) skipped.push({ index, reason: c.reason });
    else if ((seen.get(key(c.entry)) ?? 0) > 1)
      skipped.push({ index, reason: 'bad runtime entry: listed more than once' });
    else runtimes.push(c.entry);
  });
  return { ok: true, runtimes, skipped };
}

/** Where one runtime goes and what is in it, relative to the Guardian's home ("/" separated). */
export interface RuntimeLayout {
  /** runtime/node-<node>-<platform>-<arch> */
  dir: string;
  /** The one top-level folder of nodejs.org's archive (its contents become `dir`). */
  archiveRoot: string;
  /** The Node binary: the only value guardian.json's nodePath may be switched to. */
  nodePath: string;
  /** npm inside it (a reinstall without the user's npm). */
  npmCli: string;
}
export function runtimeLayout(e: Pick<RuntimeEntry, 'node' | 'platform' | 'arch'>): RuntimeLayout {
  const dir = `${RUNTIME_DIR}/node-${e.node}-${e.platform}-${e.arch}`;
  const os = e.platform === 'win32' ? 'win' : e.platform;
  const win = e.platform === 'win32';
  return {
    dir,
    archiveRoot: `node-v${e.node}-${os}-${e.arch}`,
    nodePath: `${dir}/${win ? 'node.exe' : 'bin/node'}`,
    npmCli: `${dir}/${win ? '' : 'lib/'}node_modules/npm/bin/npm-cli.js`,
  };
}

export type RuntimeSelection =
  | {
      ok: true;
      entry: RuntimeEntry;
      layout: RuntimeLayout;
      /** Entries never considered (index in `runtimes`, why): for the Guardian's log. */
      skipped: Array<{ index: number; reason: string }>;
    }
  | { ok: false; reason: string };

/**
 * Which runtime to provision on this PC: exactly the Node version the repair names (the app), or,
 * with none named (the Guardian on its own, Node missing), the newest one listed for this
 * platform and arch. A withdrawn entry is never chosen; naming one is refused.
 */
export function selectRuntime(
  m: Pick<ReleaseManifest, 'runtimes'>,
  want: { platform: string; arch: string; node?: string },
): RuntimeSelection {
  if (
    !(RUNTIME_PLATFORMS as readonly string[]).includes(want.platform) ||
    !(RUNTIME_ARCHS as readonly string[]).includes(want.arch)
  )
    return { ok: false, reason: `no Node runtime is provisioned on ${want.platform}-${want.arch}` };
  if (want.node !== undefined && !NODE_RUNTIME_VERSION_RE.test(want.node))
    return { ok: false, reason: 'bad params: a Node version like 24.12.0 is required' };
  const list = manifestRuntimes(m);
  if (!list.ok) return list;
  const here = list.runtimes.filter((r) => r.platform === want.platform && r.arch === want.arch);
  const sys = `${want.platform}-${want.arch}`;
  let entry: RuntimeEntry | undefined;
  if (want.node !== undefined) {
    entry = here.find((r) => r.node === want.node);
    if (!entry)
      return { ok: false, reason: `Node ${want.node} for ${sys} is not in the signed release manifest` };
    if (entry.withdrawn)
      return { ok: false, reason: `Node ${want.node} for ${sys} was withdrawn; it is not provisioned again` };
  } else {
    for (const r of here) if (!r.withdrawn && (!entry || olderThan(entry.node, r.node))) entry = r;
    if (!entry) return { ok: false, reason: `the signed release manifest lists no Node runtime for ${sys}` };
  }
  return { ok: true, entry, layout: runtimeLayout(entry), skipped: list.skipped };
}

/** GET /releases/manifest (no auth) from the API, verified. */
export async function fetchManifest(
  apiUrl: string,
  keys: Map<string, KeyObject>,
  fetchFn: typeof fetch = fetch,
): Promise<ManifestCheck> {
  let body: unknown;
  try {
    const res = await fetchFn(new URL(RELEASE_MANIFEST_PATH, apiUrl), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok)
      return { ok: false, reason: `could not get the release manifest (the API answered ${res.status})` };
    body = await readJsonCapped(res, MAX_MANIFEST_BODY);
    if (body === undefined)
      return { ok: false, reason: 'the release manifest answer is too large or not JSON' };
  } catch (e) {
    return { ok: false, reason: `could not get the release manifest: ${(e as Error).message}`.slice(0, 200) };
  }
  return verifyManifest(body, keys);
}

export const sha512Integrity = (data: Uint8Array) =>
  `sha512-${createHash('sha512').update(data).digest('base64')}`;

/**
 * Downloads one version's tarball from the npm registry and writes it to `dest` only if its sha512
 * is the one the signed manifest lists. Nothing else is believed from the registry.
 */
export async function downloadVerified(opts: {
  registry: string;
  version: string;
  integrity: string;
  dest: string;
  fetchFn?: typeof fetch;
}): Promise<{ ok: true; bytes: number } | { ok: false; reason: string; retryable: boolean }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const fail = (reason: string, retryable = true) => ({
    ok: false as const,
    reason: reason.slice(0, 300),
    retryable,
  });
  let tarball: string;
  try {
    // The one version's document (small; the whole package document can be hundreds of KB).
    const metaUrl = new URL(
      `${opts.registry.replace(/\/+$/, '')}/${NPM_PACKAGE.replace('/', '%2F')}/${opts.version}`,
    );
    const res = await fetchFn(metaUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404) return fail(`version ${opts.version} is not on the npm registry`, false);
    if (!res.ok) return fail(`the npm registry answered ${res.status}`);
    const meta = (await readJsonCapped(res)) as { dist?: { tarball?: unknown } } | undefined;
    if (meta === undefined) return fail("the npm registry's answer is too large or not JSON");
    const t = meta?.dist?.tarball;
    if (typeof t !== 'string' || !/^https?:\/\//.test(t))
      return fail(`version ${opts.version} is not on the npm registry`, false);
    tarball = t;
  } catch (e) {
    return fail(`could not reach the npm registry: ${(e as Error).message}`);
  }
  let data: Buffer;
  try {
    const res = await fetchFn(tarball, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok) return fail(`the tarball download answered ${res.status}`);
    const b = await readBodyCapped(res, MAX_TARBALL_BYTES);
    if (b === undefined) return fail('the tarball is larger than allowed', false);
    data = b;
  } catch (e) {
    return fail(`the tarball download failed: ${(e as Error).message}`);
  }
  if (sha512Integrity(data) !== opts.integrity) return fail(INTEGRITY_MISMATCH, false);
  mkdirSync(path.dirname(opts.dest), { recursive: true });
  writeFileSync(`${opts.dest}.tmp`, data);
  renameSync(`${opts.dest}.tmp`, opts.dest);
  return { ok: true, bytes: data.byteLength };
}

// ── Running the repairs ──

export interface RepairResult {
  outcome: 'done' | 'failed' | 'refused';
  detail: string;
}

export interface RollbackTarget {
  dir: string;
  version: string;
  fingerprint: string;
}

export interface RepairContext {
  home: string;
  cfg: () => GuardianConfig | null;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  event?: (kind: string, detail?: Record<string, unknown>) => void;
  fetchFn: typeof fetch;
  lockOf: (role: LockRole) => Promise<LockState>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Asks the running agent to shut down cleanly (chats kept); never kills it. */
  askAgentToStop: (keepChats: boolean) => Promise<boolean>;
  /** The G2 restart (the supervisor carries it out). */
  restart: () => Promise<RepairResult>;
  /** The backup that is exactly the verified last known good install, from the Guardian's memory. */
  rollbackTarget?: () => Promise<RollbackTarget | null>;
  /** Bookkeeping after a rollback (memory: last rollback, the version rolled back from is bad). */
  onRollback?: (r: { from: string | null; to: string }) => void;
  /** The install changed (memory: what was seen before says nothing about it). */
  onInstallChanged?: () => void;
  npmRegistry?: string;
  npmCli?: string;
  waits: { effectMs: number; stepMs: number; onlineMs: number; rollbackMs: number };
}

export class Repairs {
  constructor(private readonly ctx: RepairContext) {}

  private async waitFor<T>(ms: number, probe: () => Promise<T | null>): Promise<T | null> {
    const until = this.ctx.now() + ms;
    for (;;) {
      const v = await probe();
      if (v !== null) return v;
      if (this.ctx.now() >= until) return null;
      await this.ctx.sleep(this.ctx.waits.stepMs);
    }
  }

  /** Asks the agent to stop (chats kept) and waits for its lock; false when it is still running. */
  private async stopAgentForInstall(): Promise<boolean> {
    if ((await this.ctx.lockOf('agent')).state === 'free') return true;
    await this.ctx.askAgentToStop(true).catch(() => false);
    return (
      (await this.waitFor(this.ctx.waits.effectMs, async () =>
        (await this.ctx.lockOf('agent')).state === 'free' ? true : null,
      )) === true
    );
  }

  /** The agent's lock held by a process of `version` (started by the supervisor once starts resumed). */
  private waitRunning(version: string): Promise<number | null> {
    return this.waitFor(this.ctx.waits.onlineMs, async () => {
      const l = await this.ctx.lockOf('agent');
      return l.state === 'held' && l.info.version === version ? l.info.pid : null;
    });
  }

  async rollback(): Promise<RepairResult> {
    const cfg = this.ctx.cfg();
    if (!cfg) return { outcome: 'failed', detail: 'the Guardian has no configuration (guardian.json)' };
    const to = (await this.ctx.rollbackTarget?.()) ?? null;
    if (!to || !existsSync(to.dir)) return { outcome: 'refused', detail: NO_LAST_KNOWN_GOOD };
    const { pkgDir } = packagePaths(cfg.prefix);
    const from = packageVersion(pkgDir);
    if (packageFingerprint(pkgDir) === to.fingerprint)
      return {
        outcome: 'refused',
        detail: `the installed ${to.version} is already the last known good version`,
      };
    // Nothing starts the agent while its files change; the running one is asked to stop (chats kept).
    pauseStarts(this.ctx.home, 10 * 60_000);
    if (!(await this.stopAgentForInstall())) {
      resumeStarts(this.ctx.home);
      return { outcome: 'failed', detail: 'the agent did not stop; nothing was changed' };
    }
    const deps = {
      home: this.ctx.home,
      prefix: cfg.prefix,
      nodePath: cfg.nodePath,
      log: (m: string) => this.ctx.log('info', m),
      waitMs: this.ctx.waits.rollbackMs,
    };
    this.ctx.event?.('rollback-started', { from, to: to.version, why: 'asked from the app' });
    const r = await runRollback(deps, startRollback(deps, from, to));
    if (!r.ok) {
      this.ctx.event?.('rollback-not-done', { reason: r.reason });
      return { outcome: 'failed', detail: `rollback not done: ${r.reason}` };
    }
    this.ctx.onRollback?.({ from: r.from, to: r.version });
    this.ctx.event?.('rolled-back', { from: r.from, to: r.version });
    const detail = `rolled back ${from ? `${from} → ` : 'to '}${r.version}`;
    if (readDesiredState(this.ctx.home).state === 'stopped')
      return { outcome: 'done', detail: `${detail}; Pocket Agent stays stopped, as chosen on this PC` };
    const pid = await this.waitRunning(r.version);
    return {
      outcome: 'done',
      detail:
        pid !== null
          ? `${detail}; running (PID ${pid})`
          : `${detail}; not started yet (the supervisor starts it)`,
    };
  }

  /** reinstall / update: a version from npm, verified against the signed release manifest. */
  async reinstall(type: 'reinstall' | 'update', version: string, apiUrl: string): Promise<RepairResult> {
    const cfg = this.ctx.cfg();
    if (!cfg) return { outcome: 'failed', detail: 'the Guardian has no configuration (guardian.json)' };
    if (!VERSION_RE.test(version))
      return { outcome: 'refused', detail: 'bad params: a version like 3.18.0 is required' };
    const { pkgDir } = packagePaths(cfg.prefix);
    const installed = packageVersion(pkgDir);
    // Never down: only a rollback (to a version this PC verified) goes to an older one.
    if (installed && olderThan(version, installed))
      return {
        outcome: 'refused',
        detail: `${version} is older than the installed ${installed}; only rollback goes back`,
      };
    if (type === 'update' && installed && !olderThan(installed, version))
      return {
        outcome: 'refused',
        detail: `${version} is not newer than the installed ${installed}; use reinstall for the same version`,
      };
    const keys = releaseKeys(this.ctx.home, (m) => this.ctx.log('warn', m));
    if (keys.size === 0) return { outcome: 'refused', detail: NO_RELEASE_KEY };
    const m = await fetchManifest(apiUrl, keys, this.ctx.fetchFn);
    if (!m.ok) return { outcome: 'refused', detail: m.reason };
    const entry = m.manifest.releases.find((r) => r.version === version);
    if (!entry)
      return { outcome: 'refused', detail: `version ${version} is not in the signed release manifest` };
    if (entry.withdrawn === true)
      return { outcome: 'refused', detail: `version ${version} was withdrawn; it is not installed again` };
    if (entry.minFrom && installed && olderThan(installed, entry.minFrom))
      return {
        outcome: 'refused',
        detail: `version ${version} needs at least ${entry.minFrom} installed first (this PC has ${installed})`,
      };
    const registry = this.ctx.npmRegistry ?? cfg.npmRegistry ?? DEFAULT_NPM_REGISTRY;
    const dest = path.join(
      guardianStateDir(this.ctx.home),
      'downloads',
      `pocket-agent-${version}-${this.ctx.now()}.tgz`,
    );
    try {
      this.ctx.log('info', `${type} ${version}: downloading from ${registry}`);
      const d = await downloadVerified({
        registry,
        version,
        integrity: entry.integrity,
        dest,
        fetchFn: this.ctx.fetchFn,
      });
      if (!d.ok) return { outcome: d.retryable ? 'failed' : 'refused', detail: d.reason };
      this.ctx.log(
        'info',
        `${type} ${version}: tarball verified (${Math.round(d.bytes / 1024)} KB), installing`,
      );
      const stopped = { value: false };
      const r = await safeInstallPackage({
        home: this.ctx.home,
        prefix: cfg.prefix,
        nodePath: cfg.nodePath,
        ...(this.ctx.npmCli ? { npmCli: this.ctx.npmCli } : {}),
        spec: dest,
        expectVersion: version,
        npmRegistry: registry,
        log: (msg) => this.ctx.log('info', `${type}: ${msg}`),
        stopAgent: async () => {
          // Asked, never killed: if it stays, nothing is changed.
          if (!(await this.stopAgentForInstall())) throw new Error('the agent did not stop');
          stopped.value = true;
        },
        waitOnline: async (v) =>
          readDesiredState(this.ctx.home).state === 'stopped' || (await this.waitRunning(v)) !== null,
      });
      if (!r.ok) {
        if (r.message === ANOTHER_UPDATE_RUNNING)
          return { outcome: 'failed', detail: 'an update was running' };
        if (stopped.value) this.ctx.onInstallChanged?.();
        return { outcome: 'failed', detail: r.message };
      }
      this.ctx.onInstallChanged?.();
      this.ctx.event?.(type === 'update' ? 'updated' : 'reinstalled', { from: installed, to: r.version });
      const verb = type === 'update' ? 'updated' : 'reinstalled';
      const stoppedOnPurpose = readDesiredState(this.ctx.home).state === 'stopped';
      return {
        outcome: 'done',
        detail: `${verb} ${installed && installed !== r.version ? `${installed} → ` : ''}${r.version}${stoppedOnPurpose ? '; Pocket Agent stays stopped, as chosen on this PC' : ' and it is running'}`,
      };
    } finally {
      rmSync(dest, { force: true });
      rmSync(`${dest}.tmp`, { force: true });
    }
  }

  /**
   * provision-runtime: this Guardian runs on the very Node it would replace, so it never does it
   * (the contract and its checks are shared; the native Guardian carries it out).
   */
  async provisionRuntime(_node: string): Promise<RepairResult> {
    return { outcome: 'refused', detail: NO_RUNTIME_PROVISIONING };
  }

  /** Moves one allow-listed state file aside (`*.broken-<time>`), then restarts. Never anything else. */
  async resetStateFile(file: string): Promise<RepairResult> {
    if (!RESETTABLE_STATE_FILES.includes(file))
      return { outcome: 'refused', detail: 'bad params: not a resettable state file' };
    const full = path.join(this.ctx.home, ...file.split('/'));
    if (!existsSync(full)) return { outcome: 'done', detail: `${file} is not there; nothing to reset` };
    const aside = `${full}.broken-${this.ctx.now()}`;
    renameSync(full, aside);
    this.ctx.event?.('state-file-reset', { file });
    const moved = `${file} moved aside (${path.basename(aside)})`;
    const r = await this.ctx.restart();
    return {
      outcome: r.outcome === 'done' ? 'done' : 'failed',
      detail: `${moved}; ${r.outcome === 'done' ? r.detail : `restart ${r.outcome}: ${r.detail}`}`,
    };
  }

  /**
   * Sets config.json's apiUrl to the API the Guardian itself reaches: its own endpoint, and only
   * when that is a pinned Pocket Agent API host (PINNED_API_HOSTS) or a loopback test API.
   */
  async fixApiUrl(): Promise<RepairResult> {
    const cfg = this.ctx.cfg();
    const endpoint = cfg?.endpoints?.[0];
    if (!endpoint)
      return { outcome: 'refused', detail: 'the Guardian has no API endpoint of its own to set' };
    if (!(isPinnedApiUrl(endpoint) || (isLoopbackUrl(endpoint) && testOverridesAllowed(this.ctx.home))))
      return {
        outcome: 'refused',
        detail: `the Guardian's endpoint ${endpoint.slice(0, 80)} is not a pinned Pocket Agent API host`,
      };
    const file = path.join(this.ctx.home, 'config.json');
    let c: Record<string, unknown>;
    try {
      c = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('not an object');
    } catch {
      return { outcome: 'failed', detail: 'config.json is missing or unreadable (this PC is not paired)' };
    }
    const before = typeof c['apiUrl'] === 'string' ? c['apiUrl'] : null;
    if (before === endpoint)
      return { outcome: 'done', detail: `apiUrl is already ${endpoint}; nothing changed` };
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...c, apiUrl: endpoint }, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    this.ctx.event?.('api-url-fixed', { from: before, to: endpoint });
    const changed = `apiUrl ${before ?? '(none)'} → ${endpoint}`;
    const r = await this.ctx.restart();
    return {
      outcome: r.outcome === 'done' ? 'done' : 'failed',
      detail: `${changed}; ${r.outcome === 'done' ? r.detail : `restart ${r.outcome}: ${r.detail}`}`,
    };
  }
}
