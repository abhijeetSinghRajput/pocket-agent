// GET /sessions/:id/events?after= (only what a client does not have yet) and answers that did not change.
import { createEvent, EventPage } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  type TestApp,
} from './helpers.js';

let t: TestApp;
let u: Awaited<ReturnType<typeof createUserWithSession>>;
let other: Awaited<ReturnType<typeof createUserWithSession>>;
let agent: Awaited<ReturnType<typeof connectAgent>>;
beforeAll(async () => {
  t = await startTestApp({ chatProjectionShadowEnabled: true, chatProjectionIncrementalEnabled: true });
  u = await createUserWithSession(t.ctx);
  other = await createUserWithSession(t.ctx);
  agent = await connectAgent(t, await pairDevice(t, u.cookie));
});
afterAll(async () => {
  agent.ws.close();
  await deleteUser(t.ctx, u.user.id);
  await deleteUser(t.ctx, other.user.id);
  await t.close();
});

const get = (url: string, cookie = u.cookie, headers = {}) =>
  t.app.inject({ url, headers: { cookie, ...headers } });
const chat = async () => {
  const ext = `sess-${randomUUID()}`;
  await agent.send(sessionStarted(ext));
  const { id } = await t.ctx.prisma.agentSession.findFirstOrThrow({ where: { externalSessionId: ext } });
  return { ext, id };
};
const said = (ext: string, text: string, at?: Date) => {
  const e = createEvent('agent.output', { role: 'assistant', text }, { sessionId: ext });
  return agent.send(at ? { ...e, timestamp: at.toISOString() } : e);
};
const page = async (url: string) => EventPage.parse((await get(url)).json());
const texts = (p: EventPage) => p.events.map((e) => e.payload['text']);

it('gives what a client lacks, oldest first, page by page', async () => {
  const c = await chat();
  await said(c.ext, 'one');
  const have = (await page(`/sessions/${c.id}/events`)).events[0]!.id;
  expect(await page(`/sessions/${c.id}/events?after=${have}`)).toEqual({ events: [], nextCursor: null });
  for (const x of ['two', 'three', 'four']) await said(c.ext, x);
  const first = await page(`/sessions/${c.id}/events?after=${have}&limit=2`);
  expect(texts(first)).toEqual(['two', 'three']);
  const rest = await page(`/sessions/${c.id}/events?after=${first.nextCursor}&limit=2`);
  expect(texts(rest)).toEqual(['four']);
  expect(rest.nextCursor).toBeNull();
});

it('includes an event that reached the server late, with an earlier time', async () => {
  const c = await chat();
  await said(c.ext, 'now');
  const have = (await page(`/sessions/${c.id}/events`)).events[0]!.id;
  await said(c.ext, 'from when the PC was offline', new Date(Date.now() - 3_600_000));
  expect(texts(await page(`/sessions/${c.id}/events?after=${have}`))).toEqual([
    'from when the PC was offline',
  ]);
});

it('tells the client to start afresh when it cannot say what is new; never shows another chat', async () => {
  const [a, b] = [await chat(), await chat()];
  await said(a.ext, 'a');
  const inA = (await page(`/sessions/${a.id}/events`)).events[0]!.id;
  expect((await get(`/sessions/${a.id}/events?after=${randomUUID()}`)).statusCode).toBe(410);
  expect((await get(`/sessions/${b.id}/events?after=${inA}`)).statusCode).toBe(410);
  // Saved before events had a place in the chat.
  await t.ctx.prisma.agentEvent.update({ where: { id: inA }, data: { chatSequence: null } });
  expect((await get(`/sessions/${a.id}/events?after=${inA}`)).statusCode).toBe(410);
  expect((await get(`/sessions/${a.id}/events?after=${inA}&before=${inA}`)).statusCode).toBe(400);
  expect((await get(`/sessions/${a.id}/events?after=${inA}`, other.cookie)).statusCode).toBe(404);
});

it('answers 304 only while nothing changed, and never to someone else', async () => {
  const c = await chat();
  await said(c.ext, 'x'.repeat(3000));
  const url = `/sessions/${c.id}/events`;
  const etag = String((await get(url)).headers.etag);
  const ask = (cookie = u.cookie) => get(url, cookie, { 'if-none-match': etag });
  expect((await ask()).statusCode).toBe(304);
  expect((await ask(other.cookie)).statusCode).toBe(404);
  expect((await ask('')).statusCode).toBe(401);
  await said(c.ext, 'more');
  const changed = await ask();
  expect(changed.statusCode).toBe(200);
  expect(texts(EventPage.parse(changed.json()))[0]).toBe('more');
});
