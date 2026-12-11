import { authFailureFrom, parseBearerChallenge, type AuthFailure } from './connection-guide.js';
import { googleSignInMode, type GoogleSignInMode } from './integration-accounts.js';
import { mcpHost } from './mcp-host.js';
import {
  MANAGED_PROVIDERS,
  type ConnectorDefinition,
  type ManagedProviderId,
  type ScopeSet,
} from './mcp-registry.js';

/**
 * How a connection signs in (Milestone 8.1.2): which client to use for an authorization server, what the app
 * offers (OAuth first, a key last), and how an authentication challenge on ANY request changes the connection.
 * Pure functions shared by the PC, the server and the app; nothing here talks to the network.
 */

// ---------------------------------------------------------------- client source

export type ClientSource =
  | { source: 'managed'; provider: ManagedProviderId }
  | { source: 'shared' }
  | { source: 'cimd' }
  | { source: 'dcr' }
  | { source: 'none'; reason: 'provider_reserved' | 'no_client' };

const stripSlash = (s: string) => s.replace(/\/+$/, '');
const sameIssuer = (a: string, b: string) => stripSlash(a) === stripSlash(b);
const hostOf = (u: string | null | undefined) => {
  try {
    return u ? new URL(u).host.toLowerCase() : null;
  } catch {
    return null;
  }
};
const isHttpsUrl = (u: string | null | undefined): u is string => {
  try {
    if (!u) return false;
    const x = new URL(u);
    return x.protocol === 'https:' && !x.username && !x.password;
  } catch {
    return false;
  }
};

/** The managed provider whose issuer this is, if any (its sign-in is reserved for its registry hosts). */
export function managedProviderForIssuer(issuer: string): ManagedProviderId | null {
  for (const p of Object.values(MANAGED_PROVIDERS)) if (sameIssuer(p.issuer, issuer)) return p.id;
  return null;
}

/**
 * Which client signs in to `issuer` for the MCP server at `serverUrl`, in order: the registry's managed or shared
 * client (only on that connector's own exact host), then a Client ID Metadata Document (only when enabled and the
 * server advertises it), then Dynamic Client Registration, else none. An issuer that belongs to a managed provider is
 * never used through discovery on any other host (`provider_reserved`): Pocket Agent's Google app only ever signs in
 * to Google's own servers.
 */
export function resolveClientSource(input: {
  serverUrl: string;
  connector: ConnectorDefinition | null;
  issuer: string;
  registrationEndpoint?: string | null;
  cimdSupported?: boolean;
  cimdEnabled: boolean;
}): ClientSource {
  const host = mcpHost(input.serverUrl);
  const c = input.connector && host && input.connector.match.hosts.includes(host) ? input.connector : null;
  if (c) {
    for (const s of c.auth) {
      if (s.kind === 'managed' && sameIssuer(MANAGED_PROVIDERS[s.provider].issuer, input.issuer)) {
        return { source: 'managed', provider: s.provider };
      }
      if (s.kind === 'shared' && c.sharedSignIn?.tokenEndpoint) {
        if (hostOf(c.sharedSignIn.tokenEndpoint) === hostOf(input.issuer)) return { source: 'shared' };
      }
    }
  }
  if (managedProviderForIssuer(input.issuer)) return { source: 'none', reason: 'provider_reserved' };
  if (input.cimdEnabled && input.cimdSupported === true) return { source: 'cimd' };
  if (isHttpsUrl(input.registrationEndpoint)) return { source: 'dcr' };
  return { source: 'none', reason: 'no_client' };
}

// ---------------------------------------------------------------- what the app offers

export type AuthOption =
  | { kind: 'managed'; provider: ManagedProviderId; scopes: ScopeSet }
  /** The developer's own Google client on the PC: only for a connection that already uses it. */
  | { kind: 'custom'; provider: ManagedProviderId }
  | { kind: 'shared'; flow: 'device' | 'code' }
  | { kind: 'oauth'; method: 'device' | 'code' }
  | { kind: 'manual' };

export interface AuthOptions {
  /** In order: the first is the primary action; `manual` (a key or token) is always last when offered. */
  options: AuthOption[];
  /** Why no sign-in can be offered right now (shown instead of a button), or null. */
  unavailable: 'managed_unavailable' | 'no_client' | 'provider_reserved' | 'unknown' | null;
}

/** What the PC's probe found (the mirror's `connection`), for a server that isn't matched by a managed strategy. */
export interface DiscoveredAuth {
  kind: 'none' | 'oauth' | 'manual' | 'unknown';
  signIn?: { method: 'device' | 'code' } | null;
  signInUnavailable?: string | null;
}

const manualAllowed = (c: ConnectorDefinition | null) => {
  if (!c) return true;
  const m = c.auth.find((s) => s.kind === 'manual');
  return m?.kind === 'manual' && m.unsupported === undefined;
};

/**
 * The sign-in choices for a connection, OAuth first and a key last (never offered when the service can't accept
 * one; nothing at all for servers that need no sign-in). Managed sign-in follows `googleSignInMode`: the owner's
 * choice, then the connection's own custom client, then managed when this PC can use it.
 */
export function authOptions(input: {
  connector: ConnectorDefinition | null;
  discovered?: DiscoveredAuth | null;
  /** Per provider, from the server (`IntegrationsResponse.managed` / `managedGoogle`); absent on older servers. */
  managedAvailable?: Partial<Record<ManagedProviderId, boolean>>;
  /** The connection's saved Google mode, and the owner's explicit choice in this screen. */
  savedMode?: GoogleSignInMode | null;
  chosenMode?: GoogleSignInMode | null;
}): AuthOptions {
  const c = input.connector;
  const strategies = c?.auth ?? [{ kind: 'discover' as const }, { kind: 'manual' as const }];
  const options: AuthOption[] = [];
  let unavailable: AuthOptions['unavailable'] = null;
  for (const s of strategies) {
    if (s.kind === 'none') return { options: [], unavailable: null };
    if (s.kind === 'managed') {
      const available = input.managedAvailable?.[s.provider];
      const mode = googleSignInMode({
        chosen: input.chosenMode ?? null,
        saved: input.savedMode ?? null,
        ...(available !== undefined ? { managedAvailable: available } : {}),
        ...(c?.capabilities?.authentication?.defaultMode === 'custom'
          ? { defaultMode: 'custom' as const }
          : {}),
      });
      const customInUse = input.savedMode === 'custom' || input.chosenMode === 'custom';
      if (mode === 'managed') options.push({ kind: 'managed', provider: s.provider, scopes: s.scopes });
      else if (customInUse) options.push({ kind: 'custom', provider: s.provider });
      else unavailable = 'managed_unavailable';
    }
    if (s.kind === 'shared' && c?.sharedSignIn) options.push({ kind: 'shared', flow: c.sharedSignIn.flow });
    if (s.kind === 'discover') {
      const d = input.discovered;
      if (!d || d.kind === 'unknown') unavailable ??= 'unknown';
      else if (d.kind === 'none') return { options: [], unavailable: null };
      else if (d.kind === 'oauth' && d.signIn && !d.signInUnavailable) {
        options.push({ kind: 'oauth', method: d.signIn.method });
      } else if (d.kind === 'oauth') unavailable ??= 'no_client';
    }
    if (s.kind === 'manual' && manualAllowed(c)) options.push({ kind: 'manual' });
  }
  if (options.some((o) => o.kind !== 'manual')) unavailable = null;
  return { options, unavailable };
}

// ---------------------------------------------------------------- challenges on any request

/** Which MCP exchange answered: a challenge can come at any of them, not only `initialize`. */
export type RequestKind = 'initialize' | 'tools/list' | 'tools/call' | 'stream' | 'other';

export interface AuthChallenge {
  requestKind: RequestKind;
  status: 401 | 403;
  failure: AuthFailure;
  /** 403 with `insufficient_scope`: more access needed (step-up), not a sign-out. */
  insufficientScope: boolean;
  /** Scopes the server asked for (challenge `scope`), up to 20. */
  scopes: string[];
  /** `resource_metadata` from the challenge, only if https and on the MCP server's own origin. */
  resourceMetadata: string | null;
  /** The challenge named metadata elsewhere (ignored; never a reason to treat the server as open). */
  metadataRejected: boolean;
}

/**
 * Whether a response is an authentication challenge: any 401 (with or without `WWW-Authenticate`; the body is never
 * needed, Google answers 401 with a JSON-RPC result), or a 403 with `insufficient_scope`. Other 403s are "access
 * refused", not a sign-in problem. Builds on `authFailureFrom`, unchanged.
 */
export function classifyChallenge(input: {
  status: number;
  wwwAuthenticate?: string | null;
  body?: string | null;
  requestKind: RequestKind;
  serverUrl: string;
}): AuthChallenge | null {
  if (input.status !== 401 && input.status !== 403) return null;
  const f = authFailureFrom(input);
  if (input.status === 403 && f?.failure !== 'insufficient_scope') return null;
  const c = parseBearerChallenge(input.wwwAuthenticate);
  const named = c?.['resource_metadata'] ?? null;
  let resourceMetadata: string | null = null;
  if (named) {
    try {
      const u = new URL(named);
      const s = new URL(input.serverUrl);
      if (isHttpsUrl(named) && u.origin === s.origin) resourceMetadata = u.toString();
    } catch {
      /* invalid: rejected below */
    }
  }
  return {
    requestKind: input.requestKind,
    status: input.status,
    failure: f?.failure ?? 'rejected',
    insufficientScope: f?.failure === 'insufficient_scope',
    scopes: (f?.scopes ?? []).slice(0, 20),
    resourceMetadata,
    metadataRejected: named !== null && resourceMetadata === null,
  };
}

/** At most one re-discovery per connection in this window (a burst of challenges never storms the server). */
export const REDISCOVERY_INTERVAL_MS = 10 * 60_000;

export interface ChallengeState {
  /** The connection has OAuth tokens, a pasted key, or nothing. */
  credential: 'oauth' | 'key' | null;
  /** Already refreshed once for this challenge (a second 401 means the sign-in is gone). */
  refreshed: boolean;
  /** First challenge ever seen (ISO); once set, later 200s never make the server "no sign-in" again. */
  authRequiredSeenAt: string | null;
  lastRediscoveryAt: string | null;
}

export type ChallengeAction =
  | 'refresh_then_retry'
  | 'reauthorize'
  | 'rediscover'
  | 'step_up'
  /** More access was asked for, but there is no registry allowlist to approve it: nothing is requested. */
  | 'step_up_refused'
  | 'key_rejected'
  | 'rate_limited';

export interface ChallengeOutcome {
  action: ChallengeAction;
  lifecycle: 'needs_auth' | 'auth_expired' | 'insufficient_scope';
  authRequiredSeenAt: string;
  lastRediscoveryAt: string | null;
  /**
   * step_up: the scopes to ask for: the registry's required scopes plus only those requested scopes the registry
   * allows. step_up_refused: always empty. A server-requested scope never gets here without a registry allowlist.
   */
  scopes?: string[];
}

/**
 * What a challenge on any request does (v2 §C.3): refresh once, then sign in again; re-discover (rate-limited) when
 * there are no credentials; step up only within the registry's allowlist (`registryScopes`: the connector's
 * required + optional scopes); never back to "no sign-in" (sticky).
 *
 * Scopes a server asks for are untrusted input: without an applicable registry allowlist (an unknown connector, or a
 * strategy without a scope set) the outcome is `step_up_refused` with no scopes, never the server's list.
 */
export function nextAuthState(
  state: ChallengeState,
  challenge: AuthChallenge,
  now: number,
  registryScopes?: ScopeSet,
): ChallengeOutcome {
  const seen = state.authRequiredSeenAt ?? new Date(now).toISOString();
  const base = { authRequiredSeenAt: seen, lastRediscoveryAt: state.lastRediscoveryAt };
  if (challenge.insufficientScope) {
    if (!registryScopes) {
      return { ...base, action: 'step_up_refused', lifecycle: 'insufficient_scope', scopes: [] };
    }
    const allowed = new Set([...registryScopes.required, ...(registryScopes.optional ?? [])]);
    const approved = challenge.scopes.filter((x) => allowed.has(x));
    const scopes = [...new Set([...registryScopes.required, ...approved])];
    return { ...base, action: 'step_up', lifecycle: 'insufficient_scope', scopes };
  }
  if (state.credential === 'oauth') {
    return state.refreshed
      ? { ...base, action: 'reauthorize', lifecycle: 'auth_expired' }
      : { ...base, action: 'refresh_then_retry', lifecycle: 'needs_auth' };
  }
  if (state.credential === 'key') return { ...base, action: 'key_rejected', lifecycle: 'needs_auth' };
  const last = state.lastRediscoveryAt ? Date.parse(state.lastRediscoveryAt) : NaN;
  if (Number.isFinite(last) && now - last < REDISCOVERY_INTERVAL_MS) {
    return { ...base, action: 'rate_limited', lifecycle: 'needs_auth' };
  }
  return {
    authRequiredSeenAt: seen,
    lastRediscoveryAt: new Date(now).toISOString(),
    action: 'rediscover',
    lifecycle: 'needs_auth',
  };
}

/**
 * A new probe result, kept sticky: after any challenge a server is never "none" again, whatever a later 200 says
 * (only removing and re-adding the connection resets it).
 */
export function stickyProbeKind(
  probed: DiscoveredAuth['kind'],
  authRequiredSeenAt: string | null,
): DiscoveredAuth['kind'] {
  return probed === 'none' && authRequiredSeenAt ? 'manual' : probed;
}

// ---------------------------------------------------------------- Client ID Metadata Document

/**
 * Where Pocket Agent's Client ID Metadata Document is served on its API (the document's URL is its
 * `client_id`). Authorization servers that refuse to register Pocket Agent's hosted callback (Vercel only
 * allowlists DCR redirects) accept a CIMD client without a review; each user still approves it.
 */
export const CLIENT_METADATA_PATH = '/oauth/client-metadata.json';
export const CLIENT_LOGO_PATH = '/oauth/pocket-agent-logo.png';

/** The CIMD `client_id` for the API that owns `callbackUrl` (same origin), or null if it isn't https. */
export function clientMetadataUrl(callbackUrl: string): string | null {
  try {
    const u = new URL(CLIENT_METADATA_PATH, callbackUrl);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}
