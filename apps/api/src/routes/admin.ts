import type { AdminUserRow, AdminUsersResponse } from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { loadUser } from '../auth/session.js';
import { limit, type AppContext } from '../context.js';

/** preHandler: 401 without a session, 403 unless the user is an admin (users.isAdmin, set in the database). */
export function requireAdmin(ctx: AppContext) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await loadUser(ctx, req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
    if (!req.user.isAdmin) return reply.code(403).send({ error: 'forbidden' });
  };
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** The admin page: every user, how they sign in, and how much they use Pocket Agent. Read only. */
export async function adminRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/admin/users', { preHandler: requireAdmin(ctx), config: limit(ctx, 30) }, async () => {
    const now = ctx.now();
    const [users, sessions, devices, chats] = await Promise.all([
      ctx.prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          email: true,
          avatarUrl: true,
          isAdmin: true,
          passwordHash: true,
          googleUid: true,
          createdAt: true,
          _count: { select: { workflows: true } },
        },
      }),
      ctx.prisma.authSession.groupBy({
        by: ['userId'],
        where: { revokedAt: null, expiresAt: { gt: now } },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
      // Removed PCs too: their chats still count; they don't count as devices.
      ctx.prisma.device.findMany({
        select: { id: true, userId: true, status: true, lastHeartbeatAt: true, revokedAt: true },
      }),
      ctx.prisma.agentSession.groupBy({ by: ['deviceId'], _count: { _all: true } }),
    ]);
    // The newest sign-in counts revoked and expired sessions too.
    const signIns = await ctx.prisma.authSession.groupBy({ by: ['userId'], _max: { createdAt: true } });

    const rows: AdminUserRow[] = users.map((u) => {
      const all = devices.filter((d) => d.userId === u.id);
      const own = all.filter((d) => !d.revokedAt);
      const seen = own
        .map((d) => d.lastHeartbeatAt)
        .filter((d): d is Date => !!d)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        avatarUrl: u.avatarUrl,
        isAdmin: u.isAdmin,
        signIn: u.googleUid && u.passwordHash ? 'both' : u.googleUid ? 'google' : 'password',
        createdAt: u.createdAt.toISOString(),
        lastSignInAt: iso(signIns.find((s) => s.userId === u.id)?._max.createdAt),
        lastSeenAt: iso(seen),
        activeSessions: sessions.find((s) => s.userId === u.id)?._count._all ?? 0,
        devices: own.length,
        devicesOnline: own.filter((d) => d.status === 'Online').length,
        chats: chats
          .filter((c) => all.some((d) => d.id === c.deviceId))
          .reduce((n, c) => n + c._count._all, 0),
        workflows: u._count.workflows,
      };
    });
    return { users: rows } satisfies AdminUsersResponse;
  });
}
