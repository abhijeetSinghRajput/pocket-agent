import {
  GUARDIAN_CLOCK_SKEW_MS,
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
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateDevice } from '../auth/device-auth.js';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, redisKey, type AppContext } from '../context.js';
import type { Device } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';

/**
 * The Guardian's channel (G1b): read-only. A PC registers its Guardian's public key with its
 * device credentials; the Guardian then reports signed, dated, single-use heartbeats with its own
 * key (it never holds the device secret, so a broken runtime doesn't break it); the owner's apps
 * read what it reported, and can turn the Guardian off. Nothing here makes a Guardian act (G2).
 */
export async function guardianRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  const ed25519 = (b64: string | null | undefined): KeyObject | null => {
    if (!b64) return null;
    try {
      const k = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
      return k.asymmetricKeyType === 'ed25519' ? k : null;
    } catch {
      return null;
    }
  };
  const deviceAuthFailed = (reason: string) => ({
    error: reason === 'revoked' ? 'device_revoked' : 'unauthorized',
  });

  app.post(GUARDIAN_KEY_PATH, { config: limit(ctx, 10) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok) return reply.code(401).send(deviceAuthFailed(auth.reason));
    const body = GuardianKeyRequest.safeParse(req.body);
    if (!body.success || !ed25519(body.data.publicKey))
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
        guardianLastTs: null,
      },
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

  app.post(GUARDIAN_HEARTBEAT_PATH, { config: limit(ctx, 20), bodyLimit: 32_768 }, async (req, reply) => {
    const unauthorized = () => reply.code(401).send({ error: 'unauthorized' });
    const body = GuardianHeartbeatRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    let raw: unknown;
    try {
      raw = JSON.parse(body.data.payload);
    } catch {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const hb = GuardianHeartbeatPayload.safeParse(raw);
    if (!hb.success) return reply.code(400).send({ error: 'invalid_request' });
    const device = await ctx.prisma.device.findUnique({ where: { id: hb.data.deviceId } });
    if (!device) return unauthorized();
    /** The signature over the exact payload text, with the given key. */
    const signedBy = (b64: string | null | undefined) => {
      const key = ed25519(b64);
      return (
        !!key &&
        verify(null, Buffer.from(body.data.payload, 'utf8'), key, Buffer.from(body.data.signature, 'base64'))
      );
    };
    // Told only to the real Guardian (its own signature): its owner turned it off in the app.
    if (!device.guardianPublicKey && device.guardianRevokedAt && signedBy(device.guardianRevokedKey))
      return reply.code(401).send({ error: 'guardian_revoked' });
    if (!signedBy(device.guardianPublicKey)) return unauthorized();
    // The PC was removed from the account (only its own signed Guardian learns it).
    if (device.revokedAt) return reply.code(401).send({ error: 'device_revoked' });
    const now = ctx.now().getTime();
    if (Math.abs(Date.parse(hb.data.ts) - now) > GUARDIAN_CLOCK_SKEW_MS)
      return reply.code(400).send({ error: 'clock_skew', serverTime: new Date(now).toISOString() });
    // Single use, twice over. The nonce (fast, shared by every API instance through Redis)...
    const fresh = await ctx.redis.set(
      redisKey(ctx, 'guardian-nonce', device.id, hb.data.nonce),
      '1',
      'PX',
      2 * GUARDIAN_CLOCK_SKEW_MS,
      'NX',
    );
    if (fresh !== 'OK') return reply.code(409).send({ error: 'replayed' });
    // ...and newer than every heartbeat accepted so far, in one conditional write: refused on any
    // instance, even after the nonce store was lost (Redis restarted or flushed).
    const ts = new Date(hb.data.ts);
    const accepted = await ctx.prisma.device.updateMany({
      where: {
        id: device.id,
        guardianPublicKey: device.guardianPublicKey,
        OR: [{ guardianLastTs: { isSet: false } }, { guardianLastTs: null }, { guardianLastTs: { lt: ts } }],
      },
      data: {
        guardianLastTs: ts,
        guardianSeenAt: new Date(now),
        guardianVersion: hb.data.health.guardian.version,
        guardianHealth: hb.data.health,
      },
    });
    if (accepted.count === 0) return reply.code(409).send({ error: 'replayed' });
    return reply.send({ ok: true, nextInMs: GUARDIAN_HEARTBEAT_MS });
  });

  const owned = async (params: unknown, userId: string) => {
    const id = z.uuid().safeParse((params as { id?: unknown }).id);
    if (!id.success) return null;
    return ctx.prisma.device.findFirst({ where: { id: id.data, userId } });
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
      });
      await audit(ctx.prisma, {
        userId: device.userId,
        actorType: 'user',
        actorId: req.user!.id,
        action: 'guardian.revoked',
        targetType: 'device',
        targetId: device.id,
      });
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
