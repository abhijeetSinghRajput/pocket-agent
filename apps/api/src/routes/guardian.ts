import {
  GUARDIAN_HEARTBEAT_MS,
  GUARDIAN_HEARTBEAT_PATH,
  GUARDIAN_KEY_PATH,
  GUARDIAN_REACHABLE_MS,
  GuardianHealth,
  GuardianHeartbeatPayload,
  GuardianHeartbeatRequest,
  GuardianKeyRequest,
  type GuardianView,
} from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateDevice } from '../auth/device-auth.js';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit } from '../context.js';
import { NO_MIRROR } from '../db/device-fields.js';
import type { Device } from '../generated/prisma/client.js';
import { ed25519PublicKey, verifyGuardianSigned } from '../guardian/signed.js';
import { audit } from '../lib/audit.js';
import { MACHINE_HEADERS } from '../lib/headers.js';
import { notify, type NotifyServices } from '../notifications/service.js';

/**
 * The Guardian's channel (G1b): read-only. A PC registers its Guardian's public key with its
 * device credentials; the Guardian then reports signed, dated, single-use heartbeats with its own
 * key (it never holds the device secret, so a broken runtime doesn't break it); the owner's apps
 * read what it reported, and can turn the Guardian off. Nothing here makes a Guardian act (G2).
 */
export async function guardianRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  const deviceAuthFailed = (reason: string) => ({
    error: reason === 'revoked' ? 'device_revoked' : 'unauthorized',
  });

  app.post(GUARDIAN_KEY_PATH, { config: limit(ctx, 10) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok) return reply.code(401).send(deviceAuthFailed(auth.reason));
    const body = GuardianKeyRequest.safeParse(req.body);
    if (!body.success || !ed25519PublicKey(body.data.publicKey))
      return reply.code(400).send({ error: 'invalid_request', message: 'Not an Ed25519 public key.' });
    // Turned off by the owner in the app: the PC can't turn it back on by itself.
    if (auth.device.guardianRevokedAt)
      return reply
        .code(403)
        .send({ error: 'guardian_revoked', message: 'The Guardian was turned off in the app.' });
    await ctx.prisma.device.update({
      where: { id: auth.device.id },
      data: {
        guardianPublicKey: body.data.publicKey,
        guardianKeyAt: ctx.now(),
        guardianVersion: body.data.guardianVersion,
        // A new key: what the previous one reported no longer stands.
        guardianSeenAt: null,
        guardianHealth: null,
        // Both signed channels start again from the new key (heartbeats and polls).
        guardianLastTs: null,
        guardianPollLastTs: null,
      },
      select: { id: true },
    });
    await audit(ctx.prisma, {
      userId: auth.device.userId,
      actorType: 'device',
      actorId: auth.device.id,
      action: 'guardian.key_registered',
      targetType: 'device',
      targetId: auth.device.id,
    });
    return reply.code(204).send();
  });

  app.delete(GUARDIAN_KEY_PATH, { config: limit(ctx, 10) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok) return reply.code(401).send(deviceAuthFailed(auth.reason));
    await ctx.prisma.device.update({
      where: { id: auth.device.id },
      data: { guardianPublicKey: null, guardianKeyAt: null, guardianSeenAt: null, guardianHealth: null },
      select: { id: true },
    });
    await audit(ctx.prisma, {
      userId: auth.device.userId,
      actorType: 'device',
      actorId: auth.device.id,
      action: 'guardian.key_removed',
      targetType: 'device',
      targetId: auth.device.id,
    });
    return reply.code(204).send();
  });

  app.post(
    GUARDIAN_HEARTBEAT_PATH,
    { ...MACHINE_HEADERS, config: limit(ctx, 20), bodyLimit: 32_768 },
    async (req, reply) => {
      const r = await verifyGuardianSigned(ctx, req.body, GuardianHeartbeatPayload, {
        maxPayload: GuardianHeartbeatRequest.shape.payload.maxLength ?? 16_384,
        monotonic: 'guardianLastTs',
        accept: (hb, now) => ({
          guardianSeenAt: now,
          guardianVersion: hb.health.guardian.version,
          guardianHealth: hb.health,
        }),
      });
      if (!r.ok) return reply.code(r.status).send(r.body);
      return reply.send({ ok: true, nextInMs: GUARDIAN_HEARTBEAT_MS });
    },
  );

  const owned = async (params: unknown, userId: string) => {
    const id = z.uuid().safeParse((params as { id?: unknown }).id);
    if (!id.success) return null;
    return ctx.prisma.device.findFirst({ where: { id: id.data, userId }, omit: NO_MIRROR });
  };

  // The owner turns the PC's Guardian off from the app (a lost PC, or not wanted): its key stops
  // counting at once, the Guardian is told on its next heartbeat and turns itself off, and the PC
  // can't register a key again until the owner allows it.
  app.post(
    '/devices/:id/guardian/revoke',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const device = await owned(req.params, req.user!.id);
      if (!device) return reply.code(404).send({ error: 'not_found' });
      await ctx.prisma.device.update({
        where: { id: device.id },
        data: {
          guardianRevokedAt: ctx.now(),
          guardianRevokedKey: device.guardianPublicKey ?? device.guardianRevokedKey,
          guardianPublicKey: null,
          guardianKeyAt: null,
          guardianHealth: null,
        },
        select: { id: true },
      });
      await audit(ctx.prisma, {
        userId: device.userId,
        actorType: 'user',
        actorId: req.user!.id,
        action: 'guardian.revoked',
        targetType: 'device',
        targetId: device.id,
      });
      const at = ctx.now();
      await notify(ctx, {
        userId: device.userId,
        category: 'pc_guardian',
        title: 'The Guardian on your PC was turned off',
        body: `It was turned off for ${device.name} from your account. Not you? Sign out of other devices and allow it again.`,
        subtitle: device.name,
        group: `device:${device.id}`,
        link: '/devices',
        dedupeKey: `guardian-revoked:${device.id}:${at.toISOString()}`,
      }).catch((err: unknown) => req.log.warn({ err }, 'guardian revoked notification failed'));
      return reply.code(204).send();
    },
  );

  app.post(
    '/devices/:id/guardian/allow',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const device = await owned(req.params, req.user!.id);
      if (!device) return reply.code(404).send({ error: 'not_found' });
      await ctx.prisma.device.update({
        where: { id: device.id },
        data: { guardianRevokedAt: null, guardianRevokedKey: null },
        select: { id: true },
      });
      await audit(ctx.prisma, {
        userId: device.userId,
        actorType: 'user',
        actorId: req.user!.id,
        action: 'guardian.allowed',
        targetType: 'device',
        targetId: device.id,
      });
      return reply.code(204).send();
    },
  );

  app.get('/devices/:id/guardian', { preHandler: user, config: limit(ctx, 60) }, async (req, reply) => {
    const device = await owned(req.params, req.user!.id);
    if (!device) return reply.code(404).send({ error: 'not_found' });
    return reply.send({ guardian: guardianView(device, ctx.now().getTime()) });
  });
}

export function guardianView(
  d: Pick<
    Device,
    | 'guardianPublicKey'
    | 'guardianSeenAt'
    | 'guardianVersion'
    | 'guardianHealth'
    | 'guardianRevokedAt'
    | 'status'
    | 'lastHeartbeatAt'
    | 'revokedAt'
  >,
  now: number,
): GuardianView {
  const health = GuardianHealth.safeParse(d.guardianHealth);
  const fresh = !!d.guardianSeenAt && now - d.guardianSeenAt.getTime() < GUARDIAN_REACHABLE_MS;
  const status: GuardianView['status'] = d.revokedAt
    ? 'device-revoked'
    : d.guardianRevokedAt
      ? 'revoked'
      : !d.guardianPublicKey
        ? 'off'
        : !d.guardianSeenAt
          ? 'never-seen'
          : fresh
            ? 'reachable'
            : 'stale';
  return {
    enabled: !!d.guardianPublicKey,
    status,
    reachable: status === 'reachable',
    seenAt: d.guardianSeenAt?.toISOString() ?? null,
    version: d.guardianVersion ?? null,
    health: health.success ? health.data : null,
    // Independent of the Guardian: the runtime's own connection.
    runtime: {
      online: d.status === 'Online' && !d.revokedAt,
      lastSeenAt: d.lastHeartbeatAt?.toISOString() ?? null,
    },
  };
}
