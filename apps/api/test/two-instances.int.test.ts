// Two API instances on one database and Redis (a deploy overlaps them; caches live in each).
import { createEvent } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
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

let a: TestApp;
let b: TestApp;
let u: Awaited<ReturnType<typeof createUserWithSession>>;
let d: Awaited<ReturnType<typeof pairDevice>>;
beforeAll(async () => {
  const opts = {
    chatProjectionShadowEnabled: true,
    chatProjectionIncrementalEnabled: true,
    env: {
      CHAT_PROJECTED_HISTORY_WEB: 'true',
      REDIS_KEY_PREFIX: `pocket-agent-test:${randomUUID()}:`,
      WS_COMPRESSION_ENABLED: 'true',
    },
  };
  [a, b] = await Promise.all([startTestApp(opts), startTestApp(opts)]);
  u = await createUserWithSession(a.ctx);
  d = await pairDevice(a, u.cookie);
});
afterAll(async () => {
  await deleteUser(a.ctx, u.user.id);
  await Promise.all([a.close(), b.close()]);
});

const say = (ext: string, text: string) =>
  createEvent('agent.output', { role: 'assistant', text }, { sessionId: ext });
const idOf = async (ext: string) =>
  (await a.ctx.prisma.agentSession.findFirstOrThrow({ where: { externalSessionId: ext } })).id;
const read = async (t: TestApp, id: string) =>
  (await t.app.inject({ url: `/sessions/${id}/messages`, headers: { cookie: u.cookie } })).json() as {
    status: string;
    messages: Array<{ text: string }>;
  };

it('history written through one is complete when read through either, also at the same moment', async () => {
  const agent = await connectAgent(a, d);
  const ext = `sess-${randomUUID()}`;
  await agent.send(sessionStarted(ext));
  await agent.send(say(ext, 'start'));
  const id = await idOf(ext);
  await waitFor(async () => (await read(b, id)).status === 'ready', 10_000);
  const expected = ['start'];
  for (let round = 0; round < 4; round++) {
    const batch = Array.from({ length: 6 }, (_, i) => `${round}.${i}`);
    for (const x of batch.slice(0, 5)) agent.sendRaw(say(ext, x));
    await agent.send(say(ext, batch[5]!));
    expected.push(...batch);
    for (const page of await Promise.all([read(a, id), read(b, id), read(b, id)])) {
      expect(page.status).toBe('ready');
      expect(page.messages.map((m) => m.text).sort()).toEqual([...expected].sort());
    }
  }
  agent.ws.close();
});

it('a PC that moves to the other instance goes on in order, and apps on both hear it (compressed)', async () => {
  const taps = [a, b].map((t) => wsClient(t.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie)));
  await Promise.all(taps.map((t) => t.opened));
  expect(taps.map((t) => t.ws.extensions)).toEqual(['permessage-deflate', 'permessage-deflate']);
  const ext = `sess-${randomUUID()}`;
  const first = await connectAgent(a, d);
  await first.send(sessionStarted(ext));
  const id = await idOf(ext);
  const sent: string[] = [];
  for (let i = 0; i < 10; i++) {
    const e = say(ext, `a${i}`);
    sent.push(e.eventId);
    await first.send(e);
  }
  // It connects to B while A still holds the old connection, and resends its last event.
  const second = await connectAgent(b, d);
  await second.send({ ...say(ext, 'a9'), eventId: sent.at(-1)! });
  for (let i = 0; i < 10; i++) {
    const e = say(ext, `b${i}`);
    sent.push(e.eventId);
    second.sendRaw(e);
  }
  const rows = () =>
    a.ctx.prisma.agentEvent.findMany({ where: { sessionId: id }, orderBy: { chatSequence: 'asc' } });
  await waitFor(async () => (await rows()).length === 21);
  expect((await rows()).slice(1).map((r) => r.eventId)).toEqual(sent);
  expect((await rows()).map((r) => Number(r.chatSequence))).toEqual(sent.map((_, i) => i + 1).concat(21));
  for (const tap of taps) {
    const heard = () =>
      tap.inbox.filter((m) => m['sessionId'] === id && m['eventType'] === 'agent.event.created').length;
    await waitFor(async () => heard() === 21);
  }
  taps.forEach((t) => t.ws.close());
  first.ws.close();
  second.ws.close();
});

it('a chat renamed through the other instance is never taken for a repeat of an old name for good', async () => {
  const names = (name: string) => ({ metadata: { name, entrypoint: 'cli' } });
  const ext = `sess-${randomUUID()}`;
  const onA = await connectAgent(a, d);
  await onA.send(sessionStarted(ext, names('Old')));
  const id = await idOf(ext);
  const onB = await connectAgent(b, d);
  await onB.send(sessionStarted(ext, names('New')));
  const again = await connectAgent(a, d);
  await again.send(sessionStarted(ext, names('Old')));
  // Whether or not it was told as news, the stored name is the last one announced.
  const row = await a.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id } });
  expect(row.metadata).toMatchObject({ name: 'Old' });
  [onA, onB, again].forEach((x) => x.ws.close());
});
