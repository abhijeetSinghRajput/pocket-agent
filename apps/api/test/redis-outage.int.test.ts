// Redis goes away and comes back while a PC and an app are connected.
import { createEvent } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redisKey } from '../src/context.js';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  waitFor,
  wsClient,
  type TestApp,
} from './helpers.js';

/** A Redis that can be cut off: connections pass through here. */
async function cuttable(target: URL) {
  const open = new Set<net.Socket>();
  let up = true;
  const server = net.createServer((client) => {
    if (!up) return client.destroy();
    const redis = net.connect(Number(target.port || 6379), target.hostname);
    for (const [from, to] of [
      [client, redis],
      [redis, client],
    ] as const) {
      open.add(from);
      from.pipe(to);
      from.on('error', () => undefined);
      from.on('close', () => {
        open.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    cut: () => {
      up = false;
      for (const s of open) s.destroy();
    },
    restore: () => (up = true),
    close: () => server.close(),
  };
}

let line: Awaited<ReturnType<typeof cuttable>>;
let t: TestApp;
const users: string[] = [];
beforeAll(async () => {
  line = await cuttable(new URL(process.env['REDIS_URL']!));
  t = await startTestApp({ sweepIntervalMs: 200, env: { REDIS_URL: line.url } });
});
afterAll(async () => {
  line.restore();
  await waitFor(async () => (await t.ctx.redis.ping().catch(() => '')) === 'PONG', 10_000);
  for (const id of users) await deleteUser(t.ctx, id);
  await t.close();
  line.close();
});

describe('while Redis is away', () => {
  it('events are saved and confirmed, nothing runs that cannot be delivered, and all recovers', async () => {
    const u = await createUserWithSession(t.ctx);
    users.push(u.user.id);
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    const tab = wsClient(t.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie));
    await tab.opened;
    const ext = `sess-${randomUUID()}`;
    await agent.send(sessionStarted(ext, { mode: 'managed' }));
    const requestId = `toolu_${randomUUID()}`;
    await agent.send(
      createEvent(
        'agent.permission.requested',
        {
          toolUseId: requestId,
          toolName: 'Bash',
          input: '{}',
          requestId,
          awaitingRemote: true,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        { sessionId: ext },
      ),
    );
    const approval = await t.ctx.prisma.approval.findFirstOrThrow({ where: { requestId } });
    const chat = approval.sessionId;
    const decide = () =>
      t.app.inject({
        method: 'POST',
        url: `/approvals/${approval.id}/decision`,
        headers: browser(u.cookie),
        payload: { decision: 'allow' },
      });
    const deviceStatus = async () =>
      (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: d.deviceId } })).status;

    line.cut();
    await waitFor(async () => (await t.ctx.redis.ping().catch(() => 'down')) === 'down');

    // The PC's link does not depend on Redis: events are stored, in order, and confirmed.
    const events = Array.from({ length: 12 }, (_, i) =>
      createEvent('agent.output', { role: 'assistant', text: `while away ${i}` }, { sessionId: ext }),
    );
    for (const e of events) agent.sendRaw(e);
    for (const e of events)
      await agent.next((m) => (m['payload'] as { ackEventId?: string })?.ackEventId === e.eventId);
    const rows = await t.ctx.prisma.agentEvent.findMany({
      where: { sessionId: chat, eventType: 'agent.output' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(rows.map((r) => r.eventId)).toEqual(events.map((e) => e.eventId));
    // Its heartbeats keep it online by the database alone.
    await agent.send(createEvent('device.heartbeat', { activeSessions: 1 }));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await deviceStatus()).toBe('Online');
    // A decision that could not reach the PC is refused, not half taken.
    expect((await decide()).statusCode).toBeGreaterThanOrEqual(400);
    expect(await t.ctx.prisma.approval.findUniqueOrThrow({ where: { id: approval.id } })).toMatchObject({
      status: 'Pending',
      decision: null,
    });

    line.restore();
    await tab.next((m) => m['resync'] === true, 15_000);
    // That was the subscriber's connection; the one for commands comes back by itself, too.
    await waitFor(async () => (await t.ctx.redis.ping().catch(() => '')) === 'PONG', 10_000);
    await agent.send(createEvent('device.heartbeat', { activeSessions: 1 }));
    expect(await t.ctx.redis.exists(redisKey(t.ctx, 'presence', d.deviceId))).toBe(1);
    expect((await decide()).statusCode).toBe(200);
    const frame = await agent.next((m) => m['eventType'] === 'approval.decision');
    expect(frame['payload']).toMatchObject({ requestId, decision: 'allow' });
    const after = createEvent('agent.output', { role: 'assistant', text: 'back' }, { sessionId: ext });
    await agent.send(after);
    await tab.next((m) => (m['payload'] as { eventType?: string })?.eventType === 'agent.output');
    expect(await deviceStatus()).toBe('Online');
    agent.ws.close();
    tab.ws.close();
  });
});
