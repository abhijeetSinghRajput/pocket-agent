import { GUARDIAN_CLOCK_SKEW_MS } from '@pocket-agent/protocol';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { redisKey, type AppContext } from '../context.js';
import { rawDate } from '../db/raw.js';
import { GUARDIAN_SIGNER, type GuardianSigner } from '../db/device-fields.js';
import type { Device, Prisma } from '../generated/prisma/client.js';
import { createActionSigner, type ActionSigner } from './action-key.js';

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
  | { ok: true; device: GuardianSigner; data: T; now: Date }
  | { ok: false; status: number; body: Record<string, unknown> };

/** The device fields a signed request may set. */
type Accepted = Partial<Pick<Device, 'guardianSeenAt' | 'guardianVersion'>> & {
  guardianHealth?: Prisma.InputJsonObject;
};

const rawFields = (o: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, v instanceof Date ? rawDate(v) : v]),
  ) as Prisma.InputJsonObject;

type Opts<T> = {
  maxPayload: number;
  monotonic?: MonotonicField;
  /** Written together with the monotonic time (e.g. presence). */
  accept?: (data: T, now: Date) => Accepted;
};

const fail = (status: number, body: Record<string, unknown>) => ({ ok: false as const, status, body });
const invalid = () => fail(400, { error: 'invalid_request' });
const unauthorized = () => fail(401, { error: 'unauthorized' });
const SIGNATURE_RE = /^[A-Za-z0-9+/=]{40,200}$/;

/** Signs revocation statements with the newest action key, when the API has one (G2 on). */
const revocationSigners = new WeakMap<object, ActionSigner | null>();
function revocationSigner(ctx: AppContext): ActionSigner | null {
  let s = revocationSigners.get(ctx.env);
  if (s === undefined) {
    s = ctx.env.GUARDIAN_ACTION_KEYS.length ? createActionSigner(ctx.env.GUARDIAN_ACTION_KEYS) : null;
    revocationSigners.set(ctx.env, s);
  }
  return s;
}

/**
 * A 401 telling a Guardian it was revoked, with (G2 on) a statement signed by the action key that
 * carries this request's nonce: the Guardian pins that key, so only the real API can make it stop.
 */
function revoked(
  ctx: AppContext,
  reason: 'device_revoked' | 'guardian_revoked',
  deviceId: string,
  nonce: string,
) {
  const signer = revocationSigner(ctx);
  return fail(401, {
    error: reason,
    ...(signer
      ? {
          revocation: signer.signRevocation({
            kind: 'revocation',
            deviceId,
            reason,
            nonce,
            ts: ctx.now().toISOString(),
          }),
        }
      : {}),
  });
}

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
  opts: Opts<T>,
): Promise<GuardianSigned<T>> {
  const body = z
    .object({ payload: z.string().max(opts.maxPayload), signature: z.string().regex(SIGNATURE_RE) })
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
  const device = await ctx.prisma.device.findUnique({
    where: { id: parsed.data.deviceId },
    select: GUARDIAN_SIGNER,
  });
  if (!device) return unauthorized();
  const who = whoSigned(device, Buffer.from(body.data.payload, 'utf8'), body.data.signature);
  return accepted(ctx, device, who, parsed.data, opts);
}

/**
 * The same checks for a large upload (the diagnostics bundle), cheapest first: the device id comes
 * from a header and the signature over the RAW body bytes is checked before anything is parsed,
 * so an unsigned or forged body of megabytes is never JSON-parsed.
 */
export async function verifyGuardianSignedRaw<T extends Stamped>(
  ctx: AppContext,
  headers: { deviceId: unknown; signature: unknown },
  rawBody: unknown,
  schema: z.ZodType<T>,
  opts: Opts<T>,
): Promise<GuardianSigned<T>> {
  const deviceId = z.uuid().safeParse(headers.deviceId);
  const signature = z.string().regex(SIGNATURE_RE).safeParse(headers.signature);
  if (!deviceId.success || !signature.success || !Buffer.isBuffer(rawBody)) return invalid();
  if (rawBody.length > opts.maxPayload) return fail(413, { error: 'too_large' });
  const device = await ctx.prisma.device.findUnique({
    where: { id: deviceId.data },
    select: GUARDIAN_SIGNER,
  });
  if (!device) return unauthorized();
  const who = whoSigned(device, rawBody, signature.data);
  if (who === 'nobody') return unauthorized();
  // Signed by this PC's Guardian (current or revoked key): only now is the text parsed.
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return invalid();
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success || parsed.data.deviceId !== device.id) return invalid();
  return accepted(ctx, device, who, parsed.data, opts);
}

type Signer = 'current' | 'revoked' | 'nobody';

/** Which of the device's Guardian keys signed the exact bytes. */
function whoSigned(device: GuardianSigner, bytes: Buffer, signatureB64: string): Signer {
  const by = (b64: string | null | undefined) => {
    const key = ed25519PublicKey(b64);
    if (!key) return false;
    try {
      return verify(null, bytes, key, Buffer.from(signatureB64, 'base64'));
    } catch {
      return false;
    }
  };
  if (by(device.guardianPublicKey)) return 'current';
  // Told only to the real Guardian (its own signature): its owner turned it off in the app.
  if (!device.guardianPublicKey && device.guardianRevokedAt && by(device.guardianRevokedKey))
    return 'revoked';
  return 'nobody';
}

async function accepted<T extends Stamped>(
  ctx: AppContext,
  device: GuardianSigner,
  who: Signer,
  data: T,
  opts: Opts<T>,
): Promise<GuardianSigned<T>> {
  if (who === 'revoked') return revoked(ctx, 'guardian_revoked', device.id, data.nonce);
  if (who === 'nobody') return unauthorized();
  // The PC was removed from the account (only its own signed Guardian learns it).
  if (device.revokedAt) return revoked(ctx, 'device_revoked', device.id, data.nonce);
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
    // Raw: Prisma would read the matching ids first and then update by id, two commands for one.
    const won = (await ctx.prisma.$runCommandRaw({
      update: 'devices',
      updates: [
        {
          q: {
            _id: device.id,
            guardianPublicKey: device.guardianPublicKey,
            // (null also matches a field that isn't there.)
            $or: [{ [field]: null }, { [field]: { $lt: rawDate(ts) } }],
          },
          u: { $set: rawFields({ ...opts.accept?.(data, now), [field]: ts }) },
        },
      ],
    })) as { n?: number; writeErrors?: unknown[] };
    if (won.writeErrors?.length) throw new Error('Guardian request could not be recorded');
    if (!won.n) return fail(409, { error: 'replayed' });
  }
  return { ok: true, device, data, now };
}
