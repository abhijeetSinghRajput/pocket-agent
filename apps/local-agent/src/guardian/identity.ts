import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// Types only: the Guardian bundle stays Node built-ins (the paths are pinned to the protocol by a test).
import type { GuardianHealth, GuardianHeartbeatPayload } from '@pocket-agent/protocol';
import { dpapiProtect, dpapiUnprotect } from '../secret-store.js';
import { guardianStateDir } from './paths.js';

/**
 * The Guardian's own identity (G1b): an Ed25519 key pair made on this PC. The private key is kept
 * with Windows DPAPI (this user on this PC only) and never leaves it; the API knows the public key,
 * registered by the PC with its device credentials. The Guardian never reads the device secret.
 */
const ENTROPY = 'pocket-agent-guardian-key-v1';
export const GUARDIAN_HEARTBEAT_PATH = '/guardian/heartbeat';
export const GUARDIAN_KEY_PATH = '/agent/guardian/key';
export const GUARDIAN_HEARTBEAT_MS = 60_000;
export const guardianKeyFile = (home: string) => path.join(guardianStateDir(home), 'key.dpapi');
export const guardianPublicKeyFile = (home: string) => path.join(guardianStateDir(home), 'key.pub');
/** Present once the API accepted the public key. */
export const guardianRegisteredFile = (home: string) => path.join(guardianStateDir(home), 'key.registered');

function writeAtomic(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** Makes the key pair if there is none; returns the public key (DER SPKI, base64). */
export async function ensureGuardianKey(
  home: string,
  protect: (plain: string, entropy: string) => Promise<string> = dpapiProtect,
): Promise<string> {
  if (existsSync(guardianKeyFile(home)) && existsSync(guardianPublicKeyFile(home)))
    return readFileSync(guardianPublicKeyFile(home), 'utf8').trim();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  writeAtomic(guardianKeyFile(home), await protect(der, ENTROPY));
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  writeAtomic(guardianPublicKeyFile(home), pub);
  rmSync(guardianRegisteredFile(home), { force: true });
  return pub;
}

export async function loadGuardianKey(
  home: string,
  unprotect: (blob: string, entropy: string) => Promise<string> = dpapiUnprotect,
): Promise<KeyObject | null> {
  try {
    const der = await unprotect(readFileSync(guardianKeyFile(home), 'utf8').trim(), ENTROPY);
    return createPrivateKey({ key: Buffer.from(der.trim(), 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    return null;
  }
}

/**
 * Registers the Guardian's public key with the API, using the device credentials (called by the
 * runtime / CLI, which hold them; never by the Guardian). True when the API accepted it.
 */
export async function registerGuardianKey(opts: {
  home: string;
  apiUrl: string;
  authorization: string;
  guardianVersion: string;
  fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; status: number }> {
  const publicKey = readFileSync(guardianPublicKeyFile(opts.home), 'utf8').trim();
  const res = await (opts.fetchFn ?? fetch)(new URL(GUARDIAN_KEY_PATH, opts.apiUrl), {
    method: 'POST',
    headers: { authorization: opts.authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ publicKey, guardianVersion: opts.guardianVersion }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 204)
    writeAtomic(guardianRegisteredFile(opts.home), `${new Date().toISOString()}\n${publicKey}\n`);
  return { ok: res.status === 204, status: res.status };
}

/** Removes the key from the API (guardian off). Best effort. */
export async function unregisterGuardianKey(opts: {
  apiUrl: string;
  authorization: string;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  try {
    const res = await (opts.fetchFn ?? fetch)(new URL(GUARDIAN_KEY_PATH, opts.apiUrl), {
      method: 'DELETE',
      headers: { authorization: opts.authorization },
      signal: AbortSignal.timeout(15_000),
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

/** True when the key on disk is the one the API accepted. */
export function guardianKeyRegistered(home: string): boolean {
  try {
    const reg = readFileSync(guardianRegisteredFile(home), 'utf8').split('\n')[1]?.trim();
    return !!reg && reg === readFileSync(guardianPublicKeyFile(home), 'utf8').trim();
  } catch {
    return false;
  }
}

/** A single-use nonce (24 base64url characters). */
export const newNonce = () => randomBytes(18).toString('base64url');

let lastSignedMs = 0;
/**
 * The time a signed request carries: never the same as or earlier than the previous one from this
 * process (the API keeps the latest time it accepted, so two requests in the same millisecond
 * would otherwise refuse each other).
 */
export function signingTime(now = new Date()): string {
  const ms = Math.max(now.getTime(), lastSignedMs + 1);
  lastSignedMs = ms;
  return new Date(ms).toISOString();
}

/** Signs any payload object (heartbeat, poll, result, diagnostics): its JSON text and signature. */
export function signPayload(key: KeyObject, payload: object): { payload: string; signature: string } {
  const text = JSON.stringify(payload);
  return { payload: text, signature: sign(null, Buffer.from(text, 'utf8'), key).toString('base64') };
}

/** A signed heartbeat: the payload as JSON text, and its signature. */
export function signHeartbeat(key: KeyObject, deviceId: string, health: GuardianHealth, now = new Date()) {
  const payload: GuardianHeartbeatPayload = { deviceId, ts: signingTime(now), nonce: newNonce(), health };
  return signPayload(key, payload);
}

/** Largest JSON body the Guardian reads from any HTTP answer (the release manifest: 256 KB). */
export const MAX_JSON_BODY = 64 * 1024;

/** The body, or undefined when it is larger than `max` (read as a stream: never all of it). */
export async function readBodyCapped(res: Response, max: number): Promise<Buffer | undefined> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > max) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) {
    const b = Buffer.from(await res.arrayBuffer());
    return b.byteLength > max ? undefined : b;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** JSON from a body of at most `max` bytes; undefined when larger or not JSON. Never throws. */
export async function readJsonCapped(res: Response, max = MAX_JSON_BODY): Promise<unknown> {
  try {
    const b = await readBodyCapped(res, max);
    return b === undefined ? undefined : (JSON.parse(b.toString('utf8')) as unknown);
  } catch {
    return undefined;
  }
}

/** What a request the Guardian signed carried, to check a revocation answer against. */
export interface RevocationCheck {
  deviceId: string;
  /** The nonce of the refused request: the API's statement must carry it. */
  nonce: string;
  /** The action keys in effect (actionKeys(home): the pinned ones, test keys on a loopback API). */
  keys: Map<string, KeyObject>;
}

/**
 * The API's signed revocation statement (protocol SignedGuardianRevocation): the exact JSON text
 * {kind:'revocation', deviceId, reason, nonce, ts}, signed by an action key. True only when the
 * signature verifies against `keys` and it is about this PC, this reason and this very request.
 */
export function verifyRevocation(revocation: unknown, reason: string, check: RevocationCheck): boolean {
  const r = revocation as { statement?: unknown; signature?: unknown; keyId?: unknown } | null | undefined;
  if (
    !r ||
    typeof r.statement !== 'string' ||
    r.statement.length > 1024 ||
    typeof r.signature !== 'string' ||
    !/^[A-Za-z0-9+/=]{40,200}$/.test(r.signature) ||
    typeof r.keyId !== 'string'
  )
    return false;
  const key = check.keys.get(r.keyId);
  if (!key) return false;
  try {
    if (!verify(null, Buffer.from(r.statement, 'utf8'), key, Buffer.from(r.signature, 'base64')))
      return false;
    const s = JSON.parse(r.statement) as Record<string, unknown>;
    return (
      s['kind'] === 'revocation' &&
      typeof s['deviceId'] === 'string' &&
      s['deviceId'].toLowerCase() === check.deviceId.toLowerCase() &&
      s['reason'] === reason &&
      s['nonce'] === check.nonce
    );
  } catch {
    return false;
  }
}

/**
 * What a 401 from a Guardian route means. A revocation counts (toward the RevocationLatch) only
 * when the API proves it with a statement signed by a pinned action key for this request. While
 * this Guardian pins no action key (a production build before remote actions go live, when the
 * API has no key to sign with either), the old rule applies: the answer counts, and the latch's
 * two answers a minute apart are the safeguard, so a revoked PC is still stopped. Once a key is
 * pinned, an unsigned or badly signed revocation is ignored ('refused'): a fake API or a man in
 * the middle can't make the Guardian give up. Without `check` (no request to bind to): the old rule.
 */
export async function unauthorizedOutcome(res: Response, check?: RevocationCheck): Promise<HeartbeatOutcome> {
  const body = (await readJsonCapped(res)) as { error?: string; revocation?: unknown } | undefined;
  const err = body?.error;
  if (err !== 'device_revoked' && err !== 'guardian_revoked') return 'not-registered';
  const outcome = err === 'device_revoked' ? 'revoked' : 'guardian-revoked';
  if (!check || check.keys.size === 0) return outcome;
  return verifyRevocation(body?.revocation, err, check) ? outcome : 'refused';
}

/** The deviceId and nonce of a signed `{ payload }` body (for checking the answer to it). */
export function signedRequestOf(
  body: { payload: string },
  keys: Map<string, KeyObject>,
): RevocationCheck | undefined {
  try {
    const p = JSON.parse(body.payload) as { deviceId?: unknown; nonce?: unknown };
    return typeof p.deviceId === 'string' && typeof p.nonce === 'string'
      ? { deviceId: p.deviceId, nonce: p.nonce, keys }
      : undefined;
  } catch {
    return undefined;
  }
}

export type HeartbeatOutcome =
  | 'sent'
  | 'offline'
  | 'not-registered'
  | 'revoked'
  | 'guardian-revoked'
  | 'refused'
  /** 409: the API saw this time or nonce before (a clock that went back, or a key used twice). */
  | 'replayed';

export async function sendHeartbeat(
  apiUrl: string,
  body: { payload: string; signature: string },
  fetchFn: typeof fetch = fetch,
  /** The action keys in effect: a revocation answer counts only when signed by one (see above). */
  actionKeys?: Map<string, KeyObject>,
): Promise<HeartbeatOutcome> {
  try {
    const res = await fetchFn(new URL(GUARDIAN_HEARTBEAT_PATH, apiUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'sent';
    if (res.status === 401)
      return await unauthorizedOutcome(res, actionKeys ? signedRequestOf(body, actionKeys) : undefined);
    if (res.status === 409) return 'replayed';
    return 'refused';
  } catch {
    return 'offline';
  }
}

/**
 * A channel the API keeps refusing as replayed never recovers by itself (this PC's clock went back
 * behind the last time the API accepted from this key, or the key is used from two places). After
 * `limit` such answers in a row the key is reset: the runtime makes and registers a new pair.
 */
export class MutedChannel {
  private count = 0;
  constructor(private readonly limit = 5) {}
  /** True when the key should be reset now (the count starts over). */
  observe(replayed: boolean): boolean {
    this.count = replayed ? this.count + 1 : 0;
    if (this.count < this.limit) return false;
    this.count = 0;
    return true;
  }
}

/** Removes the Guardian's key pair and its registration: the runtime makes and registers a new one. */
export function resetGuardianKey(home: string): void {
  for (const f of [guardianKeyFile(home), guardianPublicKeyFile(home), guardianRegisteredFile(home)])
    rmSync(f, { force: true });
}

/**
 * Acting on a revocation is final, so one answer is not enough: two in a row, at least a minute
 * apart, both to this Guardian's own signed heartbeat (the API says it only to the real key). Any
 * other answer in between (sent, offline, refused) starts over. A network outage or a failed
 * sign-in can therefore never shut anything down.
 */
export class RevocationLatch {
  private first: { kind: 'revoked' | 'guardian-revoked'; at: number } | null = null;
  constructor(private readonly apartMs = 60_000) {}

  observe(outcome: HeartbeatOutcome, now: number): 'device' | 'guardian' | null {
    if (outcome !== 'revoked' && outcome !== 'guardian-revoked') {
      this.first = null;
      return null;
    }
    if (!this.first || this.first.kind !== outcome) {
      this.first = { kind: outcome, at: now };
      return null;
    }
    if (now - this.first.at < this.apartMs) return null;
    return outcome === 'revoked' ? 'device' : 'guardian';
  }
}
