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
import { requireUser } from '../auth/session.js';
import { limit, redisKey, type AppContext } from '../context.js';
import type { Device } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';

/**
 * The Guardian's channel (G1b): read-only. A PC registers its Guardian's public key with its
 * device credentials; the Guardian then reports signed, dated, single-use heartbeats with its own
 * key (it never holds the device secret, so a broken runtime doesn't break it); the user's apps
 * read what it reported. Nothing here makes a Guardian act (that is G2, after review).
 */
export async function guardianRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const user = requireUser(ctx);

  const ed25519 = (b64: string): KeyObject | null => {
    try {
      const k = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
      return k.asymmetricKeyType === 'ed25519' ? k : null;
    } catch {
      return null;
    }
  };

  app.post(GUARDIAN_KEY_PATH, { config: limit(ctx, 10) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok)
      return reply.code(401).send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
    const body = GuardianKeyRequest.safeParse(req.body);
    if (!body.success || !ed25519(body.data.publicKey))
      return reply.code(400).send({ error: 'invalid_request', message: 'Not an Ed25519 public key.' });
    await ctx.prisma.device.update({
      where: { id: auth.device.id },
      data: {
        guardianPublicKey: body.data.publicKey,
        guardianKeyAt: ctx.now(),
        guardianVersion: body.data.guardianVersion,
        // A new key: what the previous one reported no longer stands.
        guardianSeenAt: null,
        guardianHealth: null,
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
    if (!auth.ok)
      return reply.code(401).send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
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
    const key = device?.guardianPublicKey ? ed25519(device.guardianPublicKey) : null;
    // The signature over the exact payload text, with this device's registered key.
    const signed =
      !!key &&
      verify(null, Buffer.from(body.data.payload, 'utf8'), key, Buffer.from(body.data.signature, 'base64'));
    if (!device || !signed) return unauthorized();
    if (device.revokedAt) return reply.code(401).send({ error: 'device_revoked' });
    const now = ctx.now().getTime();
    if (Math.abs(Date.parse(hb.data.ts) - now) > GUARDIAN_CLOCK_SKEW_MS)
      return reply.code(400).send({ error: 'clock_skew', serverTime: new Date(now).toISOString() });
    // Single use: a copied heartbeat (a replay) is refused.
    const fresh = await ctx.redis.set(
      redisKey(ctx, 'guardian-nonce', device.id, hb.data.nonce),
      '1',
      'PX',
      2 * GUARDIAN_CLOCK_SKEW_MS,
      'NX',
    );
    if (fresh !== 'OK') return reply.code(409).send({ error: 'replayed' });
    await ctx.prisma.device.update({
      where: { id: device.id },
      data: {
        guardianSeenAt: new Date(now),
        guardianVersion: hb.data.health.guardian.version,
        guardianHealth: hb.data.health,
      },
    });
    return reply.send({ ok: true, nextInMs: GUARDIAN_HEARTBEAT_MS });
  });

  app.get('/devices/:id/guardian', { preHandler: user, config: limit(ctx, 60) }, async (req, reply) => {
    const id = z.uuid().safeParse((req.params as { id?: unknown }).id);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const device = await ctx.prisma.device.findFirst({ where: { id: id.data, userId: req.user!.id } });
    if (!device) return reply.code(404).send({ error: 'not_found' });
    return reply.send({ guardian: guardianView(device, ctx.now().getTime()) });
  });
}

export function guardianView(
  d: Pick<Device, 'guardianPublicKey' | 'guardianSeenAt' | 'guardianVersion' | 'guardianHealth'>,
  now: number,
): GuardianView {
  const health = GuardianHealth.safeParse(d.guardianHealth);
  return {
    enabled: !!d.guardianPublicKey,
    reachable:
      !!d.guardianPublicKey && !!d.guardianSeenAt && now - d.guardianSeenAt.getTime() < GUARDIAN_REACHABLE_MS,
    seenAt: d.guardianSeenAt?.toISOString() ?? null,
    version: d.guardianVersion ?? null,
    health: health.success ? health.data : null,
  };
}
