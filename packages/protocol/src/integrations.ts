import { z } from 'zod';
import { EmailDraft, EmailReceipt, SendEmail } from './email.js';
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
/** First PC agent with universal connection setup and connector icons (Milestone 6). */
export const INTEGRATIONS_V2_AGENT_VERSION = '3.2.0';
/** Announced to 3.2.0+ PCs: connection probing, generic sign-in, icon upload (docs/mcp-integrations-m6-plan.md). */
export const INTEGRATIONS_V2_FEATURE = 'integrations.v2';
/** First PC agent with several connections (accounts) per provider (docs/mcp-integrations-m7-multi-account-plan.md). */
export const INTEGRATIONS_V3_AGENT_VERSION = '3.4.0';
/** Announced to 3.4.0+ PCs only: connection ids, labels, pending setup, defaults (plan M7 §3.4). */
export const INTEGRATIONS_V3_FEATURE = 'integrations.v3';
/**
 * First PC agent with registry connectors beyond Gmail/GitHub, conversion to a connector, and challenge handling on
 * every request (Milestone 8). Announced only to 3.6.0+ PCs; nothing new is sent to a PC without it.
 */
export const INTEGRATIONS_V4_AGENT_VERSION = '3.6.0';
export const INTEGRATIONS_V4_FEATURE = 'integrations.v4';
/** Servers from the Browse list are added trusted, and untrusted ones from it can be trusted (PC 3.11.0+). */
export const TRUST_AGENT_VERSION = '3.11.0';

export const IntegrationKeyId = z.string().regex(/^[0-9a-f]{32}$/);
const Id = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
const ToolName = z.string().min(1).max(128);

/**
 * A connection's canonical id (plan M7 §3.1): a UUID the PC generates once, never changes and never reuses.
 * The agent-facing handle (`id`) is a separate routing alias; neither ever contains a label or an email.
 */
export const ConnectionId = z.uuid();
export type ConnectionId = z.infer<typeof ConnectionId>;

/** A registry connector id (`gmail`), `remote:<host>` for a custom server, or `filesystem`. */
export const ProviderKey = z
  .string()
  .max(260)
  .regex(/^(?:[a-z][a-z0-9-]{0,39}|remote:[a-z0-9.-]{1,253})$/);
export type ProviderKey = z.infer<typeof ProviderKey>;

/**
 * The user's name for a connection ("Work"). Untrusted text that reaches agent prompts and notifications, so
 * only letters, digits, spaces and - _ . ' & (no "@": a label can never carry an email address).
 */
export const CONNECTION_LABEL_MAX = 40;
export const ConnectionLabel = z
  .string()
  .trim()
  .min(1)
  .max(CONNECTION_LABEL_MAX)
  .regex(
    /^[\p{L}\p{N}](?:[\p{L}\p{N} _.'&-]*[\p{L}\p{N}.'])?$/u,
    "use letters, digits, spaces and - _ . ' &",
  );
export type ConnectionLabel = z.infer<typeof ConnectionLabel>;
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

/** A server icon the PC validated and uploaded, by content hash (plan M6 §3.4); never its source URL. */
export const IntegrationIconRef = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mimeType: z.enum(['image/png', 'image/webp', 'image/jpeg']),
  theme: z.enum(['light', 'dark']).optional(),
  size: z.number().int().positive().max(131072),
});
export type IntegrationIconRef = z.infer<typeof IntegrationIconRef>;

export const AuthFailureKind = z.enum([
  'bad_format',
  'rejected',
  'expired',
  'insufficient_scope',
  'forbidden',
  'signin_lost',
]);

/**
 * How an integration connects (plan M6 §2.1, §2.7): what the PC's probe found and where setup stands. Never a
 * secret, a code or a token. `manual` means "needs sign-in details it didn't describe", not "needs an API key".
 */
export const ConnectionInfo = z.object({
  kind: z.enum(['none', 'oauth', 'manual', 'unknown']),
  /** Browser / device sign-in the PC can run (oauth). */
  signIn: z
    .object({
      method: z.enum(['device', 'code']),
      /** The authorization server's host, shown before anything opens. */
      host: z.string().max(253),
      signedIn: z.boolean(),
      account: z.string().max(200).nullable(),
      scopes: z.array(z.string().max(100)).max(20),
      /** A device sign-in waiting for the user (code shown in the app only). */
      pending: z.boolean().default(false),
    })
    .nullable(),
  /** oauth found but no usable client: why (shown with the credential alternative). */
  signInUnavailable: z.string().max(200).nullable().default(null),
  /** The last authentication failure seen, mapped (never the server's raw text). */
  failure: z.object({ kind: AuthFailureKind, scopes: z.array(z.string().max(100)).max(20) }).nullable(),
  /** A documentation link the server advertised (https only; always shown as "Provided by <host>"). */
  serverDocs: z.string().max(300).nullable(),
  checkedAt: z.iso.datetime({ offset: true }).nullable(),
  // ---- Milestone 8 (3.6.0+ PCs; all optional, no defaults: older PCs send none, older apps ignore them)
  /** Where sign-in was detected: a 200 at initialize never proves a server needs none. */
  detectedBy: z.enum(['initialize', 'tools-list', 'well-known', 'tool-call']).nullable().optional(),
  /** `kind: none` not yet proven by a tool call that succeeded without credentials (shown as "not detected yet"). */
  provisional: z.boolean().optional(),
  /** First authentication challenge ever seen; afterwards the server is never treated as needing no sign-in. */
  authRequiredSeenAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /** A registry connector this server is (exact host), e.g. a Google service added as a custom server. */
  suggestedConnector: ProviderKey.nullable().optional(),
  /** Which client signs in: Pocket Agent's managed app, a shared public client, a metadata document, or DCR. */
  clientSource: z.enum(['managed', 'shared', 'cimd', 'dcr']).nullable().optional(),
});
export type ConnectionInfo = z.infer<typeof ConnectionInfo>;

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
  google: z
    .object({
      signedIn: z.boolean(),
      email: z.string().max(200).nullable(),
      mode: z.enum(['managed', 'custom']).optional(),
    })
    .nullable(),
  secrets: z.array(z.object({ name: z.string().max(128), set: z.boolean() })).max(16),
  status: z.object({
    state: IntegrationState,
    error: z.string().max(300).nullable(),
    protocolVersion: z.string().max(20).nullable(),
    checkedAt: z.iso.datetime({ offset: true }).nullable(),
  }),
  /** Tools as last listed (empty until the PC has connected once). */
  tools: z.array(IntegrationToolMirror).max(300),
  /** PCs from 3.2.0 (optional: older PCs and the 2.7.0 app ignore it). */
  connection: ConnectionInfo.optional(),
  /** Validated server icons (light / dark / any), PCs from 3.2.0. */
  icons: z.array(IntegrationIconRef).max(3).optional(),
  /** Public package name only, for matching a local MCP server to its logo. */
  packageId: z.string().max(160).optional(),
  /** API-resolved logo key. This does not affect a connector's trust or discovery. */
  registryIcon: z.string().max(100).optional(),
  // Milestone 7 (PCs from 3.4.0; all optional: older PCs send none, app 2.7.0 ignores them).
  /** Canonical connection id (§3.1). `id` stays the handle (vault key, agent server name `pa_<id>`). */
  connectionId: ConnectionId.optional(),
  /** Which provider this connection belongs to (grouping in the app). */
  provider: ProviderKey.optional(),
  /** The user's name for it; `name` is then "<provider> · <label>" for older apps. */
  label: ConnectionLabel.nullable().optional(),
  /** The signed-in account as verified by the PC: shown only, never an id. */
  identity: z
    .object({
      display: z.string().max(200).nullable(),
      kind: z.enum(['email', 'login', 'workspace', 'folders', 'server', 'none']),
      verified: z.boolean(),
      name: z.string().max(200).optional(),
      email: z.email().max(200).optional(),
      avatarUrl: z
        .url({ protocol: /^https$/ })
        .max(1000)
        .optional(),
    })
    .optional(),
  /** `pending`: added from "Add account" and not finished; never available to agents; removed at `expiresAt`. */
  setup: z
    .object({
      state: z.enum(['pending', 'complete']),
      expiresAt: z.iso.datetime({ offset: true }).nullable(),
    })
    .optional(),
  /** Increases with every change to this connection (per-connection compare-and-set). */
  connectionRevision: z.number().int().nonnegative().optional(),
  canSendEmail: z.literal(true).optional(),
  /** Last successful connection or test. */
  lastOkAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /** This provider's default account for reading. */
  isDefault: z.boolean().optional(),
  /** The last sign-in for this connection was refused: the account is already connected, or it isn't this one. */
  accountError: z.enum(['duplicate_account', 'account_mismatch']).nullable().optional(),
});
export type IntegrationMirror = z.infer<typeof IntegrationMirror>;

/** Per-provider settings the PC reports (Milestone 7): default account for reading, multi-account write gate. */
export const ProviderSettings = z.object({
  defaultConnectionId: ConnectionId.nullable(),
  /** On by default; with 2+ connections every non-read-only tool asks. Only changeable on the PC. */
  writesAsk: z.boolean(),
});
export type ProviderSettings = z.infer<typeof ProviderSettings>;
const ProviderSettingsMap = z
  .record(ProviderKey, ProviderSettings)
  .refine((m) => Object.keys(m).length <= 50, 'too many providers');

export const IntegrationsSnapshotPayload = z.object({
  /** Increases with every change on the PC; the server keeps only the newest. */
  revision: z.number().int().nonnegative(),
  integrations: z.array(IntegrationMirror).max(50),
  key: IntegrationKeyInfo.nullable(),
  /** The PC owner allows changes from the app (`pocket-agent mcp phone-changes`). */
  phoneChanges: z.boolean(),
  /** PCs from 3.4.0. */
  providers: ProviderSettingsMap.optional(),
  defaultsRevision: z.number().int().nonnegative().optional(),
});
export type IntegrationsSnapshotPayload = z.infer<typeof IntegrationsSnapshotPayload>;

/** https only, port 443, no credentials; checked again on the PC (with its network guard). */
export const RemoteServerUrl = z
  .string()
  .max(300)
  .url()
  .refine((u) => {
    // zod runs this even when `.url()` already failed: a half-typed address ("https://") must be a validation
    // error, never an exception (it crashed the app's custom-server form while typing).
    let url: URL;
    try {
      url = new URL(u);
    } catch {
      return false;
    }
    return (
      url.protocol === 'https:' && !url.username && !url.password && (url.port === '' || url.port === '443')
    );
  }, 'must be an https:// address on port 443, without credentials');

/**
 * "Add another account" (Milestone 7, 3.4.0+ PCs): the PC creates a new pending connection with fresh ids
 * instead of refusing with `exists`. Without it, adding behaves as before (old apps never create duplicates).
 */
const NewConnection = z.object({ label: ConnectionLabel.optional() });

/**
 * Every action on one connection names it by handle (`integrationId`, understood by every PC) and, for
 * 3.4.0+ PCs, also by `connectionId`; the PC refuses the request when the two don't name the same connection.
 */
const target = { integrationId: Id, connectionId: ConnectionId.optional() };

/**
 * Turn a custom remote server into its registry connector in place (Milestone 8.2, PCs from 3.6.0; sent only after
 * `integrations.v4` is announced). The connection keeps its handle, connection id, name and tool settings.
 */
export const ConvertToConnectorAction = z.object({
  action: z.literal('convert_to_connector'),
  ...target,
  connector: ProviderKey,
});
export type ConvertToConnectorAction = z.infer<typeof ConvertToConnectorAction>;

/**
 * Registry templates the app can add (a first or another account) on a PC. Calendar: PCs from 3.6.0; Search Console:
 * from 3.8.0; Firebase Firestore: from 3.15.9 (the server checks the PC before sending).
 */
export const ACCOUNT_TEMPLATES = ['gmail', 'github', 'google_calendar', 'google_search_console', 'firebase_firestore'] as const;
export type AccountTemplate = (typeof ACCOUNT_TEMPLATES)[number];

/** What the app asks a PC to do (plan §4). `requestId` is the app's idempotency key. */
export const IntegrationAction = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add'),
    template: z.enum(ACCOUNT_TEMPLATES),
    integrationId: Id.optional(),
    connection: NewConnection.optional(),
  }),
  z.object({
    action: z.literal('add_remote'),
    name: z.string().trim().min(1).max(80),
    url: RemoteServerUrl,
    integrationId: Id.optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    connection: NewConnection.optional(),
    /** The server checked it is in the Browse list (same host): the PC adds it trusted (3.11.0+). */
    listed: z.literal(true).optional(),
  }),
  z.object({
    action: z.literal('update'),
    ...target,
    enabled: z.boolean().optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    tools: z.record(ToolName, ToolPolicyValue).optional(),
    /** 3.4.0+; refused (`cli_only`) for connections added on the PC. */
    label: ConnectionLabel.optional(),
    /** 3.11.0+: trust a server the server found in the Browse list (only ever from untrusted to trusted). */
    trusted: z.literal(true).optional(),
  }),
  z.object({ action: z.literal('remove'), ...target }),
  z.object({ action: z.literal('test'), ...target }),
  z.object({
    action: z.literal('google_start'),
    ...target,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    redirectUri: z.url(),
    managed: z.object({ clientId: z.string().min(1), nonce: z.string().min(32) }).optional(),
  }),
  z.object({
    action: z.literal('google_code'),
    ...target,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    code: z.string().min(1).max(2048),
  }),
  z.object({ action: z.literal('google_signout'), ...target }),
  z.object({
    action: z.literal('gmail_send'),
    integrationId: Id,
    connectionId: ConnectionId,
    senderEmail: SendEmail.shape.senderEmail,
    draft: EmailDraft,
  }),
  // Milestone 6 (PCs from 3.2.0; sent only after `integrations.v2` is announced):
  z.object({ action: z.literal('probe'), ...target }),
  z.object({ action: z.literal('oauth_device_start'), ...target }),
  z.object({
    action: z.literal('oauth_start'),
    ...target,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    redirectUri: z.url(),
  }),
  z.object({
    action: z.literal('oauth_code'),
    ...target,
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    pendingRequestId: z.uuid(),
    code: z.string().min(1).max(2048),
    iss: z.string().max(300).optional(),
  }),
  z.object({ action: z.literal('oauth_cancel'), ...target }),
  z.object({ action: z.literal('oauth_signout'), ...target }),
  // Milestone 8 (PCs from 3.6.0; sent only after `integrations.v4` is announced):
  ConvertToConnectorAction,
  z.object({
    action: z.literal('secret_set'),
    ...target,
    secretName: z.string().min(1).max(128),
    sealed: SealedSecretEnvelope,
  }),
  // Milestone 7 (PCs from 3.4.0; sent only after `integrations.v3` is announced):
  /** One-time copy of tool policies (and agents) from another connection of the same provider, while pending. */
  z.object({
    action: z.literal('copy_policies'),
    ...target,
    fromIntegrationId: Id,
    fromConnectionId: ConnectionId,
  }),
  /** Finishes "Add account": signed in (when needed), identity verified, label set. */
  z.object({ action: z.literal('complete_setup'), ...target, label: ConnectionLabel }),
  /** The provider's default account for reading (null: none). Compare-and-set on `ifDefaultsRevision`. */
  z.object({
    action: z.literal('set_default'),
    provider: ProviderKey,
    connectionId: ConnectionId.nullable(),
    ifDefaultsRevision: z.number().int().nonnegative(),
  }),
]);
export type IntegrationAction = z.infer<typeof IntegrationAction>;

export const IntegrationRequestPayload = z.object({
  requestId: z.uuid(),
  /** For remove / secret_set / google_signout: refused as `stale` unless it is the PC's revision. */
  ifRevision: z.number().int().nonnegative().optional(),
  /** 3.4.0+: refused as `stale` unless it is that connection's revision (other connections don't matter). */
  ifConnectionRevision: z.number().int().nonnegative().optional(),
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
  'unexpected_host',
  'not_supported',
  'failed',
  'delivery_unknown',
  // Milestone 7
  'duplicate_account',
  'account_mismatch',
  'label_taken',
  'setup_expired',
  'setup_incomplete',
  // Milestone 8: this server is a registry connector; add or convert it as that connector instead
  'use_connector',
]);
export type IntegrationErrorCode = z.infer<typeof IntegrationErrorCode>;

export const IntegrationResultPayload = z.object({
  requestId: z.uuid(),
  ok: z.boolean(),
  error: z.object({ code: IntegrationErrorCode, message: z.string().max(300) }).optional(),
  /** The PC's revision after this request (or now, when nothing changed). */
  revision: z.number().int().nonnegative(),
  emailReceipt: EmailReceipt.optional(),
  /** The integration as it is now (add / update / test / sign-in). */
  integration: IntegrationMirror.optional(),
  /** google_start / oauth_start: the consent page. */
  authUrl: z.url().max(4096).optional(),
  /** oauth_device_start: what the user enters, and where (host checked against the registry by the app too). */
  device: z
    .object({
      userCode: z.string().min(4).max(32),
      verificationUri: z.url().max(300),
      expiresAt: z.iso.datetime({ offset: true }),
      interval: z.number().int().min(1).max(60),
    })
    .optional(),
});
export type IntegrationResultPayload = z.infer<typeof IntegrationResultPayload>;

/** What a provider supports (plan M7 §7); shared registry in packages/core. */
export const ProviderCapabilities = z.object({
  authentication: z
    .object({
      defaultMode: z.enum(['managed', 'custom', 'manual']),
      modes: z.array(z.enum(['managed', 'custom', 'manual'])),
    })
    .optional(),
  multiple: z.boolean(),
  identity: z.enum(['oidc', 'github', 'registry', 'credential', 'folders', 'none']),
  reconnect: z.boolean(),
  independentPermissions: z.literal(true),
  defaultForReading: z.boolean(),
  noun: z.object({ one: z.string().max(40), many: z.string().max(40) }),
  addFromPhone: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

/**
 * A catalog entry as every app understands it (catalog v1). The template list is fixed: an app parses the whole
 * response with it, so an unknown template would break its integrations screen. New connectors are only ever sent
 * in catalog v2, to apps that ask for it (`?catalog=2`).
 */
export const CatalogEntry = z.object({
  template: z.enum(['gmail', 'github', 'filesystem', 'remote']),
  title: z.string(),
  description: z.string(),
  /** Filesystem is set up on the PC only. */
  fromPhone: z.boolean(),
  /** Milestone 7: what this provider supports (the app adapts its wording and actions). */
  capabilities: ProviderCapabilities.optional(),
});
export type CatalogEntry = z.infer<typeof CatalogEntry>;

/** How a catalog entry signs in, in order (the registry's strategies, no secrets or endpoints). */
export const AuthSummary = z.object({
  kind: z.enum(['managed', 'shared', 'discover', 'manual', 'none']),
  provider: z.enum(['google']).optional(),
  /** manual: the service can't accept a pasted key. */
  unsupported: z.boolean().optional(),
});
export type AuthSummary = z.infer<typeof AuthSummary>;

/** Catalog v2 (Milestone 8): any registry template, its connector, and how it signs in. */
export const CatalogEntryV2 = z.object({
  template: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  /** The registry connector, or null for the custom remote server. */
  connector: ProviderKey.nullable(),
  title: z.string(),
  description: z.string(),
  fromPhone: z.boolean(),
  capabilities: ProviderCapabilities.optional(),
  auth: z.array(AuthSummary).max(8),
});
export type CatalogEntryV2 = z.infer<typeof CatalogEntryV2>;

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
  catalog: z.array(CatalogEntry),
  /** Milestone 7: the PC can hold several connections per provider (3.4.0+, `integrations.v3`). */
  multiAccount: z.boolean().optional(),
  /** Milestone 8: per managed provider, whether Pocket Agent's own sign-in can be used with this PC. */
  managed: z.partialRecord(z.enum(['google']), z.boolean()).optional(),
  /**
   * Pocket Agent's managed Google sign-in can be used with this PC: the server is configured for it and the PC
   * keeps tokens in OS-level secure storage (Windows) with a new enough agent. Absent from older servers.
   */
  managedGoogle: z.boolean().optional(),
  providers: ProviderSettingsMap.optional(),
  defaultsRevision: z.number().int().nonnegative().optional(),
  /** Untrusted connections whose server is in the Browse list: they can be trusted with one tap. */
  trustable: z.array(Id).max(50).optional(),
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
  z.object({
    idempotencyKey,
    template: z.enum(ACCOUNT_TEMPLATES),
    integrationId: Id.optional(),
    /** Milestone 7: add another account (PCs from 3.4.0). */
    connection: NewConnection.optional(),
  }),
  z.object({
    idempotencyKey,
    template: z.literal('remote'),
    name: z.string().trim().min(1).max(80),
    url: RemoteServerUrl,
    integrationId: Id.optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    /** The user saw the untrusted-server warning (plan §13); not needed for a server from the Browse list. */
    acknowledgedUntrusted: z.literal(true).optional(),
    /** Picked in Browse (`mcp:<id>`): the server checks the address is that listing's and adds it trusted. */
    listing: z
      .string()
      .regex(/^mcp:[a-z0-9-]{1,100}$/)
      .optional(),
    connection: NewConnection.optional(),
  }),
]);
export const UpdateIntegrationRequest = z
  .object({
    idempotencyKey,
    enabled: z.boolean().optional(),
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).optional(),
    tools: z.record(ToolName, ToolPolicyValue).optional(),
    /** Milestone 7 (PCs from 3.4.0). */
    label: ConnectionLabel.optional(),
    /** Trust a server from the Browse list (see `trustable`). */
    trusted: z.literal(true).optional(),
    ifConnectionRevision: z.number().int().nonnegative().optional(),
  })
  .refine(
    (r) =>
      r.enabled !== undefined ||
      r.agents !== undefined ||
      r.tools !== undefined ||
      r.label !== undefined ||
      r.trusted !== undefined,
    'Nothing to change',
  );
export const IntegrationActionRequest = z.object({
  authMode: z.enum(['managed', 'custom']).optional(),
  idempotencyKey,
  ifRevision: z.number().int().nonnegative().optional(),
  ifConnectionRevision: z.number().int().nonnegative().optional(),
});
/** The reply to an app that asked for catalog v2 (`?catalog=2`); apps that don't ask keep receiving v1. */
export const IntegrationsResponseV2 = IntegrationsResponse.extend({
  catalogVersion: z.literal(2),
  catalog: z.array(CatalogEntryV2),
});
export type IntegrationsResponseV2 = z.infer<typeof IntegrationsResponseV2>;

// ---------------------------------------------------------------- bound completion (M8.1 addendum v3)

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
/** 32 random bytes, base64url (no padding). */
const Random256 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * Starting a browser sign-in (Google or any provider) from an app that completes it itself: the SHA-256 of a secret
 * the app keeps in memory. Without it, a server that requires bound completion refuses (`app_outdated`).
 */
export const SignInStartRequest = IntegrationActionRequest.extend({
  completionHash: Sha256Hex.optional(),
});
export type SignInStartRequest = z.infer<typeof SignInStartRequest>;

/** The app asks to switch a custom remote server to its registry connector (M8.2; a revision is required). */
export const ConvertRequest = IntegrationActionRequest.extend({ connector: ProviderKey });
export type ConvertRequest = z.infer<typeof ConvertRequest>;

/**
 * The answer to a start: a one-time Pocket Agent launch link (bound completion: it sets the browser-binding cookie,
 * then goes to the provider), or the provider's consent URL for older apps while the server still allows them.
 */
export const SignInStartResponse = z
  .object({
    launchUrl: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .optional(),
    authUrl: z
      .url({ protocol: /^https$/ })
      .max(4096)
      .optional(),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .refine(
    (r) => (r.launchUrl === undefined) !== (r.authUrl === undefined),
    'exactly one of launchUrl / authUrl',
  );
export type SignInStartResponse = z.infer<typeof SignInStartResponse>;

/** The app completes the consent result it received (`handle`) with the secret it kept (K1–K4 on the server). */
export const OAuthCompleteRequest = z.object({
  handle: Random256,
  completionSecret: Random256,
});
export type OAuthCompleteRequest = z.infer<typeof OAuthCompleteRequest>;

/** Refusals of bound completion as the app sees them (never which check failed beyond this). */
export const BindingErrorCode = z.enum([
  /** The app is too old to complete a sign-in itself; update it. */
  'app_outdated',
  /** The consent came back in a different browser than the one the app opened (C2). */
  'browser_mismatch',
  /** The consent result expired or was already used (K3). */
  'signin_expired',
  /** Not the account, app or PC that started this sign-in (K1, K2, K4). */
  'signin_refused',
]);
export type BindingErrorCode = z.infer<typeof BindingErrorCode>;

/** `ifRevision` (PC-wide, every PC) or, for 3.4.0+ PCs, `ifConnectionRevision` is required. */
export const SetSecretRequest = z
  .object({
    idempotencyKey,
    ifRevision: z.number().int().nonnegative().optional(),
    ifConnectionRevision: z.number().int().nonnegative().optional(),
    sealed: SealedSecretEnvelope,
  })
  .refine(
    (r) => r.ifRevision !== undefined || r.ifConnectionRevision !== undefined,
    'ifRevision is required',
  );
/** Milestone 7: copy tool settings once from another connection (`from`: its connection id). */
export const CopyPoliciesRequest = z.object({
  idempotencyKey,
  from: ConnectionId,
  ifConnectionRevision: z.number().int().nonnegative().optional(),
});
/** Milestone 7: finish "Add account". */
export const CompleteSetupRequest = z.object({
  idempotencyKey,
  label: ConnectionLabel,
  ifConnectionRevision: z.number().int().nonnegative().optional(),
});
/** Milestone 7: a provider's default account for reading (null: none). */
export const SetDefaultRequest = z.object({
  idempotencyKey,
  connectionId: ConnectionId.nullable(),
  ifDefaultsRevision: z.number().int().nonnegative(),
});
export const VerifyKeyRequest = z.object({
  keyId: IntegrationKeyId,
  fingerprint: IntegrationKeyInfo.shape.fingerprint,
  /** "They match" or "They don't match". */
  matches: z.boolean(),
});
