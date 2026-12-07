// PC agent 3.3.1's integrations.json schema, copied verbatim from main @ 7dca69e (released on npm).
// Used only to simulate a rollback from 3.4.0 to 3.3.1 in tests. Do not edit.
import { ProviderId } from '@pocket-agent/protocol';
import { z } from 'zod';

/**
 * One MCP integration on this PC: an upstream MCP server the gateway connects to, and which
 * agents may use it. Holds no secrets: those live in the vault (see vault.ts), referenced here
 * by name only. Stored in `integrations.json` in the agent's state directory.
 */

/** Also the MCP server name agents see, so: short, lowercase, no dots or spaces. */
export const IntegrationId = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,31}$/, 'use 2-32 lowercase letters, digits or _ , starting with a letter');

/** Non-secret environment variable / header names. */
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const HeaderName = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);
/** Environment variables a config may never set: they change how the child program itself runs. */
const BLOCKED_ENV = /^(PATH|PATHEXT|NODE_OPTIONS|COMSPEC|SYSTEMROOT|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*)$/i;

/** HTTPS, or plain HTTP to this PC only (a local server). */
export const ServerUrl = z
  .string()
  .url()
  .refine((u) => {
    const url = new URL(u);
    if (url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  }, 'must be https:// (or http:// to 127.0.0.1 / localhost) without credentials in it');

export const StdioTransport = z.object({
  type: z.literal('stdio'),
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(64).default([]),
  /** Non-secret variables only; secret ones are `secrets` with target `env`. */
  env: z
    .record(EnvName, z.string().max(4096))
    .default({})
    .refine(
      (e) => !Object.keys(e).some((k) => BLOCKED_ENV.test(k)),
      'that environment variable is not allowed',
    ),
  cwd: z.string().max(1024).optional(),
});

export const HttpTransport = z.object({
  /** `http` = Streamable HTTP (2025 or 2026-07-28 era, negotiated); `sse` = the legacy HTTP+SSE transport. */
  type: z.enum(['http', 'sse']),
  url: ServerUrl,
  /** Non-secret headers only; secret ones are `secrets` with target `header`. */
  headers: z.record(HeaderName, z.string().max(4096)).default({}),
});

export const Transport = z.discriminatedUnion('type', [StdioTransport, HttpTransport]);
export type Transport = z.infer<typeof Transport>;

/** A secret the server needs, by name. Its value is only in the vault. */
export const SecretRef = z.object({
  /** Env var name (target env) or header name (target header). */
  name: z.string().min(1).max(128),
  target: z.enum(['env', 'header']),
  /** Put before the value, for example "Bearer " for an Authorization header. */
  prefix: z.string().max(32).optional(),
});
export type SecretRef = z.infer<typeof SecretRef>;

export const Auth = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  /** Google OAuth on this PC (personal-mode client); the access token goes in `Authorization`. */
  z.object({ kind: z.literal('google'), scopes: z.array(z.string().url()).min(1).max(16) }),
]);
export type Auth = z.infer<typeof Auth>;

/**
 * Generic MCP sign-in (Milestone 6), kept apart from `auth` so a PC rolled back to 3.1.0 still reads the file
 * (it ignores this field). Endpoints come from the registry (shared sign-ins) or from discovery (RFC 9728 /
 * RFC 8414), checked before they are stored. The tokens themselves are in the vault, never here.
 */
export const OAuthSettings = z.object({
  method: z.enum(['device', 'code']),
  /** Registry connector whose shared client is used (device flow), if any. */
  connector: z.string().max(40).optional(),
  /** The authorization server's issuer (https). */
  issuer: z.string().url().max(300),
  authorizationEndpoint: z.string().url().max(300).optional(),
  tokenEndpoint: z.string().url().max(300),
  deviceEndpoint: z.string().url().max(300).optional(),
  revocationEndpoint: z.string().url().max(300).optional(),
  registrationEndpoint: z.string().url().max(300).optional(),
  /** RFC 8707 resource (the MCP server). */
  resource: z.string().url().max(300).optional(),
  scopes: z.array(z.string().max(100)).max(20).default([]),
});
export type OAuthSettings = z.infer<typeof OAuthSettings>;

/** What the last probe found (Milestone 6 §2.1). No secrets. */
export const ProbeInfo = z.object({
  kind: z.enum(['none', 'oauth', 'manual', 'unknown']),
  /** oauth found but no way to register a client: why. */
  signInUnavailable: z.string().max(200).nullable().default(null),
  /** A documentation link the server advertised (https only). */
  serverDocs: z.string().max(300).nullable().default(null),
  checkedAt: z.string(),
});
export type ProbeInfo = z.infer<typeof ProbeInfo>;

export const ToolPolicy = z.enum(['allow', 'ask', 'off']);
export type ToolPolicy = z.infer<typeof ToolPolicy>;

export const IntegrationConfig = z
  .object({
    id: IntegrationId,
    name: z.string().min(1).max(80),
    /** Catalog template it was made from (gmail, github, filesystem), or custom. */
    template: z.string().max(32).default('custom'),
    enabled: z.boolean().default(true),
    transport: Transport,
    secrets: z.array(SecretRef).max(16).default([]),
    auth: Auth.default({ kind: 'none' }),
    /** Agents that may use it: all of them, or only these. */
    agents: z.union([z.literal('all'), z.array(ProviderId).max(16)]).default('all'),
    /** Per-tool overrides; tools not listed get the default from policy.ts. */
    tools: z.record(z.string().max(128), ToolPolicy).default({}),
    /** Extra tools the owner marked sensitive (on top of the built-in rules). */
    sensitive: z.array(z.string().max(128)).max(256).default([]),
    createdAt: z.string().default(() => new Date().toISOString()),
    /** Added with the CLI on this PC, or from the phone (connection settings read-only there). */
    origin: z.enum(['cli', 'phone']).default('cli'),
    /** Remote servers added from the phone start untrusted: every tool asks (plan §13). */
    trust: z.enum(['trusted', 'untrusted']).default('trusted'),
    /**
     * Connect to private / loopback / link-local addresses (a server on this PC or the LAN). Only
     * settable with the CLI (`--allow-private`); never from the phone (plan §9.2).
     */
    allowPrivateNetwork: z.boolean().default(false),
    /** Tool-definition fingerprints (plan §9.4), by tool name. */
    fingerprints: z.record(z.string().max(128), z.string().regex(/^[0-9a-f]{64}$/)).default({}),
    /** Tools whose definition changed since last seen (reset to Ask until the owner sets them). */
    changedTools: z.array(z.string().max(128)).max(300).default([]),
    /** Generic sign-in settings (3.2.0+). */
    oauth: OAuthSettings.optional(),
    /** The last connection probe (3.2.0+). */
    probe: ProbeInfo.optional(),
  })
  .refine((c) => c.transport.type !== 'stdio' || c.secrets.every((s) => s.target === 'env'), {
    message: 'a stdio server takes secrets as environment variables only',
  })
  .refine((c) => c.transport.type === 'stdio' || c.secrets.every((s) => s.target === 'header'), {
    message: 'an HTTP server takes secrets as headers only',
  })
  .refine((c) => c.auth.kind !== 'google' || c.transport.type !== 'stdio', {
    message: 'Google sign-in is for HTTP servers',
  });
export type IntegrationConfig = z.infer<typeof IntegrationConfig>;
export type IntegrationInput = z.input<typeof IntegrationConfig>;

export const IntegrationsFile = z.object({
  version: z.literal(1).default(1),
  /** Increases with every change (plan §9.6); the phone's `ifRevision` is checked against it. */
  revision: z.number().int().nonnegative().default(0),
  /** The owner allows changes from the app (`pocket-agent mcp phone-changes`); on by default. */
  phoneChanges: z.boolean().default(true),
  integrations: z.array(IntegrationConfig).default([]),
});
export type IntegrationsFile = z.infer<typeof IntegrationsFile>;

/** Whether an agent may use an integration. */
export function allowsAgent(config: IntegrationConfig, agent: string): boolean {
  if (!ProviderId.safeParse(agent).success) return false;
  return config.agents === 'all' || config.agents.includes(agent as ProviderId);
}
