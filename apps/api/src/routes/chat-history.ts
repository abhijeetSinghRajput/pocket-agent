import { activityConnectorHandles, separateUncorrelatedToolResult } from '@pocket-agent/core';
import { ChatActivitySummary } from '@pocket-agent/protocol';
import { AttachmentRef } from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/session.js';
import type { AppContext } from '../context.js';
import type { Prisma } from '../generated/prisma/client.js';
import { replayNextChatProjection } from '../jobs/chat-projection.js';
import { addChatPermissionDecisions, toEventDto } from './sessions.js';

const PAGE_SIZE = 30;
const messageAttachments = z.array(AttachmentRef);
const sessionParam = z.object({ id: z.uuid() });
const detailParam = sessionParam.extend({ turnId: z.uuid() });
const blockParam = sessionParam.extend({ blockId: z.uuid() });
const cursor = z
  .string()
  .max(64)
  .transform((value, ctx) => {
    const [time, id, extra] = value.split('~');
    const timestamp = Number(time);
    if (
      !time ||
      !Number.isSafeInteger(timestamp) ||
      !Number.isFinite(new Date(timestamp).getTime()) ||
      !z.uuid().safeParse(id).success ||
      extra !== undefined
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid history cursor' });
      return z.NEVER;
    }
    return { createdAt: new Date(timestamp), id: id! };
  });
const pageQuery = z.object({
  before: cursor.optional(),
  from: cursor.optional(),
  since: z
    .string()
    .regex(/^\d{1,24}$/)
    .optional(),
});
const encode = ({ id, createdAt }: { id: string; createdAt: Date }) => `${createdAt.getTime()}~${id}`;
const newest = [{ createdAt: 'desc' }, { id: 'desc' }] as const;

async function replyUsage(tx: Prisma.TransactionClient, turnIds: string[]) {
  if (!turnIds.length) return new Map();
  const rows = await tx.$queryRaw<{ id: string; input: bigint; output: bigint }[]>`
    WITH replies AS (
      SELECT DISTINCT ON ("turnId") "turnId", id FROM chat_messages
      WHERE "turnId" = ANY(${turnIds}::uuid[]) AND role = 'assistant' AND NOT "isProgress"
      ORDER BY "turnId", "createdAt" DESC, id DESC
    )
    SELECT replies.id, sum((event.payload->>'inputTokens')::bigint)::bigint AS input,
      sum((event.payload->>'outputTokens')::bigint)::bigint AS output
    FROM replies JOIN chat_turn_events link ON link."turnId" = replies."turnId"
      JOIN agent_events event ON event.id = link."eventId"
    WHERE event."eventType" = 'agent.turn.usage'
    GROUP BY replies.id
  `;
  return new Map(rows.map(({ id, input, output }) => [id, { input: Number(input), output: Number(output) }]));
}

function enabled(ctx: AppContext, req: FastifyRequest) {
  return (
    ctx.env.CHAT_PROJECTION_SHADOW_ENABLED &&
    (req.headers['x-pocket-agent-client'] === 'mobile'
      ? ctx.env.CHAT_PROJECTED_HISTORY_ANDROID
      : ctx.env.CHAT_PROJECTED_HISTORY_WEB)
  );
}

export async function chatHistoryRoutes(app: FastifyInstance, ctx: AppContext) {
  const user = requireUser(ctx);
  app.get('/sessions/:id/messages', { preHandler: user }, async (req, reply) => {
    const params = sessionParam.safeParse(req.params);
    const query = pageQuery.safeParse(req.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_request' });
    const sessionId = params.data.id;
    const session = await ctx.prisma.agentSession.findFirst({
      where: { id: sessionId, device: { userId: req.user!.id } },
      select: { id: true },
    });
    if (!session) return reply.code(404).send({ error: 'not_found' });
    if (!enabled(ctx, req)) return { status: 'disabled' };

    const { before, from, since } = query.data;
    // The background job folds new events into the history every 2 s, but the app asks right after
    // a live event: Claude's last reply would arrive seconds after its "waiting" status (and the
    // reply chips). A chat already built with new events waiting is brought up to date here first;
    // a first-time build stays with the job. If this fails, the job still catches up.
    if (!before) {
      const behind = await ctx.prisma.chatProjectionWork.findFirst({
        where: { sessionId, pending: true, timelineReady: true, availableAt: { lte: ctx.now() } },
        select: { sessionId: true },
      });
      if (behind) {
        await replayNextChatProjection(ctx, {
          sessionId,
          incremental: ctx.env.CHAT_PROJECTION_INCREMENTAL_ENABLED,
        }).catch(() => undefined);
      }
    }
    const response = await ctx.prisma.$transaction(
      async (tx) => {
        const work = await tx.chatProjectionWork.findUnique({
          where: { sessionId },
          select: { appliedRevision: true, timelineReady: true, pending: true },
        });
        if (!work) return null;
        if (!work.timelineReady || !work.appliedRevision)
          return work.pending ? { status: 'preparing' } : null;
        const revision = String(work.appliedRevision);
        const context = before
          ? []
          : (
              await Promise.all(
                ['agent.grants.updated', 'agent.session.updated', 'agent.session.started'].map((eventType) =>
                  tx.agentEvent.findFirst({ where: { sessionId, eventType }, orderBy: [...newest] }),
                ),
              )
            ).flatMap((event) => (event ? [toEventDto(event)] : []));
        if (!before && revision === since) return { status: 'unchanged', context };

        const filters: Prisma.ChatMessageWhereInput[] = [];
        if (before)
          filters.push({
            OR: [
              { createdAt: { lt: before.createdAt } },
              { createdAt: before.createdAt, id: { lt: before.id } },
            ],
          });
        if (from)
          filters.push({
            OR: [{ createdAt: { gt: from.createdAt } }, { createdAt: from.createdAt, id: { gte: from.id } }],
          });
        const rows = await tx.chatMessage.findMany({
          where: { sessionId, AND: filters },
          orderBy: [...newest],
          take: PAGE_SIZE + 1,
        });
        const messages = rows.slice(0, PAGE_SIZE);
        const oldest = messages.at(-1);
        const ids = [...new Set(messages.flatMap((message) => (message.turnId ? [message.turnId] : [])))];
        // The message cursor defines the display window, but the timeline table defines ordering.
        const lower = rows.length > PAGE_SIZE ? oldest : from;
        const timelineBounds: Prisma.ChatTimelineEntryWhereInput[] = [];
        if (before)
          timelineBounds.push({
            OR: [
              { createdAt: { lt: before.createdAt } },
              { createdAt: before.createdAt, id: { lt: before.id } },
            ],
          });
        if (lower)
          timelineBounds.push({
            OR: [
              { createdAt: { gt: lower.createdAt } },
              { createdAt: lower.createdAt, id: { gte: lower.id } },
            ],
          });
        const entries = await tx.chatTimelineEntry.findMany({
          where: { sessionId, AND: timelineBounds },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true, kind: true, createdAt: true, summary: true, eventIds: true },
        });
        const boundaryIds = entries.filter((entry) => entry.kind === 'event').map((entry) => entry.id);
        const summaries = new Map(
          entries.flatMap((entry) =>
            entry.kind === 'activity' ? [[entry.id, ChatActivitySummary.parse(entry.summary)] as const] : [],
          ),
        );
        const oldEventIds = entries.flatMap((entry) =>
          summaries.has(entry.id) && summaries.get(entry.id)?.connectors === undefined ? entry.eventIds : [],
        );
        const [usage, records, oldEvents] = await Promise.all([
          replyUsage(tx, ids),
          boundaryIds.length ? tx.agentEvent.findMany({ where: { id: { in: boundaryIds }, sessionId } }) : [],
          oldEventIds.length
            ? tx.agentEvent.findMany({
                where: { id: { in: oldEventIds }, sessionId },
                select: { id: true, payload: true },
              })
            : [],
        ]);
        const oldToolNames = new Map(
          oldEvents.map(({ id, payload }) => [
            id,
            payload && typeof payload === 'object' && 'toolName' in payload ? payload.toolName : undefined,
          ]),
        );
        const boundaryEvents = records.map(toEventDto);
        await addChatPermissionDecisions(tx, sessionId, boundaryEvents);
        const byId = new Map(boundaryEvents.map((event) => [event.id, event]));
        const timeline = entries.map((entry) => {
          const { id, kind } = entry;
          if (kind === 'message') return { id, kind };
          if (kind === 'event') return { id, kind, event: byId.get(id)! };
          return {
            id,
            kind: 'activity',
            at: entry.createdAt.toISOString(),
            summary: {
              ...summaries.get(id)!,
              connectors:
                summaries.get(id)?.connectors ??
                activityConnectorHandles(entry.eventIds.map((id) => oldToolNames.get(id))),
            },
          };
        });
        return {
          status: 'ready',
          revision,
          context,
          timeline,
          oldestCursor: oldest ? encode(oldest) : null,
          nextCursor: oldest && rows.length > PAGE_SIZE ? encode(oldest) : null,
          messages: messages.map((message) => {
            const attachments = messageAttachments.safeParse(message.attachments);
            return {
              id: message.id,
              at: message.createdAt.toISOString(),
              role: message.role,
              text: message.text,
              tokens: usage.get(message.id),
              ...(attachments.success ? { attachments: attachments.data } : {}),
            };
          }),
          turns: [],
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    if (response) return response;
    // Concurrent first opens share a single backfill job. Queue it outside the snapshot transaction.
    await ctx.prisma.$transaction(async (tx) => {
      await tx.chatProjectionWork.updateMany({
        where: { sessionId, timelineReady: false, pending: false },
        data: { pending: true, fullReplay: true, revision: { increment: 1 } },
      });
      await tx.chatProjectionWork.createMany({ data: [{ sessionId }], skipDuplicates: true });
    });
    return { status: 'preparing' };
  });

  app.get('/sessions/:id/activities/:blockId', { preHandler: user }, async (req, reply) => {
    const params = blockParam.safeParse(req.params);
    const query = z.object({ version: z.string().max(128).optional() }).safeParse(req.query);
    if (!params.success || !enabled(ctx, req)) return reply.code(404).send({ error: 'not_found' });
    if (!query.success) return reply.code(400).send({ error: 'invalid_request' });
    const { id: sessionId, blockId } = params.data;
    const result = await ctx.prisma.$transaction(
      async (tx) => {
        const block = await tx.chatTimelineEntry.findFirst({
          where: { id: blockId, sessionId, kind: 'activity', session: { device: { userId: req.user!.id } } },
          select: { summary: true, eventIds: true },
        });
        if (!block) return null;
        if (query.data.version && ChatActivitySummary.parse(block.summary).version !== query.data.version)
          return 'changed';
        const events = await tx.agentEvent.findMany({
          where: { sessionId, id: { in: block.eventIds } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { projectedTurnEvent: { select: { turnId: true } } },
        });
        return {
          events: events.map((event) =>
            separateUncorrelatedToolResult(toEventDto(event), !!event.projectedTurnEvent),
          ),
          progressIds: [],
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    if (!result) return reply.code(404).send({ error: 'not_found' });
    if (result === 'changed') return reply.code(409).send({ error: 'activity_changed' });
    return result;
  });

  app.get('/sessions/:id/turns/:turnId/activity', { preHandler: user }, async (req, reply) => {
    const params = detailParam.safeParse(req.params);
    if (!params.success || !enabled(ctx, req)) return reply.code(404).send({ error: 'not_found' });
    const { id: sessionId, turnId } = params.data;
    const turn = await ctx.prisma.chatTurn.findFirst({
      where: { id: turnId, sessionId, session: { device: { userId: req.user!.id } } },
      select: {
        events: { orderBy: [{ createdAt: 'asc' }, { eventId: 'asc' }], select: { event: true } },
        messages: { where: { isProgress: true }, select: { id: true } },
      },
    });
    if (!turn) return reply.code(404).send({ error: 'not_found' });
    const events = turn.events.map(({ event }) => toEventDto(event));
    await addChatPermissionDecisions(ctx.prisma, sessionId, events);
    return { events, progressIds: turn.messages.map(({ id }) => id) };
  });
}
