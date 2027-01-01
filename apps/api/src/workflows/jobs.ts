import { createEvent } from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { dueJob } from '../jobs/due.js';
import { notifyUser, type Bus } from '../realtime/bus.js';
import { releaseExpiredClaims } from './service.js';

/**
 * Workflow housekeeping: draft claims whose lease ran out go back to `pending`; run approvals past
 * their expiry close; cloud run history past each user's retention is deleted (D5: the PC keeps its
 * own copy, and definitions, revisions and skills are never pruned here).
 */

const RETENTION_EVERY_MS = 6 * 60 * 60 * 1000;

export async function expireAsks(ctx: AppContext & { bus: Bus }): Promise<number> {
  const due = await ctx.prisma.workflowAsk.findMany({
    where: { status: 'Pending', expiresAt: { lt: ctx.now() } },
    select: { id: true, userId: true },
    take: 500,
  });
  for (const a of due) {
    const r = await ctx.prisma.workflowAsk.updateMany({
      where: { id: a.id, status: 'Pending' },
      data: { status: 'Expired', preview: null },
    });
    if (r.count) await notifyUser(ctx.bus, a.userId, createEvent('workflow.ask.changed', { askId: a.id }));
  }
  await clearClosedAskPreviews(ctx);
  return due.length;
}

/**
 * Removes the preview of any run approval that is no longer waiting (decided, expired, cancelled,
 * closed), in case a path missed it. Runs whenever one expires, and with the job's safety passes.
 */
export async function clearClosedAskPreviews(ctx: AppContext): Promise<number> {
  const r = await ctx.prisma.workflowAsk.updateMany({
    where: {
      preview: { not: null },
      OR: [{ status: { not: 'Pending' } }, { decision: { not: null } }, { expiresAt: { lte: ctx.now() } }],
    },
    data: { preview: null },
  });
  return r.count;
}

/** Deletes runs (with their steps and logs) older than each user's retention. */
export async function pruneWorkflowHistory(ctx: AppContext): Promise<number> {
  const workflowIds = new Map<string, string[]>();
  for (const w of await ctx.prisma.workflow.findMany({ select: { id: true, userId: true } }))
    workflowIds.set(w.userId, [...(workflowIds.get(w.userId) ?? []), w.id]);
  const users = await ctx.prisma.user.findMany({
    where: { id: { in: [...workflowIds.keys()] } },
    select: { id: true, workflowHistoryRetentionDays: true },
  });
  let total = 0;
  for (const u of users) {
    const cutoff = new Date(ctx.now().getTime() - u.workflowHistoryRetentionDays * 86_400_000);
    const r = await ctx.prisma.workflowRun.deleteMany({
      where: { workflowId: { in: workflowIds.get(u.id)! }, startedAt: { lt: cutoff } },
    });
    total += r.count;
  }
  // Drafts that are finished (accepted, withdrawn, superseded) follow the same retention; open
  // drafts are never removed automatically (plan §5.6).
  for (const u of users) {
    const cutoff = new Date(ctx.now().getTime() - u.workflowHistoryRetentionDays * 86_400_000);
    await ctx.prisma.workflowDraft.deleteMany({
      where: {
        userId: u.id,
        status: { in: ['accepted', 'withdrawn', 'superseded'] },
        resolvedAt: { lt: cutoff },
      },
    });
  }
  return total;
}

export async function workflowJobs(app: FastifyInstance, ctx: AppContext & { bus: Bus }): Promise<void> {
  dueJob(app, ctx, {
    kind: 'draft-claim',
    next: async () =>
      (
        await ctx.prisma.workflowDraft.findFirst({
          where: { status: 'claimed', leaseUntil: { not: null } },
          orderBy: { leaseUntil: 'asc' },
          select: { leaseUntil: true },
        })
      )?.leaseUntil,
    run: () => releaseExpiredClaims(ctx),
  });
  dueJob(app, ctx, {
    kind: 'workflow-ask',
    next: async () =>
      (
        await ctx.prisma.workflowAsk.findFirst({
          where: { status: 'Pending' },
          orderBy: { expiresAt: 'asc' },
          select: { expiresAt: true },
        })
      )?.expiresAt,
    run: () => expireAsks(ctx),
    tidy: () => clearClosedAskPreviews(ctx),
  });
  const prune = () =>
    pruneWorkflowHistory(ctx)
      .then((n) => n && app.log.info({ deleted: n }, 'pruned old workflow runs'))
      .catch((err: unknown) => app.log.warn({ err }, 'workflow retention failed'));
  const first = setTimeout(prune, 90_000);
  const timer = setInterval(prune, RETENTION_EVERY_MS);
  app.addHook('onClose', async () => {
    clearTimeout(first);
    clearInterval(timer);
  });
}
