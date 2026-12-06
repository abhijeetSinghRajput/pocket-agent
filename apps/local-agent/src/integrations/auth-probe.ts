import { connectorFor, parseBearerChallenge, serverProvidedLink, sharedSignInFor } from '@pocket-agent/core';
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

export async function probeServer(
  serverUrl: string,
  fetchFn: FetchFn,
  opts: { template?: string } = {},
): Promise<ProbeResult> {
  const unknown = (reason: string): ProbeResult => ({
    kind: 'unknown',
    signInUnavailable: null,
    serverDocs: null,
    reason,
  });
  let res: Response;
  try {
    res = await withTimeout((signal) =>
      fetchFn(serverUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: initializeBody,
        signal,
        redirect: 'manual',
      }),
    );
  } catch (err) {
    return unknown(err instanceof Error ? err.message : 'no answer');
  }

  if (res.ok) {
    let j: unknown = null;
    try {
      j = await readJson(res);
    } catch {
      /* not JSON */
    }
    const result = (j as { result?: { serverInfo?: ServerInfoSeen } } | null)?.result;
    if (!result) return unknown('not an MCP answer');
    return {
      kind: 'none',
      signInUnavailable: null,
      serverDocs: null,
      ...(result.serverInfo ? { serverInfo: result.serverInfo } : {}),
    };
  }
  await res.text().catch(() => '');
  if (res.status !== 401 && res.status !== 403) return unknown(`HTTP ${res.status}`);

  const manual = (serverDocs: string | null = null): ProbeResult => ({
    kind: 'manual',
    signInUnavailable: null,
    serverDocs,
  });
  const challenge = parseBearerChallenge(res.headers.get('www-authenticate'));
  const prmUrl = challenge?.['resource_metadata'];
  if (!prmUrl) return manual();
  const prm = await getJson(fetchFn, prmUrl);
  if (!prm) return manual();
  // The metadata must describe this server (RFC 9728 §3.3): same origin as the MCP URL.
  const resource = prm['resource'];
  if (!isHttps(resource) || new URL(resource).origin !== new URL(serverUrl).origin) return manual();
  const serverDocs =
    serverProvidedLink(
      typeof prm['resource_documentation'] === 'string' ? prm['resource_documentation'] : null,
    )?.url ?? null;
  const issuer = Array.isArray(prm['authorization_servers']) ? prm['authorization_servers'][0] : undefined;
  if (!isHttps(issuer)) return manual(serverDocs);
  const scopes = (challenge?.['scope'] ?? '').split(/\s+/).filter(Boolean).slice(0, 20);

  // A shared Pocket Agent sign-in for a verified connector (device flow, no registration needed).
  const connector = connectorFor({ template: opts.template ?? null, url: serverUrl });
  const shared = sharedSignInFor(connector?.id);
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
        connector: connector!.id,
        issuer: stripSlash(issuer),
        tokenEndpoint: shared.tokenEndpoint,
        deviceEndpoint: shared.deviceEndpoint,
        resource,
        scopes: [...shared.scopes],
      },
      signInUnavailable: null,
      serverDocs,
    };
  }

  const meta = await discoverAuthorizationServer(fetchFn, issuer);
  if (!meta) return manual(serverDocs);
  const authorizationEndpoint = meta['authorization_endpoint'];
  const tokenEndpoint = meta['token_endpoint'];
  const pkce = Array.isArray(meta['code_challenge_methods_supported'])
    ? (meta['code_challenge_methods_supported'] as unknown[]).includes('S256')
    : false;
  if (!isHttps(authorizationEndpoint) || !isHttps(tokenEndpoint) || !pkce) return manual(serverDocs);
  const registrationEndpoint = isHttps(meta['registration_endpoint'])
    ? meta['registration_endpoint']
    : undefined;
  const revocationEndpoint = isHttps(meta['revocation_endpoint']) ? meta['revocation_endpoint'] : undefined;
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
  };
}
