import { z } from 'zod';
import { GuardianActionEnvelope, GuardianRepairType } from './guardian-actions.js';

/**
 * Guardian G3: repairs that need a fresh sign-in (design: the Guardian gist, g3-design.md). The
 * same signed-action channel as G2 (poll, journal, results), plus:
 *  - a step-up: the owner signs in again (password or Google) and gets a short-lived, single-use
 *    token the API requires for every G3 action; the envelope records when;
 *  - a release manifest signed with a SEPARATE release key, so a reinstall or update only ever
 *    installs a tarball whose sha512 the manifest lists.
 */

// The repair types themselves (GuardianRepairType) are defined in guardian-actions.ts, next to the G2
// types, so the shared history view can name both without a circular import.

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
  /** provision-runtime: the exact Node version (must be in the signed manifest's `runtimes`). */
  node: z
    .string()
    .regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/)
    .optional(),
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
  /** Pulled after publishing: never installed again (the API refuses a reinstall or update to it). */
  withdrawn: z.boolean().default(false),
});
// ── Pinned Node runtimes (provision-runtime; docs/guardian-node-runtime.md) ──
export const RUNTIME_PLATFORMS = ['win32', 'linux', 'darwin'] as const;
export const RUNTIME_ARCHS = ['x64', 'arm64'] as const;
export type RuntimePlatform = (typeof RUNTIME_PLATFORMS)[number];
export type RuntimeArch = (typeof RUNTIME_ARCHS)[number];
/** Official release builds only: no pre-releases, nightlies or "v" prefix. */
export const NODE_RUNTIME_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** The only host a runtime is downloaded from. */
export const NODE_DIST_ORIGIN = 'https://nodejs.org';
/** Largest runtime archive (a Node zip is about 30 MB; its node.exe about 90 MB unpacked). */
export const MAX_RUNTIME_ARCHIVE_BYTES = 200 * 1024 * 1024;
/** The newest runtimes listed in the manifest (keeps the signed text well under 64 KB). */
export const MANIFEST_MAX_RUNTIMES = 48;
/**
 * The one URL a runtime entry may name: nodejs.org's own dist file for that version, platform and
 * arch. A zip on Windows, a .tar.gz elsewhere (gzip, not xz: a Go standard library can unpack it).
 */
export function nodeRuntimeUrl(node: string, platform: RuntimePlatform, arch: RuntimeArch): string {
  const os = platform === 'win32' ? 'win' : platform;
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return `${NODE_DIST_ORIGIN}/dist/v${node}/node-v${node}-${os}-${arch}.${ext}`;
}
/** The fields (without the url rule), e.g. for an admin request that leaves the url out. */
export const RuntimeEntryFields = z.object({
  /** "24.12.0": an official Node release. */
  node: z.string().regex(NODE_RUNTIME_VERSION_RE),
  platform: z.enum(RUNTIME_PLATFORMS),
  arch: z.enum(RUNTIME_ARCHS),
  /** Exactly nodeRuntimeUrl(node, platform, arch). */
  url: z.string().max(200),
  /** sha256 of the archive, lowercase hex (as nodejs.org's SHASUMS256.txt lists it). */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The archive's exact size in bytes. */
  size: z.number().int().min(1).max(MAX_RUNTIME_ARCHIVE_BYTES),
  publishedAt: z.iso.datetime(),
  /** Pulled: never provisioned again (the API refuses a repair naming it; the Guardian too). */
  withdrawn: z.boolean().default(false),
});
export const RuntimeEntry = RuntimeEntryFields.refine(
  (r) => r.url === nodeRuntimeUrl(r.node, r.platform, r.arch),
  { message: 'url must be the nodejs.org dist file for this version, platform and arch', path: ['url'] },
);
export type RuntimeEntry = z.infer<typeof RuntimeEntry>;

export const ReleaseManifest = z.object({
  /** Names what the release key signed: a manifest can never be mistaken for anything else. */
  kind: z.literal('release-manifest'),
  v: z.literal(1),
  package: z.literal('@mrcodium/pocket-agent'),
  issuedAt: z.iso.datetime(),
  releases: z.array(ReleaseEntry).max(200),
  /**
   * Pinned Node runtimes (provision-runtime). Left out while there are none, so the signed text is
   * what it was before; Guardians that don't know the field ignore it.
   */
  runtimes: z.array(RuntimeEntry).max(MANIFEST_MAX_RUNTIMES).optional(),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;
/** The manifest as exact JSON text, signed by the API's RELEASE key (never the action key). */
export const SignedReleaseManifest = z.object({
  manifest: z.string().max(65536),
  signature: z.string().regex(/^[A-Za-z0-9+/=]{40,200}$/),
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
});

// ── The API's public keys (for a later pin update, G4; read-only, nothing secret) ──
export const GUARDIAN_KEYS_PATH = '/guardian/keys';
export const GuardianPublicKey = z.object({
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
  /** Ed25519, DER SPKI, base64. */
  publicKey: z.string().regex(/^[A-Za-z0-9+/=]{40,80}$/),
});
/** Newest first; the first action key is the one signing now. */
export const GuardianKeysResponse = z.object({
  actions: z.array(GuardianPublicKey).min(1).max(10),
  release: z.array(GuardianPublicKey).min(1).max(10),
});
