import {
  connectorById,
  connectorFor,
  managedProviderForIssuer,
  parseBearerChallenge,
  serverProvidedLink,
  sharedSignInFor,
} from '@pocket-agent/core';
import type { OAuthSettings } from './config.js';

/**
 * Finds out how a remote MCP server authenticates (docs/mcp-integrations-m6-plan.md §2.1), without
 * credentials: an unauthenticated `initialize`, then — on a 401 that points to it — the Protected Resource
 * Metadata (RFC 9728) and the Authorization Server Metadata (RFC 8414 / OpenID discovery). Every request
 * goes through the caller's fetch, which for remote servers is the SSRF guard (plan §9.2): metadata URLs come
 * from the server and are untrusted.
 *
 *   none    → initialize works without credentials
 *   oauth   → sign-in is described and usable (or described but no client can be registered: see
 *             `signInUnavailable`)
 *   manual  → 401/403 without usable sign-in metadata: needs details the server didn't describe
 *             (NOT taken as proof that an API key is needed)
 *   unknown → no answer, not MCP, server error
 */

export type FetchFn = typeof fetch;

export interface ServerInfoSeen {
  name?: string;
  icons?: { src: string; mimeType?: string; sizes?: string[]; theme?: 'light' | 'dark' }[];
  websiteUrl?: string;
}

export interface ProbeResult {
  kind: 'none' | 'oauth' | 'manual' | 'unknown';
  /** Usable sign-in settings (kind oauth). */
  oauth?: OAuthSettings;
  /** kind oauth but no way to get a client: why (shown with the credential alternative). */
  signInUnavailable: string | null;
  /** A documentation link the server advertised (https only). */
  serverDocs: string | null;
  /** From an unauthenticated initialize, when the server answered one. */
  serverInfo?: ServerInfoSeen;
  /** Why it is unknown (for the PC log; never shown raw). */
  reason?: string;
  /** M8.3: where sign-in was detected. */
  detectedBy?: DetectedBy;
  /** M8.3: `none` not proven by a tool call (always true from the probe). */
  provisional?: boolean;
  /** M8.3: the registry connector to switch to (its own Google sign-in). */
  suggestedConnector?: string | null;
}

const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 256 * 1024;

async function withTimeout<T>(p: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    return await p(ac.signal);
  } finally {
    clearTimeout(t);
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length > MAX_JSON_BYTES) throw new Error('response too large');
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('text/event-stream')) {
    const data = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
      .pop();
    return data ? JSON.parse(data) : null;
  }
  return JSON.parse(text);
}

const isHttps = (u: unknown): u is string => {
  if (typeof u !== 'string') return false;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && !x.username && !x.password;
  } catch {
    return false;
  }
};

const stripSlash = (s: string) => s.replace(/\/+$/, '');

async function getJson(fetchFn: FetchFn, url: string): Promise<Record<string, unknown> | null> {
  if (!isHttps(url)) return null;
  try {
    return await withTimeout(async (signal) => {
      const res = await fetchFn(url, { headers: { accept: 'application/json' }, signal, redirect: 'manual' });
      if (!res.ok) return null;
      const j = await readJson(res);
      return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
    });
  } catch {
    return null;
  }
}

/** RFC 8414 §3 (path insertion), then the issuer-relative and OpenID forms. */
function metadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname === '/' ? '' : stripSlash(u.pathname);
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${stripSlash(issuer)}/.well-known/openid-configuration`,
  ];
}

/** The authorization server's metadata, only if its `issuer` is exactly the one we asked for. */
export async function discoverAuthorizationServer(
  fetchFn: FetchFn,
  issuer: string,
): Promise<Record<string, unknown> | null> {
  if (!isHttps(issuer)) return null;
  for (const url of metadataUrls(issuer)) {
    const meta = await getJson(fetchFn, url);
    if (meta && typeof meta['issuer'] === 'string' && stripSlash(meta['issuer']) === stripSlash(issuer))
      return meta;
  }
  return null;
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'pocket-agent-probe', version: '1' },
  },
});

/** Where sign-in was detected (Milestone 8.3): a 200 at `initialize` never proves a server needs none. */
export type DetectedBy = 'initialize' | 'tools-list' | 'well-known' | 'tool-call';

const initializedNote = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
const toolsListBody = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

/** RFC 9728 §3.1: the path-form well-known address of the resource's metadata, then the root form. */
function wellKnownUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const p = stripSlash(u.pathname);
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return p ? [`${root}${p}`, root] : [root];
}

async function post(
  fetchFn: FetchFn,
  url: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return withTimeout((signal) =>
    fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body,
      signal,
      redirect: 'manual',
    }),
  );
}

/**
 * How a remote MCP server authenticates, found without credentials and without side effects (M8.3; the probe never
 * calls a tool). In order: an unauthenticated `initialize`; if that answers, an unauthenticated `tools/list`; if that
 * answers too, the well-known Protected Resource Metadata. A challenge (401/403) at any of them, or metadata found
 * there, leads to discovery. Only a server with none of these is `none`, and then only provisionally: a later
 * challenge on any request (see `nextAuthState` in core) turns it into a sign-in.
 *
 * `resourceMetadata`: the address a runtime challenge named (re-discovery after a 401 on a tool call).
 */
export async function probeServer(
  serverUrl: string,
  fetchFn: FetchFn,
  opts: { template?: string; resourceMetadata?: string; scopes?: string[]; detectedBy?: DetectedBy } = {},
): Promise<ProbeResult> {
  const unknown = (reason: string): ProbeResult => ({
    kind: 'unknown',
    signInUnavailable: null,
    serverDocs: null,
    reason,
  });
  if (opts.resourceMetadata) {
    return (
      (await discover(serverUrl, fetchFn, opts, {
        prmUrl: opts.resourceMetadata,
        scopes: opts.scopes ?? [],
        detectedBy: opts.detectedBy ?? 'tool-call',
      })) ?? manual(null, opts.detectedBy ?? 'tool-call')
    );
  }
  let res: Response;
  try {
    res = await post(fetchFn, serverUrl, initializeBody);
  } catch (err) {
    return unknown(err instanceof Error ? err.message : 'no answer');
  }

  if (!res.ok) {
    await res.text().catch(() => '');
    if (res.status !== 401 && res.status !== 403) return unknown(`HTTP ${res.status}`);
    return challenged(serverUrl, fetchFn, opts, res, 'initialize');
  }
  let j: unknown = null;
  try {
    j = await readJson(res);
  } catch {
    /* not JSON */
  }
  const result = (j as { result?: { serverInfo?: ServerInfoSeen } } | null)?.result;
  if (!result) return unknown('not an MCP answer');
  const seen = result.serverInfo ? { serverInfo: result.serverInfo } : {};

  // 2. tools/list, unauthenticated (same session when the server gave one). Never a tool call.
  const session = res.headers.get('mcp-session-id');
  try {
    const headers: Record<string, string> = session ? { 'mcp-session-id': session } : {};
    if (session)
      await post(fetchFn, serverUrl, initializedNote, headers).then((r) => r.text().catch(() => ''));
    const list = await post(fetchFn, serverUrl, toolsListBody, headers);
    if (list.status === 401 || list.status === 403) {
      await list.text().catch(() => '');
      return { ...(await challenged(serverUrl, fetchFn, opts, list, 'tools-list')), ...seen };
    }
    await list.text().catch(() => '');
  } catch {
    /* no answer to tools/list: decided by the metadata below */
  }

  // 3. The well-known Protected Resource Metadata: a server may describe sign-in it only asks for on tool calls.
  const lazy = await discover(serverUrl, fetchFn, opts, {
    prmUrl: null,
    scopes: [],
    detectedBy: 'well-known',
  });
  if (lazy) return { ...lazy, ...seen };
  return {
    kind: 'none',
    signInUnavailable: null,
    serverDocs: null,
    detectedBy: 'initialize',
    provisional: true,
    ...seen,
  };
}

function manual(serverDocs: string | null, detectedBy: DetectedBy): ProbeResult {
  return { kind: 'manual', signInUnavailable: null, serverDocs, detectedBy };
}

/** A 401/403: its `resource_metadata` (or the well-known address), else a key or token is needed. */
async function challenged(
  serverUrl: string,
  fetchFn: FetchFn,
  opts: { template?: string },
  res: Response,
  detectedBy: DetectedBy,
): Promise<ProbeResult> {
  const challenge = parseBearerChallenge(res.headers.get('www-authenticate'));
  const scopes = (challenge?.['scope'] ?? '').split(/\s+/).filter(Boolean).slice(0, 20);
  return (
    (await discover(serverUrl, fetchFn, opts, {
      prmUrl: challenge?.['resource_metadata'] ?? null,
      scopes,
      detectedBy,
    })) ?? manual(null, detectedBy)
  );
}

/**
 * From Protected Resource Metadata (the named address, else the well-known ones) to a sign-in. Null when there is
 * no usable metadata. An issuer that belongs to a managed provider (Google) is never used through discovery: on its
 * registry connector's own host the owner is offered to switch to that connector; anywhere else sign-in is refused.
 */
async function discover(
  serverUrl: string,
  fetchFn: FetchFn,
  opts: { template?: string },
  at: { prmUrl: string | null; scopes: string[]; detectedBy: DetectedBy },
): Promise<ProbeResult | null> {
  let prm: Record<string, unknown> | null = null;
  for (const url of at.prmUrl ? [at.prmUrl] : wellKnownUrls(serverUrl)) {
    prm = await getJson(fetchFn, url);
    if (prm) break;
  }
  if (!prm) return null;
  // The metadata must describe this server (RFC 9728 §3.3): same origin as the MCP URL.
  const resource = prm['resource'];
  if (!isHttps(resource) || new URL(resource).origin !== new URL(serverUrl).origin) return null;
  const serverDocs =
    serverProvidedLink(
      typeof prm['resource_documentation'] === 'string' ? prm['resource_documentation'] : null,
    )?.url ?? null;
  const issuer = Array.isArray(prm['authorization_servers']) ? prm['authorization_servers'][0] : undefined;
  if (!isHttps(issuer)) return manual(serverDocs, at.detectedBy);
  const known = connectorFor({ template: opts.template ?? null, url: serverUrl });
  const def = known ? connectorById(known.id) : null;

  // Reserved issuer (Pocket Agent's own Google app): only for that provider's registry connectors.
  const provider = managedProviderForIssuer(issuer);
  if (provider) {
    const here = def?.auth.some((s) => s.kind === 'managed' && s.provider === provider) ? def : null;
    return {
      kind: 'oauth',
      signInUnavailable: here
        ? `Switch to ${here.name} to sign in with Google.`
        : 'This server uses Google sign-in, which Pocket Agent only offers for Google’s own services.',
      serverDocs,
      detectedBy: at.detectedBy,
      suggestedConnector: here?.id ?? null,
    };
  }

  // A shared Pocket Agent sign-in for a verified connector (device flow, no registration needed).
  const shared = sharedSignInFor(known?.id);
  if (
    shared?.flow === 'device' &&
    shared.deviceEndpoint &&
    shared.tokenEndpoint &&
    new URL(shared.tokenEndpoint).host === new URL(issuer).host
  ) {
    return {
      kind: 'oauth',
      oauth: {
        method: 'device',
        connector: known!.id,
        issuer: stripSlash(issuer),
        tokenEndpoint: shared.tokenEndpoint,
        deviceEndpoint: shared.deviceEndpoint,
        resource,
        scopes: [...shared.scopes],
      },
      signInUnavailable: null,
      serverDocs,
      detectedBy: at.detectedBy,
    };
  }

  const meta = await discoverAuthorizationServer(fetchFn, issuer);
  if (!meta) return manual(serverDocs, at.detectedBy);
  const authorizationEndpoint = meta['authorization_endpoint'];
  const tokenEndpoint = meta['token_endpoint'];
  const pkce = Array.isArray(meta['code_challenge_methods_supported'])
    ? (meta['code_challenge_methods_supported'] as unknown[]).includes('S256')
    : false;
  if (!isHttps(authorizationEndpoint) || !isHttps(tokenEndpoint) || !pkce)
    return manual(serverDocs, at.detectedBy);
  const registrationEndpoint = isHttps(meta['registration_endpoint'])
    ? meta['registration_endpoint']
    : undefined;
  const revocationEndpoint = isHttps(meta['revocation_endpoint']) ? meta['revocation_endpoint'] : undefined;
  // Scopes: the challenge's, else the registry's reviewed set, else what the metadata lists (capped).
  const registry = def?.auth.find((s) => s.kind === 'discover' && s.scopes);
  const listed = Array.isArray(prm['scopes_supported'])
    ? (prm['scopes_supported'] as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const scopes = at.scopes.length
    ? at.scopes
    : registry?.kind === 'discover' && registry.scopes
      ? [...registry.scopes.required, ...(registry.scopes.optional ?? [])]
      : listed.slice(0, 20);
  const oauth: OAuthSettings = {
    method: 'code',
    issuer: stripSlash(issuer),
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    resource,
    scopes,
  };
  return {
    kind: 'oauth',
    oauth,
    signInUnavailable: registrationEndpoint
      ? null
      : "This service supports sign-in, but Pocket Agent can't register with it yet.",
    serverDocs,
    detectedBy: at.detectedBy,
  };
}
