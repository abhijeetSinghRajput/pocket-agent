import { z } from 'zod';

/**
 * The Guardian's own channel to the API (G1b: read-only health). The Guardian has its own
 * identity, an Ed25519 key pair made on the PC; the API knows only the public key, registered by
 * the PC with its device credentials. Every heartbeat is signed, dated and single-use, so it can't
 * be forged with a leaked database or replayed. Nothing here lets anyone make the Guardian act.
 *
 * Kept small and versioned so a native Guardian can implement it.
 */

export const GUARDIAN_HEARTBEAT_PATH = '/guardian/heartbeat';
export const GUARDIAN_KEY_PATH = '/agent/guardian/key';
/** How often a Guardian reports (the API counts it reachable for three of these). */
export const GUARDIAN_HEARTBEAT_MS = 60_000;
export const GUARDIAN_REACHABLE_MS = 3 * GUARDIAN_HEARTBEAT_MS;
/** A heartbeat dated further than this from the API's clock is refused. */
export const GUARDIAN_CLOCK_SKEW_MS = 5 * 60_000;

const short = (n: number) => z.string().max(n);
const LockView = z.object({
  state: z.enum(['free', 'held', 'unresponsive']),
  pid: z.number().int().optional(),
  version: short(64).optional(),
});

/** What a Guardian reports about its PC (no secrets, no chat content). */
export const GuardianHealth = z.object({
  schema: z.literal(1),
  at: z.iso.datetime(),
  guardian: z.object({ version: short(32), pid: z.number().int().optional() }),
  condition: short(48),
  note: short(300).optional(),
  desired: z.object({
    state: z.enum(['running', 'stopped']),
    reason: short(32).optional(),
    pauseUntil: short(40).optional(),
  }),
  agent: LockView,
  supervisor: LockView,
  installed: z.object({ version: short(64).nullable() }),
  lastKnownGood: z.object({ version: short(64), at: z.iso.datetime() }).nullable(),
  sessionHosts: z.number().int().min(0).max(1000),
  diskFreeMb: z.number().int().nullable(),
});
export type GuardianHealth = z.infer<typeof GuardianHealth>;

/** What is signed: the exact JSON text in `payload`. */
export const GuardianHeartbeatPayload = z.object({
  deviceId: z.uuid(),
  /** When the Guardian sent it (ISO); refused if far from the API's clock. */
  ts: z.iso.datetime(),
  /** Used once: a second heartbeat with the same nonce is refused. */
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  health: GuardianHealth,
});
export type GuardianHeartbeatPayload = z.infer<typeof GuardianHeartbeatPayload>;

/** The request: the payload as JSON text, and its Ed25519 signature (base64). */
export const GuardianHeartbeatRequest = z.object({
  payload: z.string().max(16_384),
  signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
});

/** The PC registers its Guardian's public key (device credentials). DER SubjectPublicKeyInfo, base64. */
export const GuardianKeyRequest = z.object({
  publicKey: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
  guardianVersion: short(32),
});

/** What the app sees about a PC's Guardian (read-only). */
export const GuardianView = z.object({
  enabled: z.boolean(),
  /**
   * reachable: a heartbeat within GUARDIAN_REACHABLE_MS · stale: heard from before, not lately ·
   * never-seen: key registered, no heartbeat yet · off: no Guardian · revoked: turned off in the
   * app (the PC can't turn it back on alone) · device-revoked: the PC was removed.
   */
  status: z.enum(['reachable', 'stale', 'never-seen', 'off', 'revoked', 'device-revoked']),
  /** A heartbeat arrived within GUARDIAN_REACHABLE_MS. */
  reachable: z.boolean(),
  seenAt: z.iso.datetime().nullable(),
  version: z.string().nullable(),
  health: GuardianHealth.nullable(),
  /** The runtime's own presence, separate from the Guardian's. */
  runtime: z.object({ online: z.boolean(), lastSeenAt: z.iso.datetime().nullable() }),
});
export type GuardianView = z.infer<typeof GuardianView>;
