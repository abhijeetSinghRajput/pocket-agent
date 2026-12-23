import { MarkReadRequest, RegisterPushRequest, UpdateNotificationSettings } from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit } from '../context.js';
import { rawIds } from '../db/raw.js';
import { loadSettings, notify, toNotificationDto, type NotifyServices } from '../notifications/service.js';

const PageQuery = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/** How many unread notifications older than the first page it brings along. */
const OLDER_UNREAD_CAP = 100;

export async function notificationRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  app.get('/notifications', { preHandler: user }, async (req, reply) => {
    const q = PageQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'invalid_request' });
    const userId = req.user!.id;
    const [rows, unread] = await Promise.all([
      ctx.prisma.notification.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.data.limit,
        ...(q.data.before ? { cursor: { id: q.data.before }, skip: 1 } : {}),
      }),
      ctx.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    const last = rows[rows.length - 1];
    // The first page also carries every unread notification older than it (up to a cap): the
    // count on the bell includes them, so the Unread list must be able to show them.
    const olderUnread =
      !q.data.before && last && rows.length === q.data.limit && unread > rows.filter((r) => !r.readAt).length
        ? await ctx.prisma.notification.findMany({
            // Older than the page's last row (a cursor would need that row to be unread too).
            where: {
              userId,
              readAt: null,
              OR: [{ createdAt: { lt: last.createdAt } }, { createdAt: last.createdAt, id: { lt: last.id } }],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: OLDER_UNREAD_CAP,
          })
        : [];
    return {
      notifications: [...rows, ...olderUnread].map(toNotificationDto),
      // Paging carries on from the newest page itself, not from the extra unread ones.
      nextCursor: rows.length === q.data.limit ? last!.id : null,
      unread,
    };
  });

  app.post('/notifications/read', { preHandler: [trusted, user] }, async (req, reply) => {
    const body = MarkReadRequest.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const userId = req.user!.id;
    let ids = body.data.ids;
    if (body.data.link) {
      // Matching data.link (a field inside the JSON) needs a raw query; it narrows the ids.
      ids = rawIds(
        await ctx.prisma.notification.findRaw({
          filter: {
            userId,
            readAt: null,
            'data.link': body.data.link,
            ...(ids ? { _id: { $in: ids } } : {}),
          },
          options: { projection: { _id: 1 } },
        }),
      );
    }
    await ctx.prisma.notification.updateMany({
      where: { userId, readAt: null, ...(ids ? { id: { in: ids } } : {}) },
      data: { readAt: ctx.now() },
    });
    return reply.code(204).send();
  });

  app.get('/notification-settings', { preHandler: user }, async (req) => loadSettings(ctx, req.user!.id));

  app.put('/notification-settings', { preHandler: [trusted, user] }, async (req, reply) => {
    const body = UpdateNotificationSettings.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message });
    const userId = req.user!.id;
    for (const [category, enabled] of Object.entries(body.data.categories ?? {})) {
      await ctx.prisma.notificationPreference.upsert({
        where: { userId_category: { userId, category } },
        create: { userId, category, enabled },
        update: { enabled },
      });
    }
    if (body.data.quietHours !== undefined) {
      const q = body.data.quietHours;
      if (q) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: q.timezone });
        } catch {
          return reply.code(400).send({ error: 'invalid_request', message: 'Unknown time zone' });
        }
      }
      const data = { quietStart: q?.start ?? null, quietEnd: q?.end ?? null, timezone: q?.timezone ?? 'UTC' };
      await ctx.prisma.notificationSettings.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
      });
    }
    return loadSettings(ctx, userId);
  });

  /** A browser registers for push. A token moving between accounts is re-assigned to the caller. */
  app.post(
    '/push/subscriptions',
    { preHandler: [trusted, user], config: limit(ctx, 20) },
    async (req, reply) => {
      const body = RegisterPushRequest.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      const data = {
        userId: req.user!.id,
        platform: body.data.platform,
        userAgent: body.data.userAgent?.slice(0, 300) ?? null,
        lastError: null,
      };
      await ctx.prisma.pushSubscription.upsert({
        where: { token: body.data.token },
        create: { token: body.data.token, ...data },
        update: data,
      });
      return reply.code(204).send();
    },
  );

  app.post('/push/subscriptions/remove', { preHandler: [trusted, user] }, async (req, reply) => {
    const body = z.object({ token: z.string().min(1).max(4096) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    await ctx.prisma.pushSubscription.deleteMany({ where: { token: body.data.token, userId: req.user!.id } });
    return reply.code(204).send();
  });

  app.post('/notifications/test', { preHandler: [trusted, user], config: limit(ctx, 5) }, async (req) => {
    const n = await notify(ctx, {
      userId: req.user!.id,
      category: 'test',
      title: 'Pocket Agent test notification',
      body: 'If you can see this, notifications work on this device.',
      link: '/notifications',
      dedupeKey: `test:${crypto.randomUUID()}`,
    });
    return { notification: n ? toNotificationDto(n) : null };
  });
}
