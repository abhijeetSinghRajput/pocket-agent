import { z } from 'zod';
import { ProviderId } from './enums.js';

/**
 * MCP integrations managed from the phone (docs/mcp-integrations-ui-plan.md, Milestone 4).
 *
 * The PC is the source of truth. It reports a non-secret mirror (`integrations.snapshot`); the app
 * reads that mirror from the server and sends changes live to the PC (`integration.request`),
 * which checks and applies them and answers (`integration.result`). Secrets travel only as sealed
 * envelopes (packages/core sealed-secret.ts) that the server can't open.
 */

/** First PC agent that can be managed from the app. */
export const INTEGRATIONS_AGENT_VERSION = '3.1.0';
/** Feature flag the server sends a 3.1.0+ PC after it connects (`server.features`). */
export const INTEGRATIONS_FEATURE = 'integrations.v1';

export const IntegrationKeyId = z.string().regex(/^[0-9a-f]{32}$/);
const Id = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const ToolName = z.string().min(1).max(128);
export const ToolPolicyValue = z.enum(['allow', 'ask', 'off']);
export type ToolPolicyValue = z.infer<typeof ToolPolicyValue>;

/** Sealed secrets v1 wire format (plan §10.4); sizes checked, contents never readable here. */
export const SealedSecretEnvelope = z.object({
  v: z.literal(1),
  alg: z.literal('X25519-HKDF-SHA256-XChaCha20Poly1305'),
  keyId: IntegrationKeyId,
  epk: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  // ciphertext ‖ tag: 17..8,208 bytes → base64url length
  ct: z.string().regex(/^[A-Za-z0-9_-]{23,10944}$/),
});
export type SealedSecretEnvelope = z.infer<typeof SealedSecretEnvelope>;

/** The PC's integration key, as the app needs it to seal and to verify (plan §9.1). */
export const IntegrationKeyInfo = z.object({
  keyId: IntegrationKeyId,
  /** base64url, 32 bytes (X25519) */
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /** Crockford base32, 8 groups of 4 */
  fingerprint: z.string().regex(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/),
});
export type IntegrationKeyInfo = z.infer<typeof IntegrationKeyInfo>;

export const IntegrationState = z.enum(['disabled', 'idle', 'connecting', 'ready', 'needs_auth', 'error']);

export const IntegrationToolMirror = z.object({
  name: ToolName,
  title: z.string().max(200).optional(),
  description: z.string().max(300).optional(),
  policy: ToolPolicyValue,
  sensitive: z.boolean(),
  readOnly: z.boolean(),
  /** Its definition changed since it was last seen: reset to Ask (plan §9.4). */
  changed: z.boolean().default(false),
});
export type IntegrationToolMirror = z.infer<typeof IntegrationToolMirror>;

/** One integration as the server keeps it: never secrets, never full commands or URLs with queries. */
export const IntegrationMirror = z.object({
  id: Id,
  name: z.string().min(1).max(80),
  template: z.string().max(32),
  /** Added with the CLI (connection settings read-only in the app) or from the phone. */
  origin: z.enum(['cli', 'phone']),
  /** Remote servers added from the phone start untrusted: every tool asks. */
  trust: z.enum(['trusted', 'untrusted']),
  enabled: z.boolean(),
  transport: z.enum(['stdio', 'http', 'sse']),
  /** For remote servers: origin + path. For programs on the PC: null (never the command). */
  url: z.string().max(300).nullable(),
  agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]),
  auth: z.enum(['none', 'google']),
  google: z.object({ signedIn: z.boolean(), email: z.string().max(200).nullable() }).nullable(),
  secrets: z.array(z.object({ name: z.string().max(128), set: z.boolean() })).max(16),
  status: z.object({
    state: IntegrationState,
    error: z.string().max(300).nullable(),
    protocolVersion: z.string().max(20).nullable(),
    checkedAt: z.iso.datetime({ offset: true }).nullable(),
  }),
  /** Tools as last listed (empty until the PC has connected once). */
  tools: z.array(IntegrationToolMirror).max(300),
});
export type IntegrationMirror = z.infer<typeof IntegrationMirror>;

export const IntegrationsSnapshotPayload = z.object({
  /** Increases with every change on the PC; the server keeps only the newest. */
  revision: z.number().int().nonnegative(),
  integrations: z.array(IntegrationMirror).max(50),
  key: IntegrationKeyInfo.nullable(),
  /** The PC owner allows changes from the app (`pocket-agent mcp phone-changes`). */
  phoneChanges: z.boolean(),
});
export type IntegrationsSnapshotPayload = z.infer<typeof IntegrationsSnapshotPayload>;

/** https only, port 443, no credentials; checked again on the PC (with its network guard). */
export const RemoteServerUrl = z
  .string()
  .max(300)
  .url()
  .refine((u) => {
    const url = new URL(u);
    return (
      url.protocol === 'https:' && !url.username && !url.password && (url.port === '' || url.port === '443')
    );
  }, 'must be an https:// address on port 443, without credentials');

/** What the app asks a PC to do (plan §4). `requestId` is the app's idempotency key. */
export const IntegrationAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), template: z.enum(['gmail', 'github']), integrationId: Id.optional() }),
  z.object({
    action: z.literal('add_remote'),
    name: z.string().trim().min(1).max(80),
    url: RemoteServerUrl,
    integrationId: Id.optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
  }),
  z.object({
    action: z.literal('update'),
    integrationId: Id,
    enabled: z.boolean().optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    tools: z.record(ToolName, ToolPolicyValue).optional(),
  }),
  z.object({ action: z.literal('remove'), integrationId: Id }),
  z.object({ action: z.literal('test'), integrationId: Id }),
  z.object({
    action: z.literal('google_start'),
    integrationId: Id,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    redirectUri: z.url(),
  }),
  z.object({
    action: z.literal('google_code'),
    integrationId: Id,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    code: z.string().min(1).max(2048),
  }),
  z.object({ action: z.literal('google_signout'), integrationId: Id }),
  z.object({
    action: z.literal('secret_set'),
    integrationId: Id,
    secretName: z.string().min(1).max(128),
    sealed: SealedSecretEnvelope,
  }),
]);
export type IntegrationAction = z.infer<typeof IntegrationAction>;

export const IntegrationRequestPayload = z.object({
  requestId: z.uuid(),
  /** For remove / secret_set / google_signout: refused as `stale` unless it is the PC's revision. */
  ifRevision: z.number().int().nonnegative().optional(),
  /** The device the request is for (part of a sealed secret's binding). */
  deviceId: z.uuid(),
  request: IntegrationAction,
});
export type IntegrationRequestPayload = z.infer<typeof IntegrationRequestPayload>;

export const IntegrationErrorCode = z.enum([
  'not_found',
  'exists',
  'stale',
  'replayed',
  'cli_only',
  'policy_refused',
  'phone_changes_off',
  'invalid',
  'key_mismatch',
  'seal_failed',
  'blocked_address',
  'oauth_failed',
  'not_configured',
  'failed',
]);
export type IntegrationErrorCode = z.infer<typeof IntegrationErrorCode>;

export const IntegrationResultPayload = z.object({
  requestId: z.uuid(),
  ok: z.boolean(),
  error: z.object({ code: IntegrationErrorCode, message: z.string().max(300) }).optional(),
  /** The PC's revision after this request (or now, when nothing changed). */
  revision: z.number().int().nonnegative(),
  /** The integration as it is now (add / update / test / sign-in). */
  integration: IntegrationMirror.optional(),
  /** google_start: the consent page. */
  authUrl: z.url().max(4096).optional(),
});
export type IntegrationResultPayload = z.infer<typeof IntegrationResultPayload>;

/** What the app reads: the mirror, the catalog, the PC key and its verification (plan §4). */
export const IntegrationsResponse = z.object({
  supported: z.boolean(),
  online: z.boolean(),
  revision: z.number().int(),
  updatedAt: z.iso.datetime({ offset: true }).nullable(),
  phoneChanges: z.boolean(),
  integrations: z.array(IntegrationMirror),
  key: IntegrationKeyInfo.extend({
    verified: z.boolean(),
    verifiedAt: z.iso.datetime({ offset: true }).nullable(),
  }).nullable(),
  catalog: z.array(
    z.object({
      template: z.enum(['gmail', 'github', 'filesystem', 'remote']),
      title: z.string(),
      description: z.string(),
      /** Filesystem is set up on the PC only. */
      fromPhone: z.boolean(),
    }),
  ),
});
export type IntegrationsResponse = z.infer<typeof IntegrationsResponse>;

export const IntegrationChangeResponse = z.object({
  revision: z.number().int(),
  integration: IntegrationMirror.nullable(),
  authUrl: z.url().optional(),
});
export type IntegrationChangeResponse = z.infer<typeof IntegrationChangeResponse>;

const idempotencyKey = z.uuid();
export const AddIntegrationRequest = z.discriminatedUnion('template', [
  z.object({ idempotencyKey, template: z.enum(['gmail', 'github']), integrationId: Id.optional() }),
  z.object({
    idempotencyKey,
    template: z.literal('remote'),
    name: z.string().trim().min(1).max(80),
    url: RemoteServerUrl,
    integrationId: Id.optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    /** The user saw the untrusted-server warning (plan §13). */
    acknowledgedUntrusted: z.literal(true),
  }),
]);
export const UpdateIntegrationRequest = z
  .object({
    idempotencyKey,
    enabled: z.boolean().optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    tools: z.record(ToolName, ToolPolicyValue).optional(),
  })
  .refine(
    (r) => r.enabled !== undefined || r.agents !== undefined || r.tools !== undefined,
    'Nothing to change',
  );
export const IntegrationActionRequest = z.object({
  idempotencyKey,
  ifRevision: z.number().int().nonnegative().optional(),
});
export const SetSecretRequest = z.object({
  idempotencyKey,
  ifRevision: z.number().int().nonnegative(),
  sealed: SealedSecretEnvelope,
});
export const VerifyKeyRequest = z.object({
  keyId: IntegrationKeyId,
  fingerprint: IntegrationKeyInfo.shape.fingerprint,
  /** "They match" or "They don't match". */
  matches: z.boolean(),
});
