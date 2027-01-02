// Events that arrive together are saved together; announcements that say nothing new are not stored.
import { createEvent, type AgentToBackend, type BackendToWeb } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatProjectionCaughtUp, replayNextChatProjection } from '../src/jobs/chat-projection.js';
import {
  ingestSessionEvent,
  ingestSessionEvents,
  isSessionEvent,
  savesTogether,
} from '../src/sessions/ingest.js';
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

let t: TestApp;
let u: Awaited<ReturnType<typeof createUserWithSession>>;
let d: Awaited<ReturnType<typeof pairDevice>>;
let agent: Awaited<ReturnType<typeof connectAgent>>;
beforeAll(async () => {
  t = await startTestApp({
    chatProjectionShadowEnabled: true,
    chatProjectionIncrementalEnabled: true,
    env: { CHAT_PROJECTED_HISTORY_WEB: 'true' },
  });
  u = await createUserWithSession(t.ctx);
  d = await pairDevice(t, u.cookie);
});
afterAll(async () => {
  await deleteUser(t.ctx, u.user.id);
  await t.close();
});
beforeEach(async () => {
  agent = await connectAgent(t, d);
});
afterEach(() => {
  vi.restoreAllMocks();
  agent.ws.close();
});

const chat = async (over: Record<string, unknown> = {}) => {
  const ext = `sess-${randomUUID()}`;
  await agent.send(sessionStarted(ext, over));
  const row = await t.ctx.prisma.agentSession.findFirstOrThrow({ where: { externalSessionId: ext } });
  return { ext, id: row.id };
};
const tool = (ext: string, i: number, done = false) =>
  createEvent(
    done ? 'agent.tool.completed' : 'agent.tool.started',
    {
      toolUseId: `${ext}-${i}`,
      toolName: 'Bash',
      input: `{"command":"step ${i}"}`,
      ...(done ? { output: 'ok' } : {}),
    } as never,
    { sessionId: ext },
  );
const usage = (ext: string) =>
  createEvent('agent.turn.usage', { inputTokens: 100, outputTokens: 7 }, { sessionId: ext });
const status = (ext: string, s: 'Running' | 'WaitingForInput') =>
  createEvent('agent.session.updated', { externalSessionId: ext, status: s }, { sessionId: ext });
const acked = (e: { eventId: string }) =>
  agent.next((m) => (m['payload'] as { ackEventId?: string } | undefined)?.ackEventId === e.eventId);
const stored = (id: string) =>
  t.ctx.prisma.agentEvent.findMany({ where: { sessionId: id }, orderBy: { chatSequence: 'asc' } });
const row = (id: string) => t.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id } });
const device = () => ({ id: d.deviceId, userId: u.user.id });

describe('events that arrive together', () => {
  it('are saved in one go, in order, each confirmed and announced', async () => {
    const c = await chat();
    const tab = wsClient(t.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie));
    await tab.opened;
    const saves = vi.spyOn(t.ctx.prisma, '$transaction');
    const sent = [
      tool(c.ext, 1),
      tool(c.ext, 1, true),
      usage(c.ext),
      usage(c.ext),
      status(c.ext, 'WaitingForInput'),
    ];
    for (const e of sent) agent.sendRaw(e);
    for (const e of sent) await acked(e);
    expect(saves.mock.calls.length).toBeLessThan(sent.length);

    const rows = (await stored(c.id)).slice(1);
    expect(rows.map((r) => r.eventId)).toEqual(sent.map((e) => e.eventId));
    // One place each, without gaps; ids and times in the same order (both order the chat).
    expect(rows.map((r) => Number(r.chatSequence))).toEqual([2, 3, 4, 5, 6]);
    expect([...rows].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(rows);
    const work = await t.ctx.prisma.chatProjectionWork.findUniqueOrThrow({ where: { sessionId: c.id } });
    expect(Number(work.revision)).toBe(6);
    expect(await row(c.id)).toMatchObject({
      status: 'WaitingForInput',
      inputTokens: 200n,
      outputTokens: 14n,
    });
    for (const r of rows)
      await tab.next((m) => (m['payload'] as { agentEventId?: string })?.agentEventId === r.id);
    // Working, then waiting again: apps hear of both.
    const heard = () => tab.inbox.filter((m) => m['eventType'] === 'agent.status.changed');
    await waitFor(async () => heard().length === 2);
    expect(heard().map((m) => (m['payload'] as { status: string }).status)).toEqual([
      'Running',
      'WaitingForInput',
    ]);
    tab.ws.close();
  });

  it('end up exactly as if each had been saved alone', async () => {
    const [a, b] = [await chat(), await chat()];
    const script = (ext: string) => [
      status(ext, 'Running'),
      ...[1, 2, 3].flatMap((i) => [tool(ext, i), tool(ext, i, true)]),
      createEvent('agent.output', { role: 'assistant', text: 'Done' }, { sessionId: ext }),
      usage(ext),
      status(ext, 'WaitingForInput'),
    ];
    const one = (script(a.ext) as AgentToBackend[]).filter(isSessionEvent);
    const all = (script(b.ext) as AgentToBackend[]).filter(isSessionEvent);
    const alone: BackendToWeb[] = [];
    for (const e of one) alone.push(...(await ingestSessionEvent(t.ctx, device(), e)));
    const together = await ingestSessionEvents(t.ctx, device(), all);
    const say = (list: typeof alone) =>
      list.map((n) => [
        n.eventType,
        'status' in n.payload ? n.payload.status : (n.payload as { eventType?: string }).eventType,
      ]);
    expect(say(together)).toEqual(say(alone));
    const shape = async (id: string) =>
      (await stored(id)).map((e) => [
        e.eventType,
        Number(e.chatSequence),
        (e.payload as { output?: string }).output,
      ]);
    expect(await shape(b.id)).toEqual(await shape(a.id));
    const { id: _a, externalSessionId: _b, startedAt: _c, lastActivityAt: _d, ...left } = await row(a.id);
    expect(await row(b.id)).toMatchObject(left);
  });

  it('a resend among them: every event is stored once, and all are confirmed', async () => {
    const c = await chat();
    const [first, second, third] = [tool(c.ext, 1), tool(c.ext, 1, true), usage(c.ext)];
    await agent.send(second);
    for (const e of [first, second, third, third]) agent.sendRaw(e);
    for (const e of [first, second, third, third]) await acked(e);
    const rows = await stored(c.id);
    expect(rows.map((r) => r.eventId).slice(1)).toEqual([second.eventId, first.eventId, third.eventId]);
    expect(rows.map((r) => Number(r.chatSequence))).toEqual([1, 2, 3, 4]);
    expect((await row(c.id)).inputTokens).toBe(100n);
  });

  it('a save that fails half-way leaves nothing behind and confirms nothing', async () => {
    const c = await chat();
    const events = [usage(c.ext), usage(c.ext)].filter(isSessionEvent);
    const prisma = new Proxy(t.ctx.prisma, {
      get: (target, key) =>
        key !== '$transaction'
          ? Reflect.get(target, key)
          : (fn: (tx: unknown) => Promise<unknown>, o: object) =>
              t.ctx.prisma.$transaction(async (tx) => {
                await fn(tx);
                throw new Error('the server stopped');
              }, o),
    });
    await expect(ingestSessionEvents({ ...t.ctx, prisma }, device(), events)).rejects.toThrow('stopped');
    expect(await stored(c.id)).toHaveLength(1);
    expect((await row(c.id)).inputTokens).toBe(0n);
    // The PC sends them again.
    await ingestSessionEvents(t.ctx, device(), events);
    expect((await stored(c.id)).map((r) => Number(r.chatSequence))).toEqual([1, 2, 3]);
  });

  it('a request, a file, a start and an end are never part of it; other chats have their own', async () => {
    const c = await chat();
    const alone = [
      sessionStarted(c.ext),
      createEvent('agent.session.ended', { externalSessionId: c.ext, reason: 'exit' } as never, {
        sessionId: c.ext,
      }),
      createEvent('agent.permission.resolved', { requestId: 'r', outcome: 'local' } as never, {
        sessionId: c.ext,
      }),
    ];
    for (const e of alone) expect(isSessionEvent(e as never) && savesTogether(e as never)).toBe(false);
    const other = await chat();
    await expect(
      ingestSessionEvents(t.ctx, device(), [usage(c.ext), usage(other.ext)].filter(isSessionEvent)),
    ).rejects.toThrow('cannot be saved together');
    // Interleaved chats on one connection.
    const mixed = Array.from({ length: 20 }, (_, i) => tool(i % 3 ? c.ext : other.ext, i));
    for (const e of mixed) agent.sendRaw(e);
    for (const e of mixed) await acked(e);
    for (const x of [c, other])
      expect((await stored(x.id)).slice(1).map((r) => r.eventId)).toEqual(
        mixed.filter((e) => e.sessionId === x.ext).map((e) => e.eventId),
      );
  });

  it('an ended chat stays ended', async () => {
    const c = await chat();
    await agent.send(
      createEvent('agent.session.ended', { externalSessionId: c.ext, reason: 'exit' } as never, {
        sessionId: c.ext,
      }),
    );
    await ingestSessionEvents(
      t.ctx,
      device(),
      [tool(c.ext, 1), status(c.ext, 'Running')].filter(isSessionEvent),
    );
    expect((await row(c.id)).status).toBe('Stopped');
  });
});

describe('a chat announced again and again', () => {
  const labels = (name: string, entrypoint: string) => ({
    metadata: { hooks: 'connected', name, entrypoint },
  });
  const [vscode, cli] = [labels('Fix login', 'claude-vscode'), labels('fix-login', 'cli')];

  it('by two processes in turn adds nothing to it, and its row has the latest', async () => {
    const c = await chat(vscode);
    await agent.send(sessionStarted(c.ext, cli)); // new to the server: told
    expect(await stored(c.id)).toHaveLength(2);
    const tab = wsClient(t.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie));
    await tab.opened;
    for (let i = 0; i < 5; i++)
      for (const over of [vscode, cli]) await agent.send(sessionStarted(c.ext, over));
    expect(await stored(c.id)).toHaveLength(2);
    expect((await row(c.id)).metadata).toEqual(cli.metadata);
    expect(tab.inbox.filter((m) => m['sessionId'] === c.id)).toEqual([]);
    tab.ws.close();
  });

  it('with anything new is stored and told as before: a name, a status, a mode, a comeback', async () => {
    const c = await chat(vscode);
    const count = async () => (await stored(c.id)).length;
    await agent.send(sessionStarted(c.ext, labels('Fix sign-in', 'claude-vscode')));
    expect(await count()).toBe(2);
    await agent.send(sessionStarted(c.ext, { ...vscode, status: 'Running' }));
    expect([await count(), (await row(c.id)).status]).toEqual([3, 'Running']);
    await agent.send(sessionStarted(c.ext, { ...vscode, status: 'Running', mode: 'managed' }));
    expect(await count()).toBe(4);
    await agent.send(
      createEvent('agent.session.ended', { externalSessionId: c.ext, reason: 'exit' } as never, {
        sessionId: c.ext,
      }),
    );
    await agent.send(sessionStarted(c.ext, { ...vscode, status: 'Running', mode: 'managed' }));
    expect([await count(), (await row(c.id)).endedAt]).toEqual([6, null]);
  });
});

describe('chat history of a chat nobody reads', () => {
  // Chats never built are built soon, in the order they came (4 per tick, ticks 2 s apart). The
  // chats this file's earlier tests started are still queued ahead when this test starts, so its
  // first wait measured their backlog, not this chat's build: 7 queued ahead, about 4 s, and over
  // 8 s on a slower runner (2 Jan 2027, traced). The test starts when none of them is waiting.
  beforeEach(async () => {
    const ours = await t.ctx.prisma.agentSession.findMany({ where: { deviceId: d.deviceId }, select: { id: true } });
    const queuedAhead = () =>
      t.ctx.prisma.chatProjectionWork.count({
        where: { sessionId: { in: ours.map((s) => s.id) }, pending: true, timelineReady: false },
      });
    try {
      await waitFor(async () => (await queuedAhead()) === 0, 25_000);
    } catch (e) {
      throw new Error(`the chats started before this test were not built: ${await queuedAhead()} still waiting`, {
        cause: e,
      });
    }
  });

  it('waits, and is complete the moment it is read', async () => {
    const c = await chat();
    await agent.send(createEvent('agent.output', { role: 'user', text: 'First' }, { sessionId: c.ext }));
    const work = () => t.ctx.prisma.chatProjectionWork.findUniqueOrThrow({ where: { sessionId: c.id } });
    // A chat never built is built by itself, so opening it doesn't start with a wait.
    await waitFor(async () => (await work()).timelineReady && !(await work()).pending, 8_000);
    // Waiting applies once the app's catch-up pass is done: right after a start it builds every chat
    // left waiting, and that pass comes after the chats to build soon. This file starts many of
    // those, so the pass could still be due when the replies below arrived, and build this chat
    // (1 in 4 runs on 2 Jan 2027, traced). Unread chats wait from then on.
    await chatProjectionCaughtUp(t.ctx.prisma);
    for (let i = 0; i < 6; i++)
      await agent.send(
        createEvent('agent.output', { role: 'assistant', text: `Reply ${i}` }, { sessionId: c.ext }),
      );
    await new Promise((r) => setTimeout(r, 3_500)); // the job used to run every 2 s
    expect(await work()).toMatchObject({ pending: true });
    const read = async () =>
      (await t.app.inject({ url: `/sessions/${c.id}/messages`, headers: { cookie: u.cookie } })).json() as {
        status: string;
        messages: Array<{ text: string }>;
      };
    const page = await read();
    expect(page.status).toBe('ready');
    expect(page.messages[0]!.text).toBe('Reply 5');
    expect(page.messages).toHaveLength(7);
    expect(await work()).toMatchObject({ pending: false });
    expect(await replayNextChatProjection(t.ctx, { sessionId: c.id })).toBe('idle');
  });
});
