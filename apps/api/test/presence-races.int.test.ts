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

const redisKeyOf = (name: string) => () => redisKey(a.ctx, name);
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

// Heartbeats of a PC that is already known stay in Redis (the database gets one every two minutes).
describe('heartbeats kept out of the database', () => {
  let c: TestApp;
  beforeAll(async () => {
    c = await startTestApp({ sweepIntervalMs: 200, beatSettleMs: 0, env: { REDIS_KEY_PREFIX: prefix } });
  });
  afterAll(async () => c.close());
  const beats = redisKeyOf('pc-beats');
  const row = (id: string) => a.ctx.prisma.device.findUniqueOrThrow({ where: { id } });
  async function online() {
    const d = await paired();
    const conn = connect(c, { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) });
    await conn.opened;
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    return { ...d, conn };
  }
  const beatOnce = async (d: { deviceId: string; conn: { ws: WebSocket } }) => {
    const before = await a.ctx.redis.zscore(beats(), d.deviceId);
    await new Promise((r) => setTimeout(r, 5));
    d.conn.ws.send(hb());
    await waitFor(async () => (await a.ctx.redis.zscore(beats(), d.deviceId)) !== before);
    await new Promise((r) => setTimeout(r, 100));
  };

  it('writes nothing for an ordinary heartbeat, and stores the last one on disconnect', async () => {
    const d = await online();
    const first = (await row(d.deviceId)).lastHeartbeatAt!;
    await beatOnce(d);
    await beatOnce(d);
    expect((await row(d.deviceId)).lastHeartbeatAt).toEqual(first);
    expect(await presence(d.deviceId)).toBe(1);
    const last = Number(await a.ctx.redis.zscore(beats(), d.deviceId));
    d.conn.ws.close();
    await waitFor(async () => (await status(d.deviceId)) === 'Offline');
    expect((await row(d.deviceId)).lastHeartbeatAt!.getTime()).toBe(last);
    expect(await a.ctx.redis.zscore(beats(), d.deviceId)).toBeNull();
  });

  it('goes offline when beats stop without a close (its API instance died), and comes back', async () => {
    const d = await online();
    const last = Date.now() - 50_000;
    await a.ctx.prisma.device.update({
      where: { id: d.deviceId },
      data: { lastHeartbeatAt: new Date(last - 60_000) },
    });
    await a.ctx.redis.zadd(beats(), last, d.deviceId);
    await waitFor(async () => (await status(d.deviceId)) === 'Offline');
    expect((await row(d.deviceId)).lastHeartbeatAt!.getTime()).toBe(last);
    d.conn.ws.send(hb());
    await waitFor(async () => (await status(d.deviceId)) === 'Online');
    d.conn.ws.close();
  });

  it('stays online when Redis is emptied, and keeps working after', async () => {
    const d = await online();
    const w = await watchStatus(d.deviceId);
    // Long since a database write, as in a connection that has been quiet for a while.
    await a.ctx.prisma.device.update({
      where: { id: d.deviceId },
      data: { lastHeartbeatAt: new Date(Date.now() - 100_000) },
    });
    await beatOnce(d);
    // Heartbeats come as often as sweeps, as in production; the first after the loss is a bit late.
    await a.ctx.redis.del(beats());
    await new Promise((r) => setTimeout(r, 400));
    const beating = setInterval(() => d.conn.ws.send(hb()), 200);
    await new Promise((r) => setTimeout(r, 1800)); // at least one sweep by the database
    clearInterval(beating);
    expect(await status(d.deviceId)).toBe('Online');
    await waitFor(async () => Date.now() - (await row(d.deviceId)).lastHeartbeatAt!.getTime() < 10_000);
    expect(w.seen).not.toContain('Offline');
    await w.stop();
    d.conn.ws.close();
  });

  it('a PC removed while the message was missed is closed on its next heartbeat', async () => {
    const d = await online();
    await a.ctx.prisma.device.update({
      where: { id: d.deviceId },
      data: { revokedAt: new Date(), status: 'Revoked' },
    });
    await a.ctx.redis.zrem(beats(), d.deviceId); // what publishRevocation does besides the message
    d.conn.ws.send(hb());
    expect(await d.conn.closed).toBe(WS_CLOSE.REVOKED);
    expect(await presence(d.deviceId)).toBe(0);
    expect(await status(d.deviceId)).toBe('Revoked');
  });
});
