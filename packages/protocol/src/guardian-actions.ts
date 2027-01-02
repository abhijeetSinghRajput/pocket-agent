import { z } from 'zod';

/**
 * Guardian G2: remote actions on a PC *without the runtime* (design: the Guardian gist,
 * g2-design.md). The Guardian pulls (signed long-poll, like heartbeats); every action is signed by
 * the API's action key (Ed25519, an environment secret) and the Guardian pins that key, so neither
 * a database leak nor a fake API can issue one. Fixed list, no shell, no file access.
 *
 * Kept small and versioned so a native Guardian can implement it.
 */

export const GUARDIAN_ACTIONS_POLL_PATH = '/guardian/actions/poll';
/** POST {actionId}/result (signed by the Guardian). */
export const GUARDIAN_ACTIONS_RESULT_PATH = (actionId: string) => `/guardian/actions/${actionId}/result`;
/** POST {actionId}/diagnostics (signed by the Guardian), the redacted bundle. */
export const GUARDIAN_DIAGNOSTICS_PATH = (actionId: string) => `/guardian/actions/${actionId}/diagnostics`;
/** How long the API holds a poll open when nothing is waiting. */
export const GUARDIAN_POLL_HOLD_MS = 25_000;
/** An action not picked up within this long is expired (never run late). */
export const GUARDIAN_ACTION_TTL_MS = 2 * 60_000;
/** Largest diagnostics bundle accepted. */
export const GUARDIAN_DIAGNOSTICS_MAX_BYTES = 1_048_576;
/**
 * The diagnostics upload is the ONE Guardian request not wrapped as `{ payload, signature }`: the
 * body is the exact payload text (a GuardianDiagnosticsPayload, up to about 2.5 MB), the device id
 * is in this header and the Ed25519 signature (base64) over the raw body bytes in the next one, so
 * the API checks the signature before it parses anything that large.
 */
export const GUARDIAN_DEVICE_HEADER = 'x-pocket-device';
export const GUARDIAN_SIGNATURE_HEADER = 'x-pocket-signature';
export const GuardianDiagnosticsPayload = z.object({
  deviceId: z.uuid(),
  actionId: z.uuid(),
  ts: z.iso.datetime(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  bundle: z.string(),
});

/**
 * Told to a Guardian whose request was refused because the PC was removed from the account
 * (`device_revoked`) or its Guardian turned off in the app (`guardian_revoked`): with the 401 body
 * comes this statement, the exact JSON text signed by the API's action key (which the Guardian
 * pins), carrying the refused request's own nonce, so a fake API or a man in the middle can't
 * make a Guardian give up. Absent when the API has no action key (GUARDIAN_ACTIONS_ENABLED off).
 */
export const GuardianRevocationStatement = z.object({
  kind: z.literal('revocation'),
  deviceId: z.uuid(),
  reason: z.enum(['device_revoked', 'guardian_revoked']),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  ts: z.iso.datetime(),
});
export const SignedGuardianRevocation = z.object({
  statement: z.string().max(1024),
  signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
});

export const GuardianActionType = z.enum([
  'status',
  'diagnostics',
  'restart',
  'start',
  /** Only the runtime stops; chats in session hosts keep running. */
  'stop',
  /** The runtime and its running AI sessions (explicitly confirmed in the app). */
  'stop-all',
  'repair-supervision',
]);
export type GuardianActionType = z.infer<typeof GuardianActionType>;

/**
 * G3 repairs (guardian-repairs.ts): they need a fresh sign-in and travel in a GuardianRepairEnvelope,
 * but share this channel, the GuardianAction history and its views. Defined here so the view below
 * can name them without a circular import.
 */
export const GuardianRepairType = z.enum([
  /** Put the verified last known good version back (the Guardian's own journaled rollback). */
  'rollback',
  /** Install a specific version from npm, verified against the signed release manifest. */
  'reinstall',
  /** The same, to a newer version. */
  'update',
  /** Move one allow-listed state file aside (`*.broken-<time>`) and restart. */
  'reset-state-file',
  /** Reset config.json's apiUrl to the API the Guardian itself reaches. */
  'fix-api-url',
  /**
   * Install a pinned Node runtime from the signed manifest's `runtimes` under <home>/runtime/ and
   * point the supervisor at it (docs/guardian-node-runtime.md). Only a native Guardian runs it.
   */
  'provision-runtime',
]);
export type GuardianRepairType = z.infer<typeof GuardianRepairType>;

/** What the API signs (the exact JSON text in `action`). */
export const GuardianActionEnvelope = z.object({
  v: z.literal(1),
  actionId: z.uuid(),
  deviceId: z.uuid(),
  type: GuardianActionType,
  /** No action in G2 takes parameters; kept for later ones. */
  params: z.record(z.string(), z.unknown()).default({}),
  requestedBy: z.uuid(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** The id of the API action key that signed it (rotation). */
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
});
export type GuardianActionEnvelope = z.infer<typeof GuardianActionEnvelope>;

/** One signed action, as the API hands it to the Guardian. */
export const SignedGuardianAction = z.object({
  action: z.string().max(4096),
  /** Ed25519 signature of `action` (base64) by the API action key `keyId`. */
  signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
});
export type SignedGuardianAction = z.infer<typeof SignedGuardianAction>;

/**
 * The Guardian's poll: signed with its own key exactly like a heartbeat (GuardianHeartbeatRequest:
 * { payload, signature }), with payload { deviceId, ts, nonce, kind: 'poll' }.
 */
export const GuardianPollPayload = z.object({
  deviceId: z.uuid(),
  ts: z.iso.datetime(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  kind: z.literal('poll'),
});
export const GuardianPollResponse = z.object({ actions: z.array(SignedGuardianAction).max(10) });

export const GuardianActionOutcome = z.enum(['done', 'failed', 'refused']);
/** Signed by the Guardian (payload text + signature, as heartbeats). */
export const GuardianActionResultPayload = z.object({
  deviceId: z.uuid(),
  actionId: z.uuid(),
  ts: z.iso.datetime(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  outcome: GuardianActionOutcome,
  /** Readable, no secrets. */
  detail: z.string().max(500),
});

export const GuardianActionStatus = z.enum(['pending', 'delivered', 'done', 'failed', 'refused', 'expired']);
/** What the app sees: G2 actions and G3 repairs in one history. */
export const GuardianActionView = z.object({
  id: z.uuid(),
  type: z.union([GuardianActionType, GuardianRepairType]),
  status: GuardianActionStatus,
  requestedAt: z.iso.datetime(),
  resultAt: z.iso.datetime().nullable(),
  detail: z.string().nullable(),
  hasDiagnostics: z.boolean(),
});
export type GuardianActionView = z.infer<typeof GuardianActionView>;
export const CreateGuardianActionRequest = z.object({
  type: GuardianActionType,
  idempotencyKey: z.uuid(),
  /** Required for stop-all: the app asked the user and they confirmed ending the running sessions. */
  confirmStopAll: z.literal(true).optional(),
});
