import { z } from 'zod';
import { GuardianActionEnvelope } from './guardian-actions.js';

/**
 * Guardian G3: repairs that need a fresh sign-in (design: the Guardian gist, g3-design.md). The
 * same signed-action channel as G2 (poll, journal, results), plus:
 *  - a step-up: the owner signs in again (password or Google) and gets a short-lived, single-use
 *    token the API requires for every G3 action; the envelope records when;
 *  - a release manifest signed with a SEPARATE release key, so a reinstall or update only ever
 *    installs a tarball whose sha512 the manifest lists.
 */

/** Actions that need a fresh sign-in. */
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
]);
export type GuardianRepairType = z.infer<typeof GuardianRepairType>;

/** State files that may be reset; never credentials, the vault, pairing, chats or approvals. */
export const RESETTABLE_STATE_FILES = [
  'desired-state.json',
  'features.json',
  'inflight-commands.json',
  'supervisor-state.json',
  'guardian/state/memory.json',
] as const;

export const GuardianRepairParams = z.object({
  /** reinstall / update: the exact version to install (must be in the signed manifest). */
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/)
    .optional(),
  /** reset-state-file: which one. */
  file: z.enum(RESETTABLE_STATE_FILES).optional(),
});

/** A G3 envelope: a G2 envelope whose type is a repair, with the step-up recorded. */
export const GuardianRepairEnvelope = GuardianActionEnvelope.omit({ type: true, params: true }).extend({
  type: GuardianRepairType,
  params: GuardianRepairParams,
  /** When the owner signed in again for this (ISO); the API refuses envelopes without it. */
  stepUpAt: z.iso.datetime(),
});
export type GuardianRepairEnvelope = z.infer<typeof GuardianRepairEnvelope>;

// ── Step-up (fresh sign-in) ──
export const STEP_UP_PATH = '/auth/step-up';
/** How long a step-up stays valid, for any number of G3 actions in that window. */
export const STEP_UP_TTL_MS = 5 * 60_000;
export const StepUpRequest = z.union([
  z.object({ method: z.literal('password'), password: z.string().min(1).max(1024) }),
  z.object({ method: z.literal('google'), idToken: z.string().min(1).max(8192) }),
]);
export const StepUpResponse = z.object({
  stepUpToken: z.string().min(20).max(200),
  expiresAt: z.iso.datetime(),
});
/** Sent with a G3 action creation. */
export const CreateGuardianRepairRequest = z.object({
  type: GuardianRepairType,
  params: GuardianRepairParams.default({}),
  idempotencyKey: z.uuid(),
  stepUpToken: z.string().min(20).max(200),
});

// ── Release manifest (reinstall / update) ──
export const RELEASE_MANIFEST_PATH = '/releases/manifest';
export const ReleaseEntry = z.object({
  version: z.string(),
  /** npm's integrity for the tarball: "sha512-<base64>". */
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/=]{80,100}$/),
  publishedAt: z.iso.datetime(),
  /** The oldest PC agent that can safely update to it in place. */
  minFrom: z.string().optional(),
});
export const ReleaseManifest = z.object({
  v: z.literal(1),
  package: z.literal('@mrcodium/pocket-agent'),
  issuedAt: z.iso.datetime(),
  releases: z.array(ReleaseEntry).max(200),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;
/** The manifest as exact JSON text, signed by the API's RELEASE key (never the action key). */
export const SignedReleaseManifest = z.object({
  manifest: z.string().max(65536),
  signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
});
