import type { FastifyInstance } from 'fastify';
import { clearPreviews, expireApprovals } from '../approvals/service.js';
import { expireCommands, UNSETTLED_COMMAND, type Services } from '../commands/service.js';
import { dueJob } from './due.js';

/** Closes commands and approvals nobody answered in time. */
export async function commandExpiryJob(app: FastifyInstance, ctx: Services): Promise<void> {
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
