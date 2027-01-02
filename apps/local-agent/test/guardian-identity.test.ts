import {
  GUARDIAN_HEARTBEAT_MS as P_MS,
  GUARDIAN_HEARTBEAT_PATH as P_HB,
  GUARDIAN_KEY_PATH as P_KEY,
  GuardianHeartbeatPayload,
  GuardianHeartbeatRequest,
} from '@pocket-agent/protocol';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureGuardianKey,
  GUARDIAN_HEARTBEAT_MS,
  GUARDIAN_HEARTBEAT_PATH,
  GUARDIAN_KEY_PATH,
  guardianKeyFile,
  guardianKeyRegistered,
  loadGuardianKey,
  registerGuardianKey,
  sendHeartbeat,
  signHeartbeat,
} from '../src/guardian/identity.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
// DPAPI stand-in (the real one is Windows-only and slow): reversible, marks what it wrapped.
const protect = async (plain: string) => `P:${Buffer.from(plain).toString('hex')}`;
const unprotect = async (blob: string) => Buffer.from(blob.slice(2), 'hex').toString();
const health = {
  schema: 1 as const,
  at: new Date().toISOString(),
  guardian: { version: '1.0.0', pid: 1 },
  condition: 'ok',
  desired: { state: 'running' as const },
  agent: { state: 'held' as const, pid: 2, version: '3.17.0' },
  supervisor: { state: 'held' as const, pid: 3 },
  installed: { version: '3.17.0' },
  lastKnownGood: null,
  sessionHosts: 0,
  diskFreeMb: 10,
};

describe("the Guardian's identity", () => {
  it('uses the same paths and pace as the protocol', () => {
    expect([GUARDIAN_HEARTBEAT_PATH, GUARDIAN_KEY_PATH, GUARDIAN_HEARTBEAT_MS]).toEqual([P_HB, P_KEY, P_MS]);
  });

  it('keeps the private key protected (never as plain text on disk) and signs heartbeats the API can verify', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'pa-gid-'));
    dirs.push(home);
    const pub = await ensureGuardianKey(home, protect);
    expect(readFileSync(guardianKeyFile(home), 'utf8')).toMatch(/^P:/);
    expect(await ensureGuardianKey(home, protect)).toBe(pub); // made once
    const key = (await loadGuardianKey(home, unprotect))!;
    const body = signHeartbeat(key, '0190c1a0-0000-7000-8000-000000000009', health);
    expect(GuardianHeartbeatRequest.safeParse(body).success).toBe(true);
    expect(GuardianHeartbeatPayload.safeParse(JSON.parse(body.payload)).success).toBe(true);
    const spki = createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from(body.payload), spki, Buffer.from(body.signature, 'base64'))).toBe(true);
    // Two heartbeats never share a nonce.
    const again = signHeartbeat(key, '0190c1a0-0000-7000-8000-000000000009', health);
    expect(JSON.parse(again.payload).nonce).not.toBe(JSON.parse(body.payload).nonce);
  });

  it('is registered with the device credentials, and only an accepted key counts as registered', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'pa-gid-'));
    dirs.push(home);
    await ensureGuardianKey(home, protect);
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fake = (status: number) =>
      (async (url: URL | string, init?: RequestInit) => {
        seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
        return new Response(null, { status });
      }) as typeof fetch;
    expect(
      (
        await registerGuardianKey({
          home,
          apiUrl: 'https://api.test',
          authorization: 'PocketAgent-Device x:y',
          guardianVersion: '1',
          fetchFn: fake(401),
        })
      ).ok,
    ).toBe(false);
    expect(guardianKeyRegistered(home)).toBe(false);
    expect(
      (
        await registerGuardianKey({
          home,
          apiUrl: 'https://api.test',
          authorization: 'PocketAgent-Device x:y',
          guardianVersion: '1',
          fetchFn: fake(204),
        })
      ).ok,
    ).toBe(true);
    expect(guardianKeyRegistered(home)).toBe(true);
    expect(seen.at(-1)).toEqual({
      url: 'https://api.test/agent/guardian/key',
      auth: 'PocketAgent-Device x:y',
    });
  });

  it('a heartbeat that cannot be sent is "offline", never an error the Guardian acts on', async () => {
    const boom = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await sendHeartbeat('https://api.test', { payload: '{}', signature: 'x' }, boom)).toBe('offline');
    const revoked = (async () =>
      new Response(JSON.stringify({ error: 'device_revoked' }), { status: 401 })) as unknown as typeof fetch;
    expect(await sendHeartbeat('https://api.test', { payload: '{}', signature: 'x' }, revoked)).toBe(
      'revoked',
    );
  });
});

describe('a heartbeat revocation must be proven by the action key (M1)', () => {
  const api = generateKeyPairSync('ed25519');
  const DEV = '0190c1a0-0000-7000-8000-000000000001';
  const body = {
    payload: JSON.stringify({ deviceId: DEV, nonce: 'n0nce-0123456789abcdef', ts: 'x' }),
    signature: 'x',
  };
  const answer = (nonce: string, reason = 'guardian_revoked') =>
    (async () => {
      const statement = JSON.stringify({
        kind: 'revocation',
        deviceId: DEV,
        reason,
        nonce,
        ts: new Date().toISOString(),
      });
      const revocation = {
        statement,
        signature: sign(null, Buffer.from(statement), api.privateKey).toString('base64'),
        keyId: 'k-1',
      };
      return new Response(JSON.stringify({ error: reason, revocation }), { status: 401 });
    }) as unknown as typeof fetch;
  const keys = new Map([['k-1', api.publicKey]]);
  it('signed for this heartbeat: counts; another nonce, another reason or no key pinned for it: does not', async () => {
    expect(await sendHeartbeat('https://api.test', body, answer('n0nce-0123456789abcdef'), keys)).toBe(
      'guardian-revoked',
    );
    expect(await sendHeartbeat('https://api.test', body, answer('other-nonce-000000000'), keys)).toBe(
      'refused',
    );
    const unsigned = (async () =>
      new Response(JSON.stringify({ error: 'device_revoked' }), { status: 401 })) as unknown as typeof fetch;
    expect(await sendHeartbeat('https://api.test', body, unsigned, keys)).toBe('refused');
    const other = new Map([['k-1', generateKeyPairSync('ed25519').publicKey]]);
    expect(await sendHeartbeat('https://api.test', body, answer('n0nce-0123456789abcdef'), other)).toBe(
      'refused',
    );
    // No action key pinned (before G2): the old rule.
    expect(await sendHeartbeat('https://api.test', body, unsigned, new Map())).toBe('revoked');
  });
});

describe('revocation is acted on only when confirmed', () => {
  it('two answers in a row, a minute apart; anything else in between starts over', async () => {
    const { RevocationLatch } = await import('../src/guardian/identity.js');
    const l = new RevocationLatch(60_000);
    expect(l.observe('revoked', 0)).toBeNull();
    expect(l.observe('revoked', 30_000)).toBeNull(); // too soon
    expect(l.observe('offline', 40_000)).toBeNull(); // starts over
    expect(l.observe('revoked', 50_000)).toBeNull();
    expect(l.observe('revoked', 111_000)).toBe('device');
    const g = new RevocationLatch(60_000);
    expect(g.observe('guardian-revoked', 0)).toBeNull();
    expect(g.observe('revoked', 70_000)).toBeNull(); // a different answer: starts over
    expect(g.observe('guardian-revoked', 80_000)).toBeNull();
    expect(g.observe('guardian-revoked', 150_000)).toBe('guardian');
  });
  it('failed sign-ins and outages never count', async () => {
    const { RevocationLatch } = await import('../src/guardian/identity.js');
    const l = new RevocationLatch(60_000);
    for (let i = 0; i < 100; i++)
      expect(l.observe(i % 2 ? 'not-registered' : 'offline', i * 60_000)).toBeNull();
  });
});
