import { GUARDIAN_CLOCK_SKEW_MS } from '@pocket-agent/protocol';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { redisKey, type AppContext } from '../context.js';
import type { Device, Prisma } from '../generated/prisma/client.js';

/** An Ed25519 public key (DER SPKI, base64), or null when it isn't one. */
export function ed25519PublicKey(b64: string | null | undefined): KeyObject | null {
  if (!b64) return null;
  try {
    const k = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch {
    return null;
  }
}

/** What every Guardian-signed payload carries. */
type Stamped = { deviceId: string; ts: string; nonce: string };

/** The newest-accepted time a kind of signed request must beat (one per channel, see schema.prisma). */
export type MonotonicField = 'guardianLastTs' | 'guardianPollLastTs';

export type GuardianSigned<T> =
  | { ok: true; device: Device; data: T; now: Date }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * Checks a request the Guardian signed with its own key: `{ payload, signature }`, where payload is
 * JSON text and signature its Ed25519 signature (base64). In order: the payload parses as `schema`;
 * the device exists; the signature is by its current Guardian key (a revoked Guardian, proven by
 * its revoked key's signature, is told `guardian_revoked`); the device isn't revoked (told
 * `device_revoked`, again only to its signed Guardian); `ts` is within the clock skew; the nonce
 * is new (Redis, shared by every API instance); and, when `monotonic` is given, `ts` is newer than
 * every one accepted so far, in one conditional write that also applies `accept` (holds on every
 * instance at once, and after the nonce store was lost).
 */
export async function verifyGuardianSigned<T extends Stamped>(
  ctx: AppContext,
  rawBody: unknown,
  schema: z.ZodType<T>,
  opts: {
    maxPayload: number;
    monotonic?: MonotonicField;
    /** Written together with the monotonic time (e.g. presence). */
    accept?: (data: T, now: Date) => Prisma.DeviceUpdateManyMutationInput;
  },
): Promise<GuardianSigned<T>> {
  const fail = (status: number, body: Record<string, unknown>) => ({ ok: false as const, status, body });
  const invalid = () => fail(400, { error: 'invalid_request' });
  const unauthorized = () => fail(401, { error: 'unauthorized' });
  const body = z
    .object({
      payload: z.string().max(opts.maxPayload),
      signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
    })
    .safeParse(rawBody);
  if (!body.success) return invalid();
  let raw: unknown;
  try {
    raw = JSON.parse(body.data.payload);
  } catch {
    return invalid();
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return invalid();
  const data = parsed.data;
  const device = await ctx.prisma.device.findUnique({ where: { id: data.deviceId } });
  if (!device) return unauthorized();
  /** The signature over the exact payload text, with the given key. */
  const signedBy = (b64: string | null | undefined) => {
    const key = ed25519PublicKey(b64);
    return (
      !!key &&
      verify(null, Buffer.from(body.data.payload, 'utf8'), key, Buffer.from(body.data.signature, 'base64'))
    );
  };
  // Told only to the real Guardian (its own signature): its owner turned it off in the app.
  if (!device.guardianPublicKey && device.guardianRevokedAt && signedBy(device.guardianRevokedKey))
    return fail(401, { error: 'guardian_revoked' });
  if (!signedBy(device.guardianPublicKey)) return unauthorized();
  // The PC was removed from the account (only its own signed Guardian learns it).
  if (device.revokedAt) return fail(401, { error: 'device_revoked' });
  const now = ctx.now();
  if (Math.abs(Date.parse(data.ts) - now.getTime()) > GUARDIAN_CLOCK_SKEW_MS)
    return fail(400, { error: 'clock_skew', serverTime: now.toISOString() });
  // Single use, twice over. The nonce (fast, shared by every API instance through Redis)...
  const fresh = await ctx.redis.set(
    redisKey(ctx, 'guardian-nonce', device.id, data.nonce),
    '1',
    'PX',
    2 * GUARDIAN_CLOCK_SKEW_MS,
    'NX',
  );
  if (fresh !== 'OK') return fail(409, { error: 'replayed' });
  if (opts.monotonic) {
    // ...and newer than every one accepted so far, in one conditional write: refused on any
    // instance, even after the nonce store was lost (Redis restarted or flushed).
    const field = opts.monotonic;
    const ts = new Date(data.ts);
    const accepted = await ctx.prisma.device.updateMany({
      where: {
        id: device.id,
        guardianPublicKey: device.guardianPublicKey,
        OR: [{ [field]: { isSet: false } }, { [field]: null }, { [field]: { lt: ts } }],
      },
      data: { ...opts.accept?.(data, now), [field]: ts },
    });
    if (accepted.count === 0) return fail(409, { error: 'replayed' });
  }
  return { ok: true, device, data, now };
}
