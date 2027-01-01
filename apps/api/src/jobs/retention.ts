import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { deleteAgentEvents } from '../db/cascade.js';
import { wakeChatProjection } from './chat-projection.js';
import { pruneGuardianActions } from '../routes/guardian-actions.js';

const EVERY_MS = 6 * 60 * 60 * 1000;
/** Small enough for one transaction on a shared Atlas cluster. */
const BATCH = 1_000;

const cutoffOf = (ctx: AppContext) =>
  new Date(ctx.now().getTime() - ctx.env.EVENT_RETENTION_DAYS * 86_400_000);

/**
 * Deletes agent events older than EVENT_RETENTION_DAYS, in batches. Events of archived chats are
 * kept for good (owner decision 2026-12-23); un-archiving a chat puts it back under the rule.
 * Audit logs are never pruned.
 */
export async function pruneEvents(ctx: AppContext): Promise<number> {
  const cutoff = cutoffOf(ctx);
  let total = 0;
  for (;;) {
    // Read again for every batch, so a chat archived while this runs is kept from then on.
    const archived = (
      await ctx.prisma.agentSession.findMany({ where: { archivedAt: { not: null } }, select: { id: true } })
    ).map(({ id }) => id);
    const ids = await ctx.prisma.agentEvent.findMany({
      where: {
        createdAt: { lt: cutoff },
        // An event without a chat belongs to no archived one (`notIn` alone would skip null).
        ...(archived.length ? { OR: [{ sessionId: null }, { sessionId: { notIn: archived } }] } : {}),
      },
      select: { id: true, sessionId: true },
      take: BATCH,
    });
    if (!ids.length) return total;
    const eventIds = ids.map((x) => x.id);
    const count = ctx.env.CHAT_PROJECTION_SHADOW_ENABLED
      ? await ctx.prisma.$transaction(
          async (tx) => {
            const sessions = [...new Set(ids.flatMap(({ sessionId }) => (sessionId ? [sessionId] : [])))];
            // Fence in-flight replays before removing their source rows. Only replay previously queued chats.
            await tx.chatProjectionWork.updateMany({
              where: { sessionId: { in: sessions } },
              data: { revision: { increment: 1 }, pending: true, fullReplay: true },
            });
            return deleteAgentEvents(tx, eventIds);
          },
          { timeout: 30_000 },
        )
      : await deleteAgentEvents(ctx.prisma, eventIds);
    wakeChatProjection(ctx.prisma);
    total += count;
  }
}

/** Deletes notifications older than EVENT_RETENTION_DAYS (read or not). */
export async function pruneNotifications(ctx: AppContext): Promise<number> {
  const r = await ctx.prisma.notification.deleteMany({ where: { createdAt: { lt: cutoffOf(ctx) } } });
  return r.count;
}

export async function retentionJob(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const run = async () => {
    await pruneEvents(ctx)
      .then((n) => n && app.log.info({ deleted: n }, 'pruned old agent events'))
      .catch((err: unknown) => app.log.warn({ err }, 'event retention failed'));
    await pruneNotifications(ctx)
      .then((n) => n && app.log.info({ deleted: n }, 'pruned old notifications'))
      .catch((err: unknown) => app.log.warn({ err }, 'notification retention failed'));
    // Guardian actions: 30 days of history, 24 hours of diagnostics bundles (whatever the flag says now).
    await pruneGuardianActions(ctx)
      .then((n) => n && app.log.info({ pruned: n }, 'pruned old Guardian actions and diagnostics'))
      .catch((err: unknown) => app.log.warn({ err }, 'Guardian action retention failed'));
  };
  const first = setTimeout(() => void run(), 60_000);
  const timer = setInterval(() => void run(), EVERY_MS);
  app.addHook('onClose', async () => {
    clearTimeout(first);
    clearInterval(timer);
  });
}
