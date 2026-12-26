// Presence races that left a connected PC shown Offline (P0 reliability):
// - a heartbeat that brings an Offline device back must tell the apps (they don't poll while live);
// - a stale connection closing late must not mark offline a device that has a newer connection,
//   on the same instance or on another one (deploy overlap);
// - heartbeats are handled even while a slow frame is being processed.
import { createEvent, deviceAuthHeader, WS_CLOSE } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CHANNELS } from '../src/realtime/bus.js';
import { redisKey } from '../src/context.js';
import { createUserWithSession, deleteUser, pairDevice, startTestApp, type TestApp } from './helpers.js';

const prefix = `pocket-agent-test:${randomUUID()}:`;
let a: TestApp;
let b: TestApp;
const users: string[] = [];
beforeAll(async () => {
  // Two API instances sharing the database and Redis, like old and new during a deploy.
  a = await startTestApp({ sweepIntervalMs: 200, env: { REDIS_KEY_PREFIX: prefix } });
  b = await startTestApp({ sweepIntervalMs: 200, env: { REDIS_KEY_PREFIX: prefix } });
});
afterAll(async () => {
  for (const id of users) await deleteUser(a.ctx, id);
  await b.close();
  await a.close();
});

async function paired() {
  const u = await createUserWithSession(a.ctx);
  users.push(u.user.id);
  return { ...u, ...(await pairDevice(a, u.cookie)) };
}

function connect(t: TestApp, headers: Record<string, string>) {
  const ws = new WebSocket(t.wsUrl, { headers });
  const opened = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const closed = new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
  return { ws, opened, closed };
}

const waitFor = async (check: () => Promise<boolean> | boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const status = async (id: string) => (await a.ctx.prisma.device.findUniqueOrThrow({ where: { id } })).status;
const presence = (id: string) => a.ctx.redis.exists(redisKey(a.ctx, 'presence', id));

/** Status changes the apps are told about, for one device. */
async function watchStatus(deviceId: string) {
  const sub = a.ctx.redis.duplicate({ lazyConnect: true });
  await sub.connect();
  await sub.subscribe(redisKey(a.ctx, CHANNELS.userEvents));
  const seen: string[] = [];
  sub.on('message', (_c, raw: string) => {
    const { event } = JSON.parse(raw) as {
      event: { eventType: string; deviceId?: string; payload: { status: string } };
    };
    if (event.eventType === 'device.status.changed' && event.deviceId === deviceId)
      seen.push(event.payload.status);
  });
  return { seen, stop: () => sub.quit() };
}

const hb = () => JSON.stringify(createEvent('device.heartbeat', { activeSessions: 0 }));

describe('presence races', () => {
  it('a heartbeat that revives an Offline device tells the apps', async () => {
    const d = await paired();
    const c = connect(a, { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) });
    await c.opened;
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    const w = await watchStatus(d.deviceId);
    // Something (the sweeper after a stall, a stale close) marked it Offline while it is connected.
    await a.ctx.prisma.device.update({ where: { id: d.deviceId }, data: { status: 'Offline' } });
    c.ws.send(hb());
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    await waitFor(() => w.seen.includes('Online'));
    // An ordinary heartbeat of an Online device announces nothing.
    const before = w.seen.length;
    c.ws.send(hb());
    await new Promise((r) => setTimeout(r, 300));
    expect(w.seen.length).toBe(before);
    await w.stop();
    c.ws.close();
  });

  it('the old connection closing after the new one connected (same instance) keeps the device online', async () => {
    const d = await paired();
    const headers = { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) };
    const first = connect(a, headers);
    await first.opened;
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    const second = connect(a, headers);
    await second.opened;
    expect(await first.closed).toBe(WS_CLOSE.REPLACED);
    second.ws.send(hb());
    await new Promise((r) => setTimeout(r, 500));
    expect(await status(d.deviceId)).toBe('Online');
    expect(await presence(d.deviceId)).toBe(1);
    second.ws.close();
    await waitFor(async () => (await status(d.deviceId)) === 'Offline');
  });

  it('a stale connection on another instance closing late does not mark the device offline', async () => {
    const d = await paired();
    const headers = { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) };
    const old = connect(a, headers); // the instance being replaced by a deploy
    await old.opened;
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    const fresh = connect(b, headers); // the PC reconnected to the new instance
    await fresh.opened;
    fresh.ws.send(hb());
    await waitFor(async () => (await presence(d.deviceId)) === 1);
    const w = await watchStatus(d.deviceId);
    // Instance A only now notices its (stale) socket is gone.
    old.ws.terminate();
    await new Promise((r) => setTimeout(r, 800));
    expect(await status(d.deviceId)).toBe('Online');
    expect(await presence(d.deviceId)).toBe(1);
    expect(w.seen).not.toContain('Offline');
    await w.stop();
    // When the live connection goes, the device does go offline.
    fresh.ws.close();
    await waitFor(async () => (await status(d.deviceId)) === 'Offline');
  });

  it('still goes offline when the only connection drops', async () => {
    const d = await paired();
    const c = connect(a, { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) });
    await c.opened;
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    c.ws.terminate();
    await waitFor(async () => (await status(d.deviceId)) === 'Offline');
    expect(await presence(d.deviceId)).toBe(0);
  });
});
