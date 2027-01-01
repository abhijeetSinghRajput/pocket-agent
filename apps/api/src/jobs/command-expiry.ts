import type { FastifyInstance } from 'fastify';
import { clearPreviews, expireApprovals } from '../approvals/service.js';
import { expireCommands, UNSETTLED_COMMAND, type Services } from '../commands/service.js';
import { dueJob } from './due.js';

/**
 * Closes commands and approvals nobody answered in time. `automaticExpiry: false` (tests only, like
 * the interval setting the job had before) leaves it to explicit `expireCommands` calls: a test that
 * moves a time into the past behind the job's back can then rely on nothing expiring it meanwhile.
 */
export async function commandExpiryJob(
  app: FastifyInstance,
  ctx: Services & { automaticExpiry?: boolean },
): Promise<void> {
  if (ctx.automaticExpiry === false) return;
  const earliest = { orderBy: { expiresAt: 'asc' }, select: { expiresAt: true } } as const;
  dueJob(app, ctx, {
    kind: 'command',
    next: async () =>
      (await ctx.prisma.command.findFirst({ where: UNSETTLED_COMMAND, ...earliest }))?.expiresAt,
    run: () => expireCommands(ctx),
  });
  dueJob(app, ctx, {
    kind: 'approval',
    next: async () =>
      (await ctx.prisma.approval.findFirst({ where: { status: 'Pending' }, ...earliest }))?.expiresAt,
    run: () => expireApprovals(ctx),
    // Any closed approval still holding a preview (belt and braces).
    tidy: () => clearPreviews(ctx.prisma),
  });
}
