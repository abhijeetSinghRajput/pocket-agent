import {
  buildChat,
  projectedActivitySteps,
  projectedChatItems,
  refreshProjectedHistory,
} from '@pocket-agent/core';
import {
  AgentToBackend,
  ChatActivityDetail,
  ChatHistoryPage,
  createEvent,
  EventPage,
  ProviderId,
} from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import type { ChatItem } from '@pocket-agent/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { replayNextChatProjection } from '../src/jobs/chat-projection.js';
import { ingestSessionEvent, isSessionEvent } from '../src/sessions/ingest.js';
import {
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  type TestApp,
} from './helpers.js';

let t: TestApp;
let owner: Awaited<ReturnType<typeof createUserWithSession>>;
let device: Awaited<ReturnType<typeof pairDevice>>;
const base = Date.now() - 90_000;

beforeAll(async () => {
  t = await startTestApp();
  // Run the real worker on demand so assertions do not race its polling timer.
  t.ctx.env.CHAT_PROJECTION_SHADOW_ENABLED = true;
  t.ctx.env.CHAT_PROJECTED_HISTORY_WEB = true;
  owner = await createUserWithSession(t.ctx);
  device = await pairDevice(t, owner.cookie);
});
afterAll(async () => {
  if (owner) await deleteUser(t.ctx, owner.user.id);
  await t?.close();
});

async function ingest(raw: unknown) {
  const event = AgentToBackend.parse(raw);
  if (!isSessionEvent(event)) throw new Error('Expected session event');
  await ingestSessionEvent(t.ctx, { id: device.deviceId, userId: owner.user.id }, event);
}

async function chat(provider: ProviderId = 'claude-code') {
  const ext = randomUUID();
  await ingest({ ...sessionStarted(ext, { provider }), timestamp: new Date(base - 1).toISOString() });
  const { id } = await t.ctx.prisma.agentSession.findUniqueOrThrow({
    where: {
      deviceId_externalSessionId: { deviceId: device.deviceId, externalSessionId: ext },
    },
  });
  let offset = 0;
  const send = (kind: string, payload: Record<string, unknown>, timestamp = ++offset) =>
    ingest({
      ...createEvent(kind, payload, { sessionId: ext }),
      timestamp: new Date(base + timestamp).toISOString(),
    });
  return {
    id,
    ext,
    send,
    user: (text: string, attachments?: unknown) =>
      send('agent.output', { role: 'user', text, ...(attachments ? { attachments } : {}) }),
    reply: (text: string) => send('agent.output', { role: 'assistant', text }),
    idle: () => send('agent.session.updated', { externalSessionId: ext, status: 'WaitingForInput' }),
  };
}

const get = (url: string, headers: Record<string, string> = {}) =>
  t.app.inject({ url, headers: { cookie: owner.cookie, ...headers } });
const page = async (id: string, params = new URLSearchParams()) =>
  ChatHistoryPage.parse((await get(`/sessions/${id}/messages?${params}`)).json());
async function ready(id: string, params?: URLSearchParams) {
  const result = await page(id, params);
  if (result.status !== 'ready') throw new Error(`Expected ready, got ${result.status}`);
  return result;
}

describe('flagged projected chat history', () => {
  it('paginates exactly 30 real visible messages with tuple cursors and refreshes the loaded range without duplicates', async () => {
    const c = await chat();
    for (let i = 0; i < 19; i++) {
      await c.user(`Prompt ${i}`);
      await c.send('agent.tool.started', { toolName: 'Bash', toolUseId: `tool-${i}`, input: '{}' });
      await c.reply(`Background progress ${i}`);
      await c.send('agent.tool.completed', {
        toolName: 'Bash',
        toolUseId: `tool-${i}`,
        input: '{}',
        output: 'private tool detail',
      });
      await c.reply(`Answer ${i}`);
      await c.idle();
    }
    expect(await page(c.id)).toEqual({ status: 'preparing' });
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const head = await ready(c.id);
    expect(head.messages).toHaveLength(30);
    expect(head.messages[0]?.text).toBe('Answer 18');
    expect(JSON.stringify(head)).not.toContain('private tool detail');
    expect(JSON.stringify(head)).toContain('Background progress');
    const old = await ready(c.id, new URLSearchParams({ before: head.nextCursor! }));
    expect(old.messages).toHaveLength(27);
    expect(old.nextCursor).toBeNull();
    expect(new Set([...head.messages, ...old.messages].map(({ id }) => id)).size).toBe(57);
    const timeline = [...(old.timeline ?? []), ...(head.timeline ?? [])];
    expect(new Set(timeline.map(({ id }) => id)).size).toBe(timeline.length);
    const progress = [...old.messages, ...head.messages].find(
      (message) => message.text === 'Background progress 9',
    );
    const middle = timeline.findIndex((entry) => entry.id === progress?.id);
    expect(timeline.slice(middle - 1, middle + 2).map(({ kind }) => kind)).toEqual([
      'activity',
      'message',
      'activity',
    ]);

    await c.user('New prompt');
    await c.reply('New answer');
    await c.idle();
    await replayNextChatProjection(t.ctx, { incremental: true, sessionId: c.id });
    const refreshed = await refreshProjectedHistory((params) => page(c.id, params), head);
    if (refreshed.status !== 'ready') throw new Error('Expected live page');
    expect(refreshed.messages).toHaveLength(32);
    expect(refreshed.messages[0]?.text).toBe('New answer');
    expect(refreshed.oldestCursor).toBe(head.oldestCursor);
    expect(new Set(refreshed.messages.map(({ id }) => id)).size).toBe(32);
    expect(await page(c.id, new URLSearchParams({ since: refreshed.revision }))).toMatchObject({
      status: 'unchanged',
    });
  });

  it('brings a built chat up to date when it is read, so the last reply comes with its "waiting" status', async () => {
    const c = await chat();
    await c.user('First');
    await c.reply('First answer');
    await c.idle();
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    expect((await ready(c.id)).messages[0]?.text).toBe('First answer');

    // No job runs in between: the read itself folds the new events in.
    await c.user('Second');
    await c.reply('Last answer');
    await c.idle();
    const head = await ready(c.id);
    expect(head.messages[0]?.text).toBe('Last answer');
    expect(await t.ctx.prisma.chatProjectionWork.findUnique({ where: { sessionId: c.id } })).toMatchObject({
      pending: false,
    });
  });

  it.each(ProviderId.options)(
    'matches rendered messages and compact activity for %s with details loaded separately',
    async (provider) => {
      const c = await chat(provider);
      await c.user('Run a check');
      await c.send('agent.tool.started', {
        toolName: 'Bash',
        toolUseId: 'check',
        input: '{"command":"echo test"}',
      });
      await c.reply('Checking now');
      await c.send('agent.tool.failed', {
        toolName: 'Bash',
        toolUseId: 'check',
        input: '{}',
        error: 'check failed\nfull detail',
      });
      await c.reply('Check complete');
      await c.send('agent.turn.usage', { inputTokens: 23, outputTokens: 7 });
      await c.idle();
      await replayNextChatProjection(t.ctx, { sessionId: c.id });
      const head = await ready(c.id);
      const raw = EventPage.parse((await get(`/sessions/${c.id}/events`)).json());
      const legacy = buildChat(raw.events, [], { compact: true });
      const items = projectedChatItems(c.id, head, []);
      const messages = (rows: typeof items) =>
        rows.flatMap((row) => (row.kind === 'assistant' || row.kind === 'user' ? [row.text] : []));
      expect(messages(items)).toEqual(messages(legacy));
      expect(items.findLast((item) => item.kind === 'assistant')).toMatchObject({
        tokens: { input: 23, output: 7 },
      });
      const legacyActivity = legacy.findLast((item) => item.kind === 'activity');
      const activity = items.findLast((item) => item.kind === 'activity');
      expect(items.map((item) => item.kind)).toEqual(legacy.map((item) => item.kind));
      expect(activity).toMatchObject({
        title: legacyActivity?.title,
        failed: 1,
        errorPreview: 'check failed',
        steps: [],
      });
      const detail = ChatActivityDetail.parse(
        (await get(`/sessions/${c.id}/activities/${activity?.detail?.turnId}`)).json(),
      );
      const steps = projectedActivitySteps(detail);
      expect(steps.map(({ kind }) => kind)).toEqual(legacyActivity?.steps.map(({ kind }) => kind));
      expect(steps.find((step) => step.kind === 'tool')?.output).toContain('full detail');
      const before = activity?.detail?.version;
      await c.user('A new turn');
      await replayNextChatProjection(t.ctx, { incremental: true, sessionId: c.id });
      expect(
        projectedChatItems(c.id, await ready(c.id), []).findLast((x) => x.kind === 'activity')?.detail
          ?.version,
      ).toBe(before);
    },
  );

  it('rolls out platforms independently and queues a retained legacy session', async () => {
    t.ctx.env.CHAT_PROJECTION_SHADOW_ENABLED = false;
    const c = await chat();
    await c.user('Stored before projections were enabled');
    t.ctx.env.CHAT_PROJECTION_SHADOW_ENABLED = true;
    const android = { 'x-pocket-agent-client': 'mobile' };
    expect((await get(`/sessions/${c.id}/messages`, android)).json()).toEqual({ status: 'disabled' });
    expect(await Promise.all([page(c.id), page(c.id)])).toEqual([
      { status: 'preparing' },
      { status: 'preparing' },
    ]);
    expect(await t.ctx.prisma.chatProjectionWork.count({ where: { sessionId: c.id } })).toBe(1);
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    expect((await ready(c.id)).messages[0]?.text).toBe('Stored before projections were enabled');
    t.ctx.env.CHAT_PROJECTED_HISTORY_WEB = false;
    t.ctx.env.CHAT_PROJECTED_HISTORY_ANDROID = true;
    try {
      expect((await get(`/sessions/${c.id}/messages`, android)).json()).toMatchObject({ status: 'ready' });
      expect(await page(c.id)).toEqual({ status: 'disabled' });
      expect(EventPage.parse((await get(`/sessions/${c.id}/events`)).json()).events).not.toHaveLength(0);
    } finally {
      t.ctx.env.CHAT_PROJECTED_HISTORY_WEB = true;
      t.ctx.env.CHAT_PROJECTED_HISTORY_ANDROID = false;
    }
  });

  it('keeps ambiguous results out of both turns and preserves authorized attachments and pending approvals', async () => {
    const c = await chat('codex');
    const file = await t.ctx.prisma.attachment.create({
      data: {
        userId: owner.user.id,
        name: 'notes.pdf',
        mime: 'application/pdf',
        size: 12,
        publicId: randomUUID(),
        readyAt: new Date(),
      },
    });
    await c.user('First', [{ id: file.id, name: file.name, mime: file.mime, size: file.size }]);
    await c.send('agent.tool.started', { toolName: 'Bash', toolUseId: 'ambiguous', input: '{}' });
    await c.idle();
    await c.user('Second');
    await c.send('agent.tool.started', { toolName: 'Bash', toolUseId: 'ambiguous', input: '{}' });
    await c.send('agent.tool.failed', {
      toolName: 'Bash',
      toolUseId: 'ambiguous',
      input: '{}',
      error: 'unowned result',
    });
    await c.send('agent.permission.requested', {
      toolName: 'Bash',
      toolUseId: 'permission',
      input: '{}',
      requestId: 'permission',
      awaitingRemote: true,
    });
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const history = await ready(c.id);
    expect(history.messages.at(-1)?.attachments?.map(({ id }) => id)).toEqual([file.id]);
    const blocks = history.timeline?.filter((item) => item.kind === 'activity') ?? [];
    expect(blocks.map((block) => block.summary.failed)).toEqual([0, 1]);
    const rawBlock = ChatActivityDetail.parse(
      (await get(`/sessions/${c.id}/activities/${blocks[1]?.id}`)).json(),
    );
    expect(rawBlock.events.map((event) => event.payload['toolUseId'])).toEqual([
      'ambiguous',
      rawBlock.events[1]?.id,
    ]);
    // A tool's permission is part of its run (648c53c): no row of its own, answered on the phone's sheet.
    const pending = projectedChatItems(c.id, history, []);
    expect(pending.at(-1)?.kind).toBe('activity');
    expect(pending.some((item) => item.kind === 'permission')).toBe(false);
    expect(await t.ctx.prisma.approval.count({ where: { sessionId: c.id, status: 'Pending' } })).toBe(1);
    await t.ctx.prisma.approval.update({
      where: { sessionId_requestId: { sessionId: c.id, requestId: 'permission' } },
      data: { decision: 'deny' },
    });
    await c.send('agent.permission.resolved', { requestId: 'permission', outcome: 'remote' });
    await replayNextChatProjection(t.ctx, { incremental: true, sessionId: c.id });
    const updated = await ready(c.id);
    const answered = projectedChatItems(c.id, updated, []);
    expect(answered.at(-1)?.kind).toBe('activity');
    expect(answered.some((item) => item.kind === 'permission')).toBe(false);
    const stranger = await createUserWithSession(t.ctx);
    try {
      expect((await get(`/sessions/${c.id}/messages`, { cookie: stranger.cookie })).statusCode).toBe(404);
      expect(
        (await get(`/sessions/${c.id}/activities/${blocks[0]?.id}`, { cookie: stranger.cookie })).statusCode,
      ).toBe(404);
    } finally {
      await deleteUser(t.ctx, stranger.user.id);
    }
  });

  it('keeps streamed blocks stable and separates results across non-tool boundaries', async () => {
    const c = await chat();
    await c.user('Start');
    const tool = { toolName: 'Read', toolUseId: 'file', input: '{}' };
    await c.send('agent.tool.started', tool);
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const first = (await ready(c.id)).timeline?.find((item) => item.kind === 'activity');
    expect(first?.summary.state).toBe('running');
    await c.send('agent.tool.started', { ...tool, toolUseId: 'another-file' });
    const beforeReplay = ChatActivityDetail.parse(
      (await get(`/sessions/${c.id}/activities/${first?.id}?version=${first?.summary.version}`)).json(),
    );
    expect(beforeReplay.events.map((event) => event.payload['toolUseId'])).toEqual(['file']);
    await c.reply('Reading now');
    await c.send('agent.tool.completed', { ...tool, output: 'file result' });
    await c.send('agent.session.updated', { externalSessionId: c.ext, status: 'Running' });
    await c.send('agent.tool.started', { toolName: 'Bash', toolUseId: 'command', input: '{}' });
    await replayNextChatProjection(t.ctx, { sessionId: c.id, incremental: true });
    const completed = await ready(c.id);
    const entries = completed.timeline?.filter((entry) => entry.kind !== 'event') ?? [];
    // The status change between the late result and the next command shows nothing: one block.
    expect(entries.map((entry) => entry.kind)).toEqual(['message', 'activity', 'message', 'activity']);
    expect(entries[1]?.id).toBe(first?.id);
    const blocks = entries.filter((entry) => entry.kind === 'activity');
    const detail = async (id: string) =>
      ChatActivityDetail.parse((await get(`/sessions/${c.id}/activities/${id}`)).json());
    expect(
      (await get(`/sessions/${c.id}/activities/${first?.id}?version=${first?.summary.version}`)).statusCode,
    ).toBe(409);
    expect((await detail(blocks[0]!.id)).events.map(({ eventType }) => eventType)).toEqual([
      'agent.tool.started',
      'agent.tool.started',
    ]);
    expect((await detail(blocks[1]!.id)).events[0]?.payload['output']).toBe('file result');
    expect((await ready(c.id)).timeline).toEqual(completed.timeline);
  });

  it('shows a run’s links and result under its row, and a background task ending', async () => {
    const c = await chat();
    await c.user('Publish it');
    await c.send('agent.tool.started', {
      toolName: 'Bash',
      toolUseId: 'pub',
      input: '{"command":"npm publish"}',
    });
    await c.send('agent.output', { role: 'system', text: 'Thought for 2s' });
    await c.send('agent.tool.completed', {
      toolName: 'Bash',
      toolUseId: 'pub',
      input: '{}',
      output: 'npm notice\n+ @scope/pkg@1.2.3\nhttps://www.npmjs.com/package/@scope/pkg',
    });
    await c.send('agent.tool.started', {
      toolName: 'Bash',
      toolUseId: 'bg',
      input: '{"command":"pnpm build"}',
    });
    await c.send('agent.tool.completed', {
      toolName: 'Bash',
      toolUseId: 'bg',
      input: '{}',
      output: 'Command running in background with ID: bg',
    });
    await c.reply('Published; the build runs in the background.');
    await c.send('agent.worker.updated', { toolUseId: 'bg', status: 'failed' });
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const items = projectedChatItems(c.id, await ready(c.id), []);
    const runs = items.filter((item) => item.kind === 'activity');
    // The thinking note between the two commands doesn't split them.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      title: 'Ran 2 commands',
      result: 'Published @scope/pkg@1.2.3',
      links: ['https://www.npmjs.com/package/@scope/pkg'],
    });
    expect(items.at(-1)).toMatchObject({ kind: 'notice', tone: 'danger', text: 'Background task failed' });
  });

  it('keeps every reply written between commands as its own message while the turn streams live', async () => {
    const c = await chat();
    let clock = 100;
    const live = async (kind: string, payload: Record<string, unknown>, sameMs = false) => {
      await c.send(kind, payload, sameMs ? clock : ++clock);
      await replayNextChatProjection(t.ctx, { incremental: true, sessionId: c.id });
    };
    await c.send('agent.output', { role: 'user', text: 'Publish it' }, ++clock);
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const tool = (id: string, sameMs = false) =>
      live(
        'agent.tool.started',
        { toolName: 'Bash', toolUseId: id, input: '{"command":"npm whoami"}' },
        sameMs,
      );
    const done = (id: string) =>
      live('agent.tool.completed', { toolName: 'Bash', toolUseId: id, input: '{}', output: 'ok' });
    // A reply and the command it introduces can arrive in the same millisecond (one Claude message).
    await live('agent.output', { role: 'assistant', text: 'npm is not logged in.' });
    await tool('a', true);
    await done('a');
    await live('agent.output', { role: 'assistant', text: 'Open https://www.npmjs.com/login and approve.' });
    await tool('b', true);
    await done('b');
    await live('agent.session.updated', { externalSessionId: c.ext, status: 'Running' });
    await tool('c');
    await done('c');
    await live('agent.output', { role: 'assistant', text: 'Waiting for your approval.' });
    await live('agent.output', { role: 'assistant', text: 'The link is above.' });
    await tool('d');
    await done('d');
    await live('agent.output', { role: 'assistant', text: 'Published.' });
    await live('agent.turn.usage', { inputTokens: 5, outputTokens: 2 });
    await live('agent.session.updated', { externalSessionId: c.ext, status: 'WaitingForInput' });

    const replies = [
      'npm is not logged in.',
      'Open https://www.npmjs.com/login and approve.',
      'Waiting for your approval.',
      'The link is above.',
      'Published.',
    ];
    const shape = (items: ChatItem[]) =>
      items.flatMap((item) =>
        item.kind === 'assistant'
          ? [item.text]
          : item.kind === 'activity'
            ? [`[${item.title}]`]
            : item.kind === 'user'
              ? [`> ${item.text}`]
              : [],
      );
    const expected = [
      '> Publish it',
      replies[0],
      '[Ran 1 command]',
      replies[1],
      // Only a status change came between these two: the chat shows nothing there, so one row.
      '[Ran 2 commands]',
      replies[2],
      replies[3],
      '[Ran 1 command]',
      replies[4],
    ];
    const head = await ready(c.id);
    expect(shape(projectedChatItems(c.id, head, []))).toEqual(expected);
    // The app's own grouping (no server history) shows the same.
    const raw = EventPage.parse((await get(`/sessions/${c.id}/events`)).json());
    expect(shape(buildChat(raw.events, [], { compact: true }))).toEqual(expected);
    // A full rebuild gives the same rows, without duplicates.
    await replayNextChatProjection(t.ctx, { sessionId: c.id });
    const rebuilt = await ready(c.id);
    expect(rebuilt.timeline).toEqual(head.timeline);
    expect(rebuilt.messages.map(({ id }) => id).sort()).toEqual(head.messages.map(({ id }) => id).sort());
  });
});
