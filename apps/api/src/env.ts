import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

const LogLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: LogLevel.default('info'),
  DATABASE_URL: z
    .string()
    .refine((v) => /^mongodb(\+srv)?:\/\//.test(v), 'must be a mongodb:// or mongodb+srv:// URL'),
  /**
   * Compresses what is sent to and from the database (outbound bytes are what the host bills). For
   * these small commands zlib gives the least bytes, and costs less CPU than zstd.
   * Agreed when connecting: a server without it is simply used uncompressed. A `compressors` in
   * DATABASE_URL wins.
   */
  DATABASE_COMPRESSION: z.enum(['zstd', 'snappy', 'zlib', 'off']).default('zlib'),
  REDIS_URL: z.string().refine((v) => /^rediss?:\/\//.test(v), 'must be a redis:// or rediss:// URL'),
  WEB_ORIGINS: z
    .string()
    .min(1)
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url()).min(1)),
  /** Prefix for every Redis key, so environments/tests can share one Redis safely. */
  REDIS_KEY_PREFIX: z.string().default('pocket-agent:'),
  /** Agent events and notifications older than this are deleted. Archived chats and audit logs are kept. */
  EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  /** Build chat history projections for comparison while clients continue reading the event log. */
  CHAT_PROJECTION_SHADOW_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Log outbound bytes by operation every 15 minutes (names and sizes only). */
  TRAFFIC_REPORT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * Gzip JSON answers in this process. Off: Render's edge compresses them already (see
   * lib/json-responses.ts), and doing it here costs CPU.
   */
  HTTP_COMPRESSION_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Compress WebSocket frames for PCs and apps that offer it (permessage-deflate). */
  WS_COMPRESSION_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CHAT_PROJECTION_INCREMENTAL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CHAT_PROJECTED_HISTORY_ANDROID: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CHAT_PROJECTED_HISTORY_WEB: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * Firebase service-account JSON file for sending web push (FCM HTTP v1). Optional: without it,
   * notifications are still recorded and shown in the app, just not pushed. Keep the file outside
   * the repository; it is a secret.
   */
  FCM_SERVICE_ACCOUNT_FILE: z.string().min(1).optional(),
  /**
   * Firebase project whose Auth issues "Sign in with Google" ID tokens. Optional: without it,
   * Google sign-in is off and only email + password work. Not a secret.
   */
  FIREBASE_PROJECT_ID: z
    .string()
    .regex(/^[a-z0-9-]{4,40}$/)
    .optional(),
  /**
   * Where photos and PDFs sent with messages are stored: `cloudinary://<key>:<secret>@<cloud>`.
   * A secret. Optional: without it, attachments are off (messages stay text only).
   */
  CLOUDINARY_URL: z
    .string()
    .regex(/^cloudinary:\/\/\d+:[A-Za-z0-9_-]+@[a-z0-9-]+$/)
    .optional(),
  /** Absolute lifetime of a browser login session. */
  /** Where the phone app's signed update manifests are published (see routes/updates.ts). */
  OTA_MANIFEST_BASE: z
    .url()
    .default('https://github.com/abhijeetSinghRajput/pocket-agent/releases/download/ota-updates'),
  /**
   * This API's public https address (e.g. https://pocket-agent-api.onrender.com). Google redirects
   * phone sign-ins for integrations to <PUBLIC_API_URL>/integrations/google/callback. Optional:
   * without it, signing in to Google from the phone is unavailable.
   */
  PUBLIC_API_URL: z.url().optional(),
  /**
   * Bound completion of browser sign-ins (M8.1 addendum v3): when true, starts without the app's completion hash
   * are refused and every sign-in is completed by the starting app. Release gate: switched catalog connectors are
   * never listed while this is off.
   */
  OAUTH_BOUND_COMPLETION_REQUIRED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * The connector directory's hand-picked community list (Milestone 9.3, assets/connector-directory.json).
   * `off`: verified connectors only.
   */
  CONNECTOR_DIRECTORY: z.enum(['on', 'off']).default('on'),
  /** Lists Google Calendar in catalog v2 (only together with OAUTH_BOUND_COMPLETION_REQUIRED). */
  CATALOG_GOOGLE_CALENDAR: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Lists Firebase Firestore (Google's Firestore MCP server) in catalog v2; on unless switched off. */
  CATALOG_FIREBASE_FIRESTORE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Lists Google Search Console in catalog v2 (only together with OAUTH_BOUND_COMPLETION_REQUIRED). */
  CATALOG_GOOGLE_SEARCH_CONSOLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Managed Google MCP credentials. Never sent to clients (only the public client ID is shared). */
  GOOGLE_MCP_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_MCP_CLIENT_SECRET: z.string().min(1).optional(),
  /** App scheme for the Google callback's back link. Sideload test builds use a separate scheme. */
  GOOGLE_MCP_APP_SCHEME: z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*$/)
    .default('pocketagent'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** Defaults to true in production. Only set false for plain-http local development. */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  /** Multiplies every per-IP rate limit. Production may only tighten (≤ 1); E2E raises it. */
  RATE_LIMIT_SCALE: z.coerce.number().min(0.01).max(1000).default(1),
  /** Set false to close sign-ups (e.g. a self-hosted single-user install). */
  REGISTRATION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * Guardian G2 remote actions (restart, stop, diagnostics... from the app, through the PC's
   * Guardian). Off by default: every G2 route answers 404.
   */
  GUARDIAN_ACTIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * The API's action key: an Ed25519 private key (PKCS8 DER, base64) that signs every action; the
   * Guardian pins its public key. A secret. Required when GUARDIAN_ACTIONS_ENABLED is true.
   */
  GUARDIAN_ACTION_SIGNING_KEY: z.string().min(1).optional(),
  /** The id of that key, sent in each envelope (rotation). Required with the key. */
  GUARDIAN_ACTION_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{4,64}$/)
    .optional(),
  /**
   * Several action keys at once (rotation): JSON `[{ "keyId", "privateKey" }]`, newest first; the
   * first one signs, every one is published by GET /guardian/keys. Either this or the single-key
   * pair above (taken as a one-element list). A secret.
   */
  GUARDIAN_ACTION_SIGNING_KEYS: z
    .string()
    .transform((v, c) => {
      try {
        return JSON.parse(v) as unknown;
      } catch {
        c.addIssue({ code: 'custom', message: 'not JSON' });
        return z.NEVER;
      }
    })
    .pipe(
      z
        .array(z.object({ keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/), privateKey: z.string().min(1) }))
        .min(1)
        .max(10),
    )
    .optional(),
  /**
   * The API's release key (Guardian G3): a SEPARATE Ed25519 private key (PKCS8 DER, base64) that
   * signs the release manifest a reinstall or update is checked against; the Guardian pins its
   * public key too. A secret. Required when GUARDIAN_ACTIONS_ENABLED is true; never the action key.
   */
  GUARDIAN_RELEASE_SIGNING_KEY: z.string().min(1).optional(),
  /** The id of the release key, sent with each signed manifest (rotation). Required with the key. */
  GUARDIAN_RELEASE_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{4,64}$/)
    .optional(),
  /**
   * A controlled beta: a comma-separated list of device ids (UUIDs). Set and non-empty, the
   * device-scoped G2/G3 routes (the owner's actions, repairs, history and diagnostics download; the
   * Guardian's poll, result and diagnostics upload) answer as if GUARDIAN_ACTIONS_ENABLED were off
   * (404) for every other PC. Unset or empty: every PC. The public keys and manifest, the admin
   * releases, the step-up and the signed revocation statements stay global.
   */
  GUARDIAN_ACTIONS_DEVICES: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    )
    .pipe(z.array(z.uuid({ message: 'every entry must be a device id (UUID)' })))
    .transform((ids) => (ids.length ? new Set(ids) : undefined)),
  /** How long a Guardian's poll is held open when nothing is waiting (at most the protocol's 25 s). */
  GUARDIAN_POLL_HOLD_MS: z.coerce.number().int().min(100).max(25_000).default(25_000),
  /** Parent domain for the session cookie in production (e.g. ".pocket-agent.app"); unset = host-only. */
  COOKIE_DOMAIN: z.string().optional(),
});

/** One action signing key: its id and the Ed25519 private key (PKCS8 DER, base64). */
export interface ActionKeyEntry {
  keyId: string;
  privateKey: string;
}

export type Env = Omit<z.infer<typeof EnvSchema>, 'COOKIE_SECURE'> & {
  COOKIE_SECURE: boolean;
  /** The action keys, newest first (empty when GUARDIAN_ACTIONS_ENABLED is off). */
  GUARDIAN_ACTION_KEYS: ActionKeyEntry[];
};

export class EnvError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvError';
  }
}

function compressed(url: string, compressor: string): string {
  if (compressor === 'off' || /[?&]compressors=/i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}compressors=${compressor}`;
}

/** Parses and validates configuration. Error messages name the variable, never its value. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // The hosted release opts in by default. Each flag can still be disabled independently.
  const productionDefault = source['NODE_ENV'] === 'production' ? 'true' : undefined;
  const result = EnvSchema.safeParse({
    ...source,
    CHAT_PROJECTION_SHADOW_ENABLED: source['CHAT_PROJECTION_SHADOW_ENABLED'] ?? productionDefault,
    CHAT_PROJECTION_INCREMENTAL_ENABLED: source['CHAT_PROJECTION_INCREMENTAL_ENABLED'] ?? productionDefault,
    CHAT_PROJECTED_HISTORY_ANDROID: source['CHAT_PROJECTED_HISTORY_ANDROID'] ?? productionDefault,
    CHAT_PROJECTED_HISTORY_WEB: source['CHAT_PROJECTED_HISTORY_WEB'] ?? productionDefault,
  });
  if (!result.success) {
    throw new EnvError(result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  const env: Env = {
    ...result.data,
    DATABASE_URL: compressed(result.data.DATABASE_URL, result.data.DATABASE_COMPRESSION),
    COOKIE_SECURE: result.data.COOKIE_SECURE ?? result.data.NODE_ENV === 'production',
    GUARDIAN_ACTION_KEYS: [],
  };
  if (env.GUARDIAN_ACTIONS_ENABLED) {
    // Checked here, so a misconfigured API refuses to start instead of failing its first action.
    if (env.GUARDIAN_ACTION_SIGNING_KEYS) {
      env.GUARDIAN_ACTION_KEYS = env.GUARDIAN_ACTION_SIGNING_KEYS;
    } else {
      const problem = guardianSigningKeyProblem(env.GUARDIAN_ACTION_SIGNING_KEY);
      if (problem) throw new EnvError([`GUARDIAN_ACTION_SIGNING_KEY: ${problem}`]);
      if (!env.GUARDIAN_ACTION_KEY_ID)
        throw new EnvError(['GUARDIAN_ACTION_KEY_ID: required when GUARDIAN_ACTIONS_ENABLED is true']);
      env.GUARDIAN_ACTION_KEYS = [
        { keyId: env.GUARDIAN_ACTION_KEY_ID, privateKey: env.GUARDIAN_ACTION_SIGNING_KEY! },
      ];
    }
    const ids = new Set<string>();
    for (const [i, k] of env.GUARDIAN_ACTION_KEYS.entries()) {
      const problem = guardianSigningKeyProblem(k.privateKey);
      if (problem) throw new EnvError([`GUARDIAN_ACTION_SIGNING_KEYS[${i}].privateKey: ${problem}`]);
      if (ids.has(k.keyId)) throw new EnvError([`GUARDIAN_ACTION_SIGNING_KEYS[${i}].keyId: repeated`]);
      ids.add(k.keyId);
    }
    // G3: the release manifest is signed by its own key, so the two can never be mixed up.
    const releaseProblem = guardianSigningKeyProblem(env.GUARDIAN_RELEASE_SIGNING_KEY);
    if (releaseProblem) throw new EnvError([`GUARDIAN_RELEASE_SIGNING_KEY: ${releaseProblem}`]);
    if (!env.GUARDIAN_RELEASE_KEY_ID)
      throw new EnvError(['GUARDIAN_RELEASE_KEY_ID: required when GUARDIAN_ACTIONS_ENABLED is true']);
    if (env.GUARDIAN_ACTION_KEYS.some((k) => k.privateKey === env.GUARDIAN_RELEASE_SIGNING_KEY))
      throw new EnvError(['GUARDIAN_RELEASE_SIGNING_KEY: must be a different key from the action keys']);
    if (ids.has(env.GUARDIAN_RELEASE_KEY_ID))
      throw new EnvError(['GUARDIAN_RELEASE_KEY_ID: must differ from every action key id']);
  }
  if (env.NODE_ENV === 'production') {
    const insecure = env.WEB_ORIGINS.filter((o) => !o.startsWith('https://'));
    if (insecure.length) throw new EnvError([`WEB_ORIGINS: production origins must use https`]);
    if (!env.COOKIE_SECURE) throw new EnvError(['COOKIE_SECURE: cannot be false in production']);
    if (env.RATE_LIMIT_SCALE > 1)
      throw new EnvError(['RATE_LIMIT_SCALE: cannot loosen limits in production']);
  }
  return env;
}

/** Why a signing key can't be used (never its value), or null when it is an Ed25519 private key. */
function guardianSigningKeyProblem(b64: string | undefined): string | null {
  if (!b64) return 'required when GUARDIAN_ACTIONS_ENABLED is true';
  try {
    const key = createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
    return key.asymmetricKeyType === 'ed25519' ? null : 'must be an Ed25519 key';
  } catch {
    return 'not a PKCS8 DER private key (base64)';
  }
}
