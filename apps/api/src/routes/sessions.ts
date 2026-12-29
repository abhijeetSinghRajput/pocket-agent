import {
  AgentStatus,
  OrganizeSessionRequest,
  ProviderId,
  SessionCapabilities,
  type AgentEventDto,
  type AgentSessionDto,
  type OverviewResponse,
  type WorkerListResponse,
} from '@pocket-agent/protocol';
import { buildWorkers, WORKER_TOOL_NAMES } from '@pocket-agent/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, type AppContext } from '../context.js';
import { byPosition, onDevicesOf } from '../db/lookups.js';
import { fromRawDate, rawDate } from '../db/raw.js';
import type { AgentEvent, AgentSession, Device, Prisma } from '../generated/prisma/client.js';

const IdParam = z.object({ id: z.uuid() });
/** Finished workers stay listed for a day. */
const WORKER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** What buildWorkers (@pocket-agent/core) reads of a worker's start, and of what follows it. */
const START_FIELDS = ['toolUseId', 'toolName', 'input'];
const UPDATE_FIELDS = ['toolUseId', 'role', 'text', 'status', 'summary'];
/** At most this many events of each. */
const WORKER_EVENTS_MAX = 5000;
type RawWorkerEvent = {
  _id: string;
  sessionId: string;
  eventType: string;
  payload?: Record<string, unknown>;
  createdAt: unknown;
};
const PageQuery = z.object({
  before: z.uuid().optional(),
  /** Only what was saved after this event, oldest first: for a client that has everything up to it. */
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const ListQuery = z.object({ scope: z.enum(['active', 'all']).default('active') });
/** What makes a session a conversation: something said, or a step taken. */
const CONVERSATION_EVENTS = ['agent.output', 'agent.tool.started', 'agent.permission.requested'];

const NO_CAPABILITIES: SessionCapabilities = {
  monitor: false,
  remoteApproval: false,
  instructAnytime: false,
  instructBetweenTurns: false,
  interrupt: false,
};

export function toSessionDto(s: AgentSession & { device: Pick<Device, 'name'> }): AgentSessionDto {
  const caps = SessionCapabilities.safeParse(s.capabilities);
  const meta = z.record(z.string(), z.string()).safeParse(s.metadata);
  return {
    id: s.id,
    deviceId: s.deviceId,
    deviceName: s.device.name,
    // Recorded by the PC; anything unknown shows as Claude Code (the only one before Codex).
    provider: ProviderId.catch('claude-code').parse(s.provider),
    mode: s.mode,
    externalSessionId: s.externalSessionId,
    projectName: s.projectName,
    projectPath: s.projectPath,
    status: AgentStatus.parse(s.status),
    // Never claim a capability that isn't recorded.
    capabilities: caps.success ? caps.data : NO_CAPABILITIES,
    metadata: meta.success ? meta.data : null,
    currentTask: s.currentTask,
    startedAt: s.startedAt.toISOString(),
    lastActivityAt: s.lastActivityAt.toISOString(),
    endedAt: s.endedAt?.toISOString() ?? null,
    pinned: !!s.pinnedAt,
    archived: !!s.archivedAt,
    inputTokens: Number(s.inputTokens),
    outputTokens: Number(s.outputTokens),
  };
}

type EventRow = AgentEvent & {
  session?: (Pick<AgentSession, 'id' | 'projectName'> & { device: Pick<Device, 'name'> }) | null;
};

export function toEventDto(e: EventRow): AgentEventDto {
  return {
    id: e.id,
    sessionId: e.sessionId,
    eventType: e.eventType,
    payload: (e.payload ?? {}) as Record<string, unknown>,
    createdAt: e.createdAt.toISOString(),
    ...(e.session
      ? {
          session: {
            id: e.session.id,
            projectName: e.session.projectName,
            deviceName: e.session.device.name,
          },
        }
      : {}),
  };
}

export async function addChatPermissionDecisions(
  prisma: Pick<AppContext['prisma'], 'approval' | 'auditLog'>,
  sessionId: string,
  events: AgentEventDto[],
): Promise<void> {
  // The PC reports where the request was answered. The approval records the actual answer.
  const resolved = events.filter(
    (e) =>
      e.eventType === 'agent.permission.resolved' &&
      e.payload['outcome'] === 'remote' &&
      typeof e.payload['requestId'] === 'string',
  );
  if (resolved.length) {
    const approvals = await prisma.approval.findMany({
      where: {
        sessionId,
        requestId: { in: resolved.map((e) => String(e.payload['requestId'])) },
      },
      select: { id: true, requestId: true, decision: true },
    });
    const allowed = approvals.filter((a) => a.decision === 'allow').map((a) => a.id);
    const audit = allowed.length
      ? await prisma.auditLog.findMany({
          where: { targetType: 'approval', targetId: { in: allowed }, action: 'approval.decided' },
          select: { targetId: true, metadata: true },
        })
      : [];
    const remembered = new Set(
      audit
        .filter(
          (a) =>
            typeof (a.metadata as { rememberedForSession?: unknown } | null)?.rememberedForSession ===
            'string',
        )
        .map((a) => a.targetId),
    );
    const decisions = new Map(
      approvals.map((a) => [a.requestId, remembered.has(a.id) ? 'allow-session' : a.decision]),
    );
    for (const e of resolved) {
      const decision = decisions.get(String(e.payload['requestId']));
      if (decision) e.payload = { ...e.payload, decision };
    }
  }
}

/** Newest first; cursor = id of the last event on the previous page. */
async function eventPage(
  ctx: AppContext,
  where: Prisma.AgentEventWhereInput,
  query: unknown,
  withSession: boolean,
) {
  const { before, limit } = PageQuery.parse(query ?? {});
  const rows = await ctx.prisma.agentEvent.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}),
    ...(withSession
      ? {
          include: {
            session: { select: { id: true, projectName: true, device: { select: { name: true } } } },
          },
        }
      : {}),
  });
  const events = rows.map((r) => toEventDto(r as EventRow));
  if (typeof where.sessionId === 'string')
    await addChatPermissionDecisions(ctx.prisma, where.sessionId, events);
  return {
    events,
    nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null,
  };
}

/**
 * What a chat gained since an event the client has, oldest first; `nextCursor` is set when there is
 * more. By the order in which events were saved, not their time: a PC that was offline sends events
 * older than ones already here. Null when the event is gone (retention): the client starts afresh.
 */
async function eventsAfter(ctx: AppContext, sessionId: string, after: string, limit: number) {
  const from = await ctx.prisma.agentEvent.findFirst({
    where: { id: after, sessionId },
    select: { chatSequence: true },
  });
  if (!from?.chatSequence) return null;
  const rows = await ctx.prisma.agentEvent.findMany({
    where: { sessionId, chatSequence: { gt: from.chatSequence } },
    orderBy: { chatSequence: 'asc' },
    take: limit,
  });
  const events = rows.map((r) => toEventDto(r as EventRow));
  await addChatPermissionDecisions(ctx.prisma, sessionId, events);
  return { events, nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null };
}

export async function sessionRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const user = requireUser(ctx);
  const owned = (userId: string) => onDevicesOf(ctx.prisma, userId);

  app.get('/sessions', { preHandler: user }, async (req, reply) => {
    const q = ListQuery.safeParse(req.query ?? {});
    if (!q.success) {
      return reply.code(400).send({ error: 'invalid_request', message: q.error.issues[0]?.message });
    }
    const { scope } = q.data;
    const sessions = await ctx.prisma.agentSession.findMany({
      where: { ...(await owned(req.user!.id)), ...(scope === 'active' ? { endedAt: null } : {}) },
      include: { device: { select: { name: true } } },
      orderBy: { lastActivityAt: 'desc' },
      take: 200,
    });
    // Claude Code sometimes starts a session nobody uses (e.g. the editor's panel opened in a window
    // with no folder) that exits again: ended, nothing ever said, nothing to show or continue. Those
    // aren't chats. One still running stays (it can be messaged).
    const blank = sessions.filter((s) => s.endedAt && !s.currentTask).map((s) => s.id);
    const said = blank.length
      ? // Raw: Prisma's `distinct` reads every matching event here and drops the repeats itself.
        new Set(
          (
            (await ctx.prisma.$runCommandRaw({
              distinct: 'agent_events',
              key: 'sessionId',
              query: { sessionId: { $in: blank }, eventType: { $in: CONVERSATION_EVENTS } },
            })) as { values: string[] }
          ).values,
        )
      : new Set<string>();
    const empty = new Set(blank.filter((id) => !said.has(id)));
    return { sessions: sessions.filter((s) => !empty.has(s.id)).map(toSessionDto) };
  });

  // Pin a chat to the top of the list, or archive it out of the list (archiving unpins it).
  app.post(
    '/sessions/:id/organize',
    { preHandler: [requireTrustedOrigin(ctx), user], config: limit(ctx, 60) },
    async (req, reply) => {
      const p = IdParam.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      const body = OrganizeSessionRequest.safeParse(req.body ?? {});
      if (!body.success)
        return reply.code(400).send({ error: 'invalid_request', message: 'Pin or archive?' });
      const s = await ctx.prisma.agentSession.findFirst({
        where: { id: p.data.id, ...(await owned(req.user!.id)) },
      });
      if (!s) return reply.code(404).send({ error: 'not_found' });
      const now = ctx.now();
      const { pinned, archived } = body.data;
      const updated = await ctx.prisma.agentSession.update({
        where: { id: s.id },
        data: {
          ...(pinned !== undefined ? { pinnedAt: pinned ? now : null } : {}),
          ...(archived !== undefined ? { archivedAt: archived ? now : null } : {}),
          ...(archived ? { pinnedAt: null } : {}),
        },
        include: { device: { select: { name: true } } },
      });
      return { session: toSessionDto(updated) };
    },
  );

  app.get('/sessions/:id', { preHandler: user }, async (req, reply) => {
    const p = IdParam.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    const s = await ctx.prisma.agentSession.findFirst({
      where: { id: p.data.id, ...(await owned(req.user!.id)) },
      include: { device: { select: { name: true } } },
    });
    if (!s) return reply.code(404).send({ error: 'not_found' });
    return { session: toSessionDto(s) };
  });

  app.get('/sessions/:id/events', { preHandler: user }, async (req, reply) => {
    const p = IdParam.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    const s = await ctx.prisma.agentSession.findFirst({
      where: { id: p.data.id, ...(await owned(req.user!.id)) },
      select: { id: true },
    });
    if (!s) return reply.code(404).send({ error: 'not_found' });
    const q = PageQuery.safeParse(req.query ?? {});
    if (!q.success) {
      return reply.code(400).send({ error: 'invalid_request', message: q.error.issues[0]?.message });
    }
    const { after, before, limit: max } = q.data;
    if (after && before) {
      return reply.code(400).send({ error: 'invalid_request', message: 'before or after, not both' });
    }
    if (after) {
      const page = await eventsAfter(ctx, s.id, after, max);
      return page ?? reply.code(410).send({ error: 'cursor_gone' });
    }
    return eventPage(ctx, { sessionId: s.id }, req.query, false);
  });

  /**
   * Background workers Claude started in your chats: sub-agents and workflows, the ones still
   * running and the ones that finished in the last day. Worked out from the sessions' events, the
   * same way the apps read them (`buildWorkers` in @pocket-agent/core).
   */
  app.get('/workers', { preHandler: user }, async (req): Promise<WorkerListResponse> => {
    const now = ctx.now().getTime();
    const day = new Date(now - WORKER_WINDOW_MS);
    const sessions = await ctx.prisma.agentSession.findMany({
      where: { ...(await owned(req.user!.id)), OR: [{ endedAt: null }, { lastActivityAt: { gte: day } }] },
      orderBy: { lastActivityAt: 'desc' },
      take: 50,
      include: { device: { select: { name: true } } },
    });
    if (!sessions.length) return { workers: [] };
    // Raw: it filters on fields inside the payload, and returns only the ones buildWorkers reads (a
    // tool's output can be large). First the workers themselves, then what happened to them: nearly
    // every `agent.worker.updated` is about an ordinary background command, not a worker.
    const read = async (filter: Prisma.InputJsonObject, fields: string[]) => {
      const rows = await ctx.prisma.agentEvent.findRaw({
        filter,
        options: {
          // Newest first so the cap drops the oldest.
          sort: { createdAt: -1 },
          limit: WORKER_EVENTS_MAX,
          projection: {
            sessionId: 1,
            eventType: 1,
            createdAt: 1,
            ...Object.fromEntries(fields.map((f) => [`payload.${f}`, 1])),
          },
        },
      });
      return (rows as unknown as RawWorkerEvent[]).map((e) => ({
        id: e._id,
        sessionId: e.sessionId,
        eventType: e.eventType,
        payload: e.payload ?? {},
        createdAt: fromRawDate(e.createdAt),
      }));
    };
    const started = await read(
      {
        sessionId: { $in: sessions.map((s) => s.id) },
        createdAt: { $gte: rawDate(new Date(now - 7 * WORKER_WINDOW_MS)) },
        eventType: 'agent.tool.started',
        // Together with sessionId and createdAt: the partial index in db/indexes.ts.
        'payload.toolName': { $in: [...WORKER_TOOL_NAMES] },
      },
      START_FIELDS,
    );
    if (!started.length) return { workers: [] };
    const mine = { 'payload.toolUseId': { $in: started.map((e) => String(e.payload['toolUseId'])) } };
    const followed = await read(
      {
        sessionId: { $in: [...new Set(started.map((e) => e.sessionId))] },
        createdAt: { $gte: rawDate(started.at(-1)!.createdAt) },
        $or: [
          {
            eventType: { $in: ['agent.tool.completed', 'agent.tool.failed', 'agent.worker.updated'] },
            ...mine,
          },
          // A background worker reports back through a task notification in the conversation.
          { eventType: 'agent.output', 'payload.text': { $regex: '<task-notification>' } },
          { eventType: 'agent.session.ended' },
        ],
      },
      UPDATE_FIELDS,
    );
    // Oldest first for buildWorkers.
    const events = [...started, ...followed];
    events.sort(byPosition);
    const bySession = new Map<string, AgentEventDto[]>();
    for (const e of events) {
      const list = bySession.get(e.sessionId);
      const dto = { ...e, createdAt: e.createdAt.toISOString() };
      if (list) list.push(dto);
      else bySession.set(e.sessionId, [dto]);
    }
    const workers: WorkerListResponse['workers'] = [];
    for (const s of sessions) {
      const list = bySession.get(s.id);
      if (!list) continue;
      for (const w of buildWorkers(list)) {
        if (w.status !== 'running' && Date.parse(w.finishedAt ?? w.startedAt) < day.getTime()) continue;
        workers.push({
          ...w,
          sessionId: s.id,
          projectName: s.projectName,
          deviceName: s.device.name,
          provider: ProviderId.catch('claude-code').parse(s.provider),
        });
      }
    }
    workers.sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        Date.parse(b.startedAt) - Date.parse(a.startedAt),
    );
    return { workers: workers.slice(0, 100) };
  });

  app.get('/activity', { preHandler: user }, async (req, reply) => {
    const q = PageQuery.safeParse(req.query ?? {});
    if (!q.success) {
      return reply.code(400).send({ error: 'invalid_request', message: q.error.issues[0]?.message });
    }
    return eventPage(ctx, { ...(await owned(req.user!.id)), sessionId: { not: null } }, req.query, true);
  });

  app.get('/overview', { preHandler: user }, async (req): Promise<OverviewResponse> => {
    const userId = req.user!.id;
    const mine = await owned(userId);
    const [devices, statuses, recent] = await Promise.all([
      ctx.prisma.device.groupBy({ by: ['status'], where: { userId, revokedAt: null }, _count: true }),
      ctx.prisma.agentSession.groupBy({
        by: ['status'],
        where: { ...mine, endedAt: null },
        _count: true,
      }),
      eventPage(ctx, { ...mine, sessionId: { not: null } }, { limit: 8 }, true),
    ]);
    const count = (s: string) => statuses.find((x) => x.status === s)?._count ?? 0;
    return {
      devices: {
        online: devices.find((d) => d.status === 'Online')?._count ?? 0,
        total: devices.reduce((n, d) => n + d._count, 0),
      },
      sessions: {
        active: statuses.reduce((n, s) => n + s._count, 0),
        running: count('Running') + count('Starting'),
        waitingForInput: count('WaitingForInput'),
        waitingForPermission: count('WaitingForPermission'),
        disconnected: count('Disconnected'),
      },
      recent: recent.events,
    };
  });
}
