import { buildChat } from '@pocket-agent/core';
import { AgentToBackend, createEvent, EventPage, ProviderId } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';
import { createPrisma } from '../src/infra.js';
import {
  enqueueChatProjection,
  replayNextChatProjection,
  type ChatReplayMetrics,
} from '../src/jobs/chat-projection.js';
import type { Prisma } from '../src/generated/prisma/client.js';
import { pruneEvents } from '../src/jobs/retention.js';
import { ingestSessionEvent, isSessionEvent } from '../src/sessions/ingest.js';
import {
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

let t: TestApp;
let shadow: AppContext;
let user: Awaited<ReturnType<typeof createUserWithSession>>;
let device: Awaited<ReturnType<typeof pairDevice>>;
const base = Date.now() - 60_000;
const liveCapture = new URL('../test-results/live-chat-projection.json', import.meta.url);
const eventAt = (id: string, elapsed: number, type: string, payload: Record<string, unknown>) => ({
  ...createEvent(type, payload, { sessionId: id }),
  timestamp: new Date(base + elapsed).toISOString(),
});

beforeAll(async () => {
  t = await startTestApp();
  shadow = { ...t.ctx, env: { ...t.ctx.env, CHAT_PROJECTION_SHADOW_ENABLED: true } };
  user = await createUserWithSession(t.ctx);
  device = await pairDevice(t, user.cookie);
});
afterAll(async () => {
  if (user) await deleteUser(t.ctx, user.user.id);
  await t?.close();
});

async function ingest(raw: unknown, ctx = shadow) {
  const event = AgentToBackend.parse(raw);
  if (!isSessionEvent(event)) throw new Error('expected a session event');
  return ingestSessionEvent(ctx, { id: device.deviceId, userId: user.user.id }, event);
}

async function session(provider: ProviderId = 'claude-code', ctx = shadow) {
  const ext = randomUUID();
  await ingest(sessionStarted(ext, { provider }), ctx);
  const row = await t.ctx.prisma.agentSession.findUniqueOrThrow({
    where: { deviceId_externalSessionId: { deviceId: device.deviceId, externalSessionId: ext } },
  });
  return { id: row.id, ext };
}

async function snapshot(sessionId: string) {
  const prisma = t.ctx.prisma;
  const [messages, turns, links, timeline] = await Promise.all([
    prisma.chatMessage.findMany({ where: { sessionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.chatTurn.findMany({ where: { sessionId }, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }] }),
    prisma.chatTurnEvent.findMany({
      where: { turn: { sessionId } },
      orderBy: [{ createdAt: 'asc' }, { eventId: 'asc' }],
    }),
    prisma.chatTimelineEntry.findMany({ where: { sessionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
  ]);
  return { messages, turns, links, timeline };
}

const workFor = (sessionId: string) =>
  t.ctx.prisma.chatProjectionWork.findUniqueOrThrow({ where: { sessionId } });
const incremental = { incremental: true };

async function replayMetrics(id: string) {
  const samples: ChatReplayMetrics[] = [];
  expect(await replayNextChatProjection(shadow, { ...incremental, sessionId: id, onMetrics: (x) => samples.push(x) })).toBe(
    'replayed',
  );
  expect(samples).toHaveLength(1);
  return samples[0]!;
}

async function compareWithFull(id: string) {
  const projected = await snapshot(id);
  await t.ctx.prisma.$transaction((tx) => enqueueChatProjection(tx, id));
  const full = await replayMetrics(id);
  expect(full.mode).toBe('full');
  expect(await snapshot(id)).toEqual(projected);
  return full;
}
const output = (id: string, elapsed: number, role: string, text: string) =>
  eventAt(id, elapsed, 'agent.output', { role, text });
const tool = (
  id: string,
  elapsed: number,
  state: 'started' | 'completed' | 'failed',
  toolUseId: string,
  toolName = 'Bash',
) =>
  eventAt(id, elapsed, `agent.tool.${state}`, {
    toolUseId,
    toolName,
    input: '{}',
    ...(state === 'completed' ? { output: 'ok' } : {}),
    ...(state === 'failed' ? { error: 'failed' } : {}),
  });
const idle = (id: string, elapsed: number) =>
  eventAt(id, elapsed, 'agent.session.updated', { externalSessionId: id, status: 'WaitingForInput' });

describe('shadow chat projection', () => {
  it.skipIf(!existsSync(liveCapture))(
    'replays both turns from real launches for all six providers',
    async () => {
      const captures = JSON.parse(readFileSync(liveCapture, 'utf8')) as {
        provider: ProviderId;
        sessionId: string;
        events: unknown[];
      }[];
      expect(captures.map(({ provider }) => provider).sort()).toEqual([...ProviderId.options].sort());
      for (const { provider, sessionId, events } of captures) {
        const parsed = events.map((event) => AgentToBackend.parse(event));
        expect(parsed.every((event) => event.sessionId === sessionId)).toBe(true);
        const boundary = parsed.findIndex(
          (event) =>
            event.eventType === 'agent.output' &&
            event.payload.role === 'user' &&
            event.payload.text.startsWith('Reply with CHAT_REPLAY_OK'),
        );
        expect(boundary).toBeGreaterThan(0);
        for (const event of parsed.slice(0, boundary)) await ingest(event);
        const row = await t.ctx.prisma.agentSession.findUniqueOrThrow({
          where: { deviceId_externalSessionId: { deviceId: device.deviceId, externalSessionId: sessionId } },
        });
        expect(row.provider).toBe(provider);
        expect((await replayMetrics(row.id)).mode).toBe('full');
        for (const event of parsed.slice(boundary)) await ingest(event);
        expect((await replayMetrics(row.id)).mode).toBe('incremental');
        const { messages } = await snapshot(row.id);
        expect(messages.filter((message) => message.role === 'user')).toHaveLength(2);
        expect(
          messages.find((message) => message.role === 'assistant' && message.text === 'CHAT_REPLAY_OK')
            ?.turnId,
        ).toBe(messages.findLast((message) => message.role === 'user')?.turnId);
        await compareWithFull(row.id);
      }
    },
    60_000,
  );

  it('stores history through the legacy API with no projection when disabled', async () => {
    const { id, ext } = await session('claude-code', t.ctx);
    const prompt = output(ext, 1, 'user', 'Flag is off');
    await ingest(prompt, t.ctx);
    const response = await t.app.inject({ url: `/sessions/${id}/events`, headers: { cookie: user.cookie } });
    expect(EventPage.parse(response.json()).events).toContainEqual(
      expect.objectContaining({ payload: prompt.payload }),
    );
    expect(await t.ctx.prisma.chatProjectionWork.findUnique({ where: { sessionId: id } })).toBeNull();
    expect(await snapshot(id)).toEqual({ messages: [], turns: [], links: [], timeline: [] });
  });

  it.each(ProviderId.options)(
    'matches the legacy timeline for %s and produces identical rows on replay',
    async (provider) => {
      const { id, ext } = await session(provider);
      const firstTool = tool(ext, 2, 'started', 'file', 'Read');
      const events = [
        output(ext, 1, 'user', 'Check the project'),
        firstTool,
        tool(ext, 3, 'completed', 'file', 'Read'),
        output(ext, 4, 'assistant', 'I found the report.'),
        tool(ext, 5, 'started', 'shell'),
        tool(ext, 6, 'failed', 'shell'),
        output(ext, 7, 'assistant', 'Review complete.'),
        idle(ext, 8),
      ];
      for (const event of events) await ingest(event);
      const before = await workFor(id);
      expect(await ingest(firstTool)).toEqual([]);
      expect(await workFor(id)).toEqual(before);
      expect(await replayNextChatProjection(shadow, { sessionId: id })).toBe('replayed');
      const projected = await snapshot(id);
      const raw = await t.ctx.prisma.agentEvent.findMany({ where: { sessionId: id } });
      const legacy = buildChat(
        raw.map((event) => ({
          ...event,
          payload: event.payload as Record<string, unknown>,
          createdAt: event.createdAt.toISOString(),
        })),
        [],
        { compact: true },
      );
      expect(
        projected.messages
          .map(({ id: key, role, text }) => ({ key, role, text })),
      ).toEqual(
        legacy.flatMap((item) =>
          item.kind === 'user' || item.kind === 'assistant'
            ? [{ key: item.key, role: item.kind, text: item.text }]
            : [],
        ),
      );
      expect(projected.turns).toMatchObject([
        { status: 'Failed', toolCount: 2, readCount: 1, commandCount: 1, failedCount: 1 },
      ]);
      expect(new Set(projected.messages.map((message) => message.turnId))).toEqual(
        new Set([projected.turns[0]?.id]),
      );
      expect(projected.links).toHaveLength(events.length);

      await t.ctx.prisma.$transaction((tx) => enqueueChatProjection(tx, id));
      const replays = await Promise.all([replayNextChatProjection(shadow, { sessionId: id }), replayNextChatProjection(shadow, { sessionId: id })]);
      expect(replays.filter((result) => result === 'replayed')).toHaveLength(1);
      expect(await snapshot(id)).toEqual(projected);
      expect((await workFor(id)).pending).toBe(false);
      await ingest(output(ext, 9, 'user', 'Follow-up'));
      await ingest(output(ext, 10, 'assistant', 'Follow-up reply'));
      await ingest(idle(ext, 11));
      expect((await replayMetrics(id)).mode).toBe('incremental');
      await compareWithFull(id);
    },
  );

  it('reconciles late starts and results across turns without assigning ambiguous tool IDs', async () => {
    const { id, ext } = await session('codex');
    const lateResult = tool(ext, 11, 'failed', 'first');
    const first = output(ext, 1, 'user', 'First turn');
    const second = output(ext, 9, 'user', 'Second turn');
    const ambiguous = tool(ext, 13, 'failed', 'reused');
    const events = [
      first,
      lateResult,
      idle(ext, 7),
      second,
      tool(ext, 10, 'started', 'reused'),
      ambiguous,
      tool(ext, 2, 'started', 'reused'),
      tool(ext, 3, 'started', 'first'),
      tool(ext, 4, 'started', 'first'),
      tool(ext, 5, 'failed', 'first'),
      idle(ext, 14),
    ];
    // Project the prefix before delivering the late starts for the first turn.
    for (const event of events.slice(0, 6)) await ingest(event);
    await replayNextChatProjection(shadow, { sessionId: id });
    for (const event of events.slice(6)) await ingest(event);
    await replayNextChatProjection(shadow, { sessionId: id });
    const projected = await snapshot(id);
    expect(projected.turns).toMatchObject([
      { commandCount: 2, failedCount: 1, status: 'Failed' },
      { commandCount: 1, failedCount: 0, status: 'Completed' },
    ]);
    const result = await t.ctx.prisma.agentEvent.findUniqueOrThrow({
      where: { eventId: lateResult.eventId },
    });
    const ambiguousRow = await t.ctx.prisma.agentEvent.findUniqueOrThrow({
      where: { eventId: ambiguous.eventId },
    });
    expect(projected.links.find((link) => link.eventId === result.id)?.turnId).toBe(projected.turns[0]?.id);
    expect(projected.links.some((link) => link.eventId === ambiguousRow.id)).toBe(false);
    await t.ctx.prisma.$transaction((tx) => enqueueChatProjection(tx, id));
    await replayNextChatProjection(shadow, { sessionId: id });
    expect(await snapshot(id)).toEqual(projected);
  });

  it('rewinds for a late result and a reused tool ID, retaining deterministic assignments across turns', async () => {
    const { id, ext } = await session('antigravity');
    for (const event of [
      output(ext, 1, 'user', 'First'),
      tool(ext, 2, 'started', 'reused'),
      tool(ext, 3, 'failed', 'reused'),
      idle(ext, 4),
      output(ext, 5, 'user', 'Second'),
      tool(ext, 6, 'started', 'late'),
      idle(ext, 8),
      output(ext, 9, 'user', 'Third'),
      tool(ext, 10, 'started', 'third'),
      output(ext, 11, 'system', 'Turn interrupted remotely'),
      idle(ext, 12),
    ])
      await ingest(event);
    expect((await replayMetrics(id)).mode).toBe('full');

    const late = tool(ext, 7, 'failed', 'late');
    await ingest(late);
    await ingest(late);
    await ingest(output(ext, 13, 'user', 'Fourth'));
    await ingest(tool(ext, 14, 'started', 'reused'));
    await ingest(tool(ext, 15, 'completed', 'reused'));
    await ingest(idle(ext, 16));
    const runs = await Promise.all([
      replayNextChatProjection(shadow, { ...incremental, sessionId: id }),
      replayNextChatProjection(shadow, { ...incremental, sessionId: id }),
    ]);
    expect(runs.filter((result) => result === 'replayed')).toHaveLength(1);
    const state = await snapshot(id);
    expect(state.turns.map(({ toolCount, failedCount }) => [toolCount, failedCount])).toEqual([
      [1, 0],
      [1, 1],
      [1, 0],
      [1, 0],
    ]);
    expect(await workFor(id)).toMatchObject({ pending: false, fullReplay: false });
    await compareWithFull(id);
  });

  it('benchmarks a large retained chat against a clean full replay', async () => {
    const { id, ext } = await session('codex');
    const data: Prisma.AgentEventCreateManyInput[] = [];
    let offset = 0;
    const append = (eventType: string, payload: Record<string, string>) =>
      data.push({
        id: randomUUID(),
        eventId: randomUUID(),
        deviceId: device.deviceId,
        sessionId: id,
        eventType,
        payload,
        createdAt: new Date(base + offset++),
      });
    for (let turn = 0; turn < 400; turn++) {
      append('agent.output', { role: 'user', text: `Prompt ${turn}` });
      for (let step = 0; step < 24; step++) {
        const payload = { toolUseId: `${turn}-${step}`, toolName: 'Bash', input: '{}' };
        append('agent.tool.started', payload);
        append('agent.tool.completed', { ...payload, output: 'ok' });
      }
      append('agent.output', { role: 'assistant', text: `Reply ${turn}` });
      append('agent.session.updated', { status: 'WaitingForInput' });
    }
    for (let start = 0; start < data.length; start += 1_000)
      await t.ctx.prisma.agentEvent.createMany({ data: data.slice(start, start + 1_000) });
    await t.ctx.prisma.$transaction((tx) => enqueueChatProjection(tx, id));
    await replayMetrics(id);

    await ingest(output(ext, offset++, 'user', 'New prompt'));
    await ingest(tool(ext, offset++, 'started', 'new-tool'));
    await ingest(tool(ext, offset++, 'completed', 'new-tool'));
    await ingest(output(ext, offset++, 'assistant', 'New answer'));
    await ingest(idle(ext, offset++));
    const delta = await replayMetrics(id);
    const full = await compareWithFull(id);
    expect(delta.mode).toBe('incremental');
    expect(delta.rowsRead).toBeLessThan(full.rowsRead / 10);
    expect(delta.rowsWritten).toBeLessThan(full.rowsWritten / 10);
    await ingest(tool(ext, data.length - 3, 'failed', '399-23'));
    const lateDelta = await replayMetrics(id);
    const lateFull = await compareWithFull(id);
    expect(lateDelta.mode).toBe('incremental');
    expect(lateDelta.rowsRead).toBeLessThan(lateFull.rowsRead / 10);
    console.info(
      'chat projection benchmark',
      JSON.stringify({ retainedEvents: data.length + 5, delta, full, lateDelta, lateFull }),
    );
  }, 60_000);

  it('rolls back partial replacement and finishes pending work with a fresh worker connection', async () => {
    const { id, ext } = await session();
    await ingest(output(ext, 1, 'user', 'Original message'));
    await replayNextChatProjection(shadow, { sessionId: id });
    const prior = await snapshot(id);
    const sentinel = `rollback-${randomUUID()}`;
    await ingest(output(ext, 2, 'assistant', sentinel));
    // PostgreSQL drops the active connection during insertion, after the old projection was deleted.
    const functionName = `test_projection_${randomUUID().replaceAll('-', '')}`;
    await t.ctx.prisma
      .$executeRawUnsafe(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.text = '${sentinel}' THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END $$`);
    try {
      await t.ctx.prisma.$executeRawUnsafe(`CREATE TRIGGER ${functionName} BEFORE INSERT ON chat_messages
        FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
      await expect(replayNextChatProjection(shadow, { ...incremental, sessionId: id })).rejects.toThrow();
      expect(await snapshot(id)).toEqual(prior);
      expect(await workFor(id)).toMatchObject({ pending: true, failures: 1 });
    } finally {
      await t.ctx.prisma.$executeRawUnsafe(`DROP FUNCTION ${functionName}() CASCADE`);
    }
    const prisma = createPrisma(shadow.env.DATABASE_URL);
    try {
      expect(
        await replayNextChatProjection({ prisma, now: () => new Date(Date.now() + 60_000) }, { ...incremental, sessionId: id }),
      ).toBe('replayed');
      const updated = await snapshot(id);
      expect(updated.messages.map((message) => message.text)).toEqual(['Original message', sentinel]);
      expect(updated.turns).toMatchObject(prior.turns.map(({ detailVersion: _version, ...turn }) => turn));
      expect(await workFor(id)).toMatchObject({ pending: false, failures: 0 });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('removes pruned messages and rebuilds affected turn counts from retained events', async () => {
    const { id, ext } = await session();
    const day = 86_400_000;
    // Keep the cutoff separate from the fresh histories that the scheduled worker will see.
    await ingest(output(ext, 1 - day, 'user', 'Expired message'));
    await ingest(output(ext, 3 - day, 'user', 'Retained message'));
    await ingest(tool(ext, 2 - day, 'started', 'old-tool'));
    await replayNextChatProjection(shadow, { sessionId: id });
    expect((await snapshot(id)).turns.map((turn) => turn.commandCount)).toEqual([1, 0]);
    await pruneEvents({
      ...shadow,
      now: () => new Date(base + 3 + (shadow.env.EVENT_RETENTION_DAYS - 1) * day),
    });
    expect((await workFor(id)).pending).toBe(true);
    expect((await replayMetrics(id)).mode).toBe('full');
    const retained = await snapshot(id);
    expect(retained.messages.map((message) => message.text)).toEqual(['Retained message']);
    expect(retained.turns).toMatchObject([{ toolCount: 0 }]);
  });

  it('processes acknowledged agent frames through the scheduled worker only when flagged on', async () => {
    const enabled = await startTestApp({
      chatProjectionShadowEnabled: true,
      chatProjectionIncrementalEnabled: true,
    });
    try {
      let agent = await connectAgent(enabled, device);
      try {
        const ext = randomUUID();
        await agent.send(sessionStarted(ext));
        const prompt = output(ext, 1, 'user', 'Scheduled replay');
        await agent.send(prompt);
        await agent.send(prompt);
        const raw = await t.ctx.prisma.agentEvent.findUniqueOrThrow({ where: { eventId: prompt.eventId } });
        await waitFor(async () => !!(await t.ctx.prisma.chatMessage.findUnique({ where: { id: raw.id } })));
        expect((await snapshot(raw.sessionId!)).messages).toHaveLength(1);
        expect(await workFor(raw.sessionId!)).toMatchObject({ pending: false, revision: 2n });
        agent.ws.close();
        await agent.closed;
        agent = await connectAgent(enabled, device);
        await agent.send(prompt);
        const reply = output(ext, 2, 'assistant', 'Reconnected');
        await agent.send(reply);
        await expect
          .poll(() => workFor(raw.sessionId!), { timeout: 8_000 })
          .toMatchObject({
            revision: 3n,
            appliedRevision: 3n,
            pending: false,
          });
        expect((await snapshot(raw.sessionId!)).messages.map((message) => message.text)).toEqual([
          'Scheduled replay',
          'Reconnected',
        ]);
      } finally {
        agent.ws.close();
      }
    } finally {
      await enabled.close();
    }
  });
});
