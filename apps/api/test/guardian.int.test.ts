import { deviceAuthHeader, GuardianView } from '@pocket-agent/protocol';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browser, createUserWithSession, pairDevice, startTestApp, type TestApp } from './helpers.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  await t.close();
});

const health = (over: Record<string, unknown> = {}) => ({
  schema: 1,
  at: new Date().toISOString(),
  guardian: { version: '1.0.0', pid: 42 },
  condition: 'ok',
  desired: { state: 'running' },
  agent: { state: 'held', pid: 7, version: '3.17.0' },
  supervisor: { state: 'held', pid: 8 },
  installed: { version: '3.17.0' },
  lastKnownGood: { version: '3.17.0', at: new Date().toISOString() },
  sessionHosts: 2,
  diskFreeMb: 1024,
  ...over,
});

function guardianKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
}
function heartbeat(
  deviceId: string,
  key: KeyObject,
  over: { ts?: string; nonce?: string; health?: unknown } = {},
) {
  const payload = JSON.stringify({
    deviceId,
    ts: over.ts ?? new Date().toISOString(),
    nonce: over.nonce ?? randomBytes(16).toString('base64url'),
    health: over.health ?? health(),
  });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
}
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: 'POST', url, payload: payload as object, headers });

async function pcWithGuardian() {
  const u = await createUserWithSession(t.ctx);
  const d = await pairDevice(t, u.cookie);
  const k = guardianKey();
  const reg = await post(
    '/agent/guardian/key',
    { publicKey: k.publicKey, guardianVersion: '1.0.0' },
    {
      authorization: deviceAuthHeader(d.deviceId, d.deviceSecret),
    },
  );
  expect(reg.statusCode).toBe(204);
  const view = async () =>
    GuardianView.parse(
      (
        await t.app.inject({
          method: 'GET',
          url: `/devices/${d.deviceId}/guardian`,
          headers: browser(u.cookie),
        })
      ).json().guardian,
    );
  return { u, d, k, view };
}

describe('the Guardian channel (read-only, G1b)', () => {
  it('a PC registers its Guardian key with its device credentials; signed heartbeats show in the app', async () => {
    const p = await pcWithGuardian();
    expect(await p.view()).toMatchObject({ enabled: true, reachable: false, health: null });
    const r = await post('/guardian/heartbeat', heartbeat(p.d.deviceId, p.k.privateKey));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, nextInMs: 60_000 });
    const v = await p.view();
    expect(v).toMatchObject({
      enabled: true,
      reachable: true,
      version: '1.0.0',
      health: { condition: 'ok', sessionHosts: 2 },
    });
  });

  it('the key can only be registered with device credentials', async () => {
    const u = await createUserWithSession(t.ctx);
    const d = await pairDevice(t, u.cookie);
    const k = guardianKey();
    expect(
      (await post('/agent/guardian/key', { publicKey: k.publicKey, guardianVersion: '1' })).statusCode,
    ).toBe(401);
    expect(
      (await post('/agent/guardian/key', { publicKey: k.publicKey, guardianVersion: '1' }, browser(u.cookie)))
        .statusCode,
    ).toBe(401);
    // Not an Ed25519 key.
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ec = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    expect(
      (
        await post(
          '/agent/guardian/key',
          { publicKey: ec, guardianVersion: '1' },
          { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) },
        )
      ).statusCode,
    ).toBe(400);
  });

  it('refuses forged, replayed, stale and misdirected heartbeats', async () => {
    const p = await pcWithGuardian();
    const other = guardianKey();
    // Signed with another key.
    expect((await post('/guardian/heartbeat', heartbeat(p.d.deviceId, other.privateKey))).statusCode).toBe(
      401,
    );
    // Payload changed after signing.
    const good = heartbeat(p.d.deviceId, p.k.privateKey);
    const tampered = { ...good, payload: good.payload.replace('"ok"', '"crash-loop"') };
    expect((await post('/guardian/heartbeat', tampered)).statusCode).toBe(401);
    // The same heartbeat twice.
    expect((await post('/guardian/heartbeat', good)).statusCode).toBe(200);
    expect((await post('/guardian/heartbeat', good)).statusCode).toBe(409);
    // Dated far from now.
    const old = heartbeat(p.d.deviceId, p.k.privateKey, {
      ts: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    expect((await post('/guardian/heartbeat', old)).statusCode).toBe(400);
    // Another PC's Guardian claiming this device.
    const q = await pcWithGuardian();
    expect((await post('/guardian/heartbeat', heartbeat(p.d.deviceId, q.k.privateKey))).statusCode).toBe(401);
    // Health that isn't health.
    expect(
      (
        await post(
          '/guardian/heartbeat',
          heartbeat(p.d.deviceId, p.k.privateKey, { health: { condition: 'ok' } }),
        )
      ).statusCode,
    ).toBe(400);
  });

  it('a revoked PC: heartbeats refused; only its owner sees its Guardian', async () => {
    const p = await pcWithGuardian();
    await t.ctx.prisma.device.update({ where: { id: p.d.deviceId }, data: { revokedAt: new Date() } });
    const r = await post('/guardian/heartbeat', heartbeat(p.d.deviceId, p.k.privateKey));
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'device_revoked' });
    const stranger = await createUserWithSession(t.ctx);
    const res = await t.app.inject({
      method: 'GET',
      url: `/devices/${p.d.deviceId}/guardian`,
      headers: browser(stranger.cookie),
    });
    expect(res.statusCode).toBe(404);
  });

  it('removing the key turns the channel off', async () => {
    const p = await pcWithGuardian();
    const del = await t.app.inject({
      method: 'DELETE',
      url: '/agent/guardian/key',
      headers: { authorization: deviceAuthHeader(p.d.deviceId, p.d.deviceSecret) },
    });
    expect(del.statusCode).toBe(204);
    expect((await post('/guardian/heartbeat', heartbeat(p.d.deviceId, p.k.privateKey))).statusCode).toBe(401);
    expect(await p.view()).toMatchObject({ enabled: false, reachable: false });
  });
});

describe('replay protection holds across API instances and a lost nonce store', () => {
  it('a heartbeat accepted by one instance is refused by another, and after Redis lost its nonces', async () => {
    const second = await startTestApp(); // same database and Redis, its own process state
    try {
      const p = await pcWithGuardian();
      const hb = heartbeat(p.d.deviceId, p.k.privateKey);
      expect((await post('/guardian/heartbeat', hb)).statusCode).toBe(200);
      const other = await second.app.inject({ method: 'POST', url: '/guardian/heartbeat', payload: hb });
      expect(other.statusCode).toBe(409);
      // The nonce store is wiped (Redis restarted / flushed): the heartbeat is still not newer.
      for (const app of [t, second]) {
        const keys = await app.ctx.redis.keys(`${app.ctx.env.REDIS_KEY_PREFIX}guardian-nonce*`);
        if (keys.length) await app.ctx.redis.del(...keys);
      }
      expect((await post('/guardian/heartbeat', hb)).statusCode).toBe(409);
      // An older one, signed now, is refused too (time only moves forward per Guardian).
      const older = heartbeat(p.d.deviceId, p.k.privateKey, {
        ts: new Date(Date.now() - 60_000).toISOString(),
      });
      expect((await post('/guardian/heartbeat', older)).statusCode).toBe(409);
      // A newer one goes through on either instance.
      const next = heartbeat(p.d.deviceId, p.k.privateKey, {
        ts: new Date(Date.now() + 1_000).toISOString(),
      });
      expect(
        (await second.app.inject({ method: 'POST', url: '/guardian/heartbeat', payload: next })).statusCode,
      ).toBe(200);
    } finally {
      await second.close();
    }
  });
});

describe('the owner turns the Guardian off from the app', () => {
  it('only its own Guardian is told; the PC cannot register a key again until the owner allows it', async () => {
    const p = await pcWithGuardian();
    const revoke = await t.app.inject({
      method: 'POST',
      url: `/devices/${p.d.deviceId}/guardian/revoke`,
      headers: browser(p.u.cookie),
    });
    expect(revoke.statusCode).toBe(204);
    const told = await post('/guardian/heartbeat', heartbeat(p.d.deviceId, p.k.privateKey));
    expect(told.statusCode).toBe(401);
    expect(told.json()).toMatchObject({ error: 'guardian_revoked' });
    // Someone else's signature learns nothing.
    const stranger = await post('/guardian/heartbeat', heartbeat(p.d.deviceId, guardianKey().privateKey));
    expect(stranger.json()).toMatchObject({ error: 'unauthorized' });
    // The PC (its runtime, with the device credentials) cannot turn it back on.
    const again = await post(
      '/agent/guardian/key',
      { publicKey: guardianKey().publicKey, guardianVersion: '1' },
      {
        authorization: deviceAuthHeader(p.d.deviceId, p.d.deviceSecret),
      },
    );
    expect(again.statusCode).toBe(403);
    expect(again.json()).toMatchObject({ error: 'guardian_revoked' });
    expect(await p.view()).toMatchObject({ status: 'revoked', enabled: false });
    // Until the owner allows it.
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: `/devices/${p.d.deviceId}/guardian/allow`,
          headers: browser(p.u.cookie),
        })
      ).statusCode,
    ).toBe(204);
    const k2 = guardianKey();
    expect(
      (
        await post(
          '/agent/guardian/key',
          { publicKey: k2.publicKey, guardianVersion: '1' },
          { authorization: deviceAuthHeader(p.d.deviceId, p.d.deviceSecret) },
        )
      ).statusCode,
    ).toBe(204);
    expect((await post('/guardian/heartbeat', heartbeat(p.d.deviceId, k2.privateKey))).statusCode).toBe(200);
  });
  it('another user cannot turn it off', async () => {
    const p = await pcWithGuardian();
    const other = await createUserWithSession(t.ctx);
    const r = await t.app.inject({
      method: 'POST',
      url: `/devices/${p.d.deviceId}/guardian/revoke`,
      headers: browser(other.cookie),
    });
    expect(r.statusCode).toBe(404);
  });
});

describe('Guardian presence, separate from the runtime', () => {
  it('never-seen, reachable, then stale; the runtime has its own presence', async () => {
    const p = await pcWithGuardian();
    expect(await p.view()).toMatchObject({ status: 'never-seen', runtime: { online: false } });
    expect((await post('/guardian/heartbeat', heartbeat(p.d.deviceId, p.k.privateKey))).statusCode).toBe(200);
    expect(await p.view()).toMatchObject({ status: 'reachable', runtime: { online: false } });
    await t.ctx.prisma.device.update({
      where: { id: p.d.deviceId },
      data: { guardianSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    const v = await p.view();
    expect(v.status).toBe('stale');
    expect(v.seenAt).not.toBeNull();
  });
  it('a removed PC shows as such', async () => {
    const p = await pcWithGuardian();
    await t.ctx.prisma.device.update({ where: { id: p.d.deviceId }, data: { revokedAt: new Date() } });
    expect(await p.view()).toMatchObject({ status: 'device-revoked' });
  });
});
