import { createHash, randomBytes } from 'node:crypto';
import { clientMetadataUrl, deviceVerificationAllowed, sharedSignInFor } from '@pocket-agent/core';
import { discoverAuthorizationServer } from './auth-probe.js';
import type { OAuthSettings } from './config.js';
import { NeedsAuthError } from './google-oauth.js';
import type { ClientRegistration, OAuthTokens, Vault } from './vault.js';

/**
 * Generic MCP sign-in on this PC (docs/mcp-integrations-m6-plan.md §2.3, §2.6.1, §11). Tokens, device codes
 * and PKCE verifiers stay on the PC; the phone only ever sees the user code and the verification address
 * (device flow) or the consent URL (code flow), and the server only relays a one-time code.
 */

export type FetchFn = typeof fetch;

export class OAuthFlowError extends Error {
  constructor(
    readonly code: 'unexpected_host' | 'oauth_failed' | 'not_configured' | 'not_supported',
    message: string,
  ) {
    super(message);
  }
}

const REFRESH_MARGIN_MS = 120_000;
const b64url = (b: Buffer) => b.toString('base64url');

/**
 * The client's credentials for the token endpoint: the secret its registration came with, when it came with one
 * (client_secret_post in the body, or client_secret_basic in a header); nothing for a public client.
 */
export function clientAuth(
  reg: ClientRegistration | undefined,
  clientId: string,
): { body: Record<string, string>; headers: Record<string, string> } {
  if (!reg?.clientSecret || reg.clientId !== clientId) return { body: {}, headers: {} };
  if (reg.tokenAuth === 'client_secret_basic') {
    const enc = (s: string) => encodeURIComponent(s);
    const basic = Buffer.from(`${enc(clientId)}:${enc(reg.clientSecret)}`).toString('base64');
    return { body: {}, headers: { authorization: `Basic ${basic}` } };
  }
  return { body: { client_secret: reg.clientSecret }, headers: {} };
}

async function postForm(
  fetchFn: FetchFn,
  url: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
  const text = await res.text();
  const parse = (): Record<string, unknown> => {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Some token endpoints answer form-encoded unless asked otherwise.
      return Object.fromEntries(new URLSearchParams(text));
    }
  };
  return { status: res.status, json: parse() };
}

/** Turns a token endpoint answer into stored tokens (errors as OAuthFlowError). */
export function tokensFrom(
  j: Record<string, unknown>,
  clientId: string,
  now: number,
  previous?: OAuthTokens,
): OAuthTokens {
  if (typeof j['access_token'] !== 'string' || !j['access_token']) {
    throw new OAuthFlowError(
      'oauth_failed',
      String(j['error_description'] ?? j['error'] ?? j['message'] ?? 'no access token'),
    );
  }
  const num = (v: unknown) =>
    typeof v === 'number' ? v : typeof v === 'string' && v ? Number(v) : undefined;
  const expiresIn = num(j['expires_in']);
  const refreshIn = num(j['refresh_token_expires_in']);
  const refreshToken = typeof j['refresh_token'] === 'string' ? j['refresh_token'] : previous?.refreshToken;
  const scope = typeof j['scope'] === 'string' ? j['scope'] : previous?.scope;
  return {
    accessToken: j['access_token'],
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn ? { expiresAt: now + expiresIn * 1000 } : {}),
    ...(refreshIn
      ? { refreshExpiresAt: now + refreshIn * 1000 }
      : previous?.refreshExpiresAt
        ? { refreshExpiresAt: previous.refreshExpiresAt }
        : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(previous?.account ? { account: previous.account } : {}),
    clientId,
    obtainedAt: new Date(now).toISOString(),
  };
}

// ---------------------------------------------------------------- device flow (RFC 8628)

export interface DeviceStart {
  userCode: string;
  verificationUri: string;
  expiresAt: string;
  interval: number;
}

interface Pending {
  cancelled: boolean;
  timer: NodeJS.Timeout | null;
  wake: (() => void) | null;
}

export interface DeviceDeps {
  vault: Vault;
  fetch: FetchFn;
  /** Called when tokens were stored (the PC reconnects and reports). */
  onSignedIn: (integrationId: string) => void;
  /** Called when a pending sign-in ends without tokens (declined, expired, failed, refused). */
  onEnded: (integrationId: string, why: 'declined' | 'expired' | 'failed' | 'cancelled' | 'refused') => void;
  /**
   * Milestone 7: checks the signed-in account before the tokens are stored (same account on reconnect, not
   * already connected). Throwing refuses the sign-in: the tokens are dropped, never stored or revoked.
   */
  accept?: (integrationId: string, tokens: OAuthTokens) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number, p: Pending) => Promise<void>;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/** Device sign-ins in progress on this PC: at most one per integration; never persisted (restart stops them). */
export class DeviceSignIns {
  private pending = new Map<string, Pending>();

  constructor(private readonly deps: DeviceDeps) {}

  isPending(integrationId: string): boolean {
    return this.pending.has(integrationId);
  }

  /** Stops a pending sign-in (cancel, remove, a new start). */
  cancel(integrationId: string): void {
    const p = this.pending.get(integrationId);
    if (!p) return;
    p.cancelled = true;
    if (p.timer) clearTimeout(p.timer);
    p.wake?.();
    this.pending.delete(integrationId);
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  async start(integrationId: string, settings: OAuthSettings): Promise<DeviceStart> {
    const shared = sharedSignInFor(settings.connector);
    if (settings.method !== 'device' || !shared?.clientId || !settings.deviceEndpoint) {
      throw new OAuthFlowError('not_supported', 'This integration has no device sign-in');
    }
    const now = this.deps.now ?? Date.now;
    const { status, json } = await postForm(this.deps.fetch, settings.deviceEndpoint, {
      client_id: shared.clientId,
      ...(settings.scopes.length ? { scope: settings.scopes.join(' ') } : {}),
    });
    const deviceCode = json['device_code'];
    const userCode = json['user_code'];
    const verificationUri = json['verification_uri'];
    if (
      status !== 200 ||
      typeof deviceCode !== 'string' ||
      typeof userCode !== 'string' ||
      typeof verificationUri !== 'string'
    ) {
      throw new OAuthFlowError(
        'oauth_failed',
        String(json['error_description'] ?? json['error'] ?? `HTTP ${status}`),
      );
    }
    // Anti-phishing: the code is only ever entered on the provider's verified host.
    if (!deviceVerificationAllowed(settings.connector!, verificationUri)) {
      throw new OAuthFlowError('unexpected_host', 'The sign-in page is on an unexpected address');
    }
    const expiresIn = Math.min(Number(json['expires_in']) || 900, 1800);
    const interval = Math.min(Math.max(Number(json['interval']) || 5, 1), 60);
    const expiresAt = now() + expiresIn * 1000;
    this.cancel(integrationId); // only one per integration
    const p: Pending = { cancelled: false, timer: null, wake: null };
    this.pending.set(integrationId, p);
    void this.poll(integrationId, settings, shared.clientId, deviceCode, interval, expiresAt, p);
    return { userCode, verificationUri, expiresAt: new Date(expiresAt).toISOString(), interval };
  }

  private sleep(ms: number, p: Pending): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms, p);
    return new Promise((resolve) => {
      p.wake = resolve;
      p.timer = setTimeout(resolve, ms);
    });
  }

  private async poll(
    id: string,
    settings: OAuthSettings,
    clientId: string,
    deviceCode: string,
    startInterval: number,
    expiresAt: number,
    p: Pending,
  ): Promise<void> {
    const now = this.deps.now ?? Date.now;
    let interval = startInterval;
    const end = (why: 'declined' | 'expired' | 'failed') => {
      if (this.pending.get(id) === p) this.pending.delete(id);
      this.deps.onEnded(id, why);
    };
    try {
      for (;;) {
        // Never poll past the code's expiry.
        if (now() + interval * 1000 > expiresAt) return end('expired');
        await this.sleep(interval * 1000, p);
        if (p.cancelled) return;
        const { json } = await postForm(this.deps.fetch, settings.tokenEndpoint, {
          client_id: clientId,
          device_code: deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
        if (p.cancelled) return;
        const error = json['error'];
        if (error === 'authorization_pending') continue;
        if (error === 'slow_down') {
          interval = Math.min(Math.max(Number(json['interval']) || interval + 5, interval + 5), 60);
          continue;
        }
        if (error === 'access_denied') return end('declined');
        if (error === 'expired_token') return end('expired');
        if (error) return end('failed');
        const tokens = tokensFrom(json, clientId, now());
        const account = await this.accountOf(settings, tokens.accessToken);
        if (p.cancelled) return;
        const signedIn = { ...tokens, ...(account ? { account } : {}) };
        if (this.deps.accept) {
          try {
            await this.deps.accept(id, signedIn);
          } catch (err) {
            this.deps.log?.('info', `device sign-in for ${id} refused: ${(err as Error).message}`);
            if (this.pending.get(id) === p) this.pending.delete(id);
            this.deps.onEnded(id, 'refused');
            return;
          }
        }
        if (p.cancelled) return;
        await this.deps.vault.setOAuthTokens(id, signedIn);
        if (this.pending.get(id) === p) this.pending.delete(id);
        this.deps.onSignedIn(id);
        return;
      }
    } catch (err) {
      this.deps.log?.(
        'warn',
        `device sign-in for ${id} failed: ${err instanceof Error ? err.message : 'error'}`,
      );
      if (!p.cancelled) end('failed');
    }
  }

  private async accountOf(settings: OAuthSettings, token: string): Promise<string | undefined> {
    const a = sharedSignInFor(settings.connector)?.account;
    if (!a) return undefined;
    try {
      const res = await this.deps.fetch(a.url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          'user-agent': 'pocket-agent',
        },
        redirect: 'manual',
      });
      if (!res.ok) return undefined;
      const v = ((await res.json()) as Record<string, unknown>)[a.field];
      return typeof v === 'string' ? v.slice(0, 200) : undefined;
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------- authorization code + PKCE

export interface CodePending {
  verifier: string;
  state: string;
  pendingRequestId: string;
  redirectUri: string;
  clientId: string;
  createdAt: number;
}

const CODE_TTL_MS = 10 * 60_000;

/** Code-flow sign-ins started from the phone: the verifier stays here; single use; 10 minutes. */
export class CodeSignIns {
  private pending = new Map<string, CodePending>();

  constructor(
    private readonly vault: Vault,
    private readonly fetchFn: FetchFn,
    private readonly now: () => number = Date.now,
  ) {}

  cancel(integrationId: string): void {
    this.pending.delete(integrationId);
  }

  /**
   * A client for this authorization server: one registered earlier by this PC, a new registration, or, when the
   * server refuses to register Pocket Agent's callback (Vercel allowlists DCR redirects) or has no registration,
   * Pocket Agent's Client ID Metadata Document if the server takes those (no review; each user still approves).
   */
  async clientFor(settings: OAuthSettings, redirectUri: string): Promise<string> {
    const known = await this.vault.getRegistration(settings.issuer);
    // A registration from before secrets were kept is registered again where the token endpoint needs one (a
    // metadata document client, an https URL, never has a secret).
    if (
      known &&
      known.redirectUri === redirectUri &&
      (known.clientSecret || known.clientId.startsWith('https://') || !(await this.needsSecret(settings)))
    )
      return known.clientId;
    if (!settings.registrationEndpoint) {
      const cimd = await this.cimdClient(settings, redirectUri);
      if (cimd) return cimd;
      throw new OAuthFlowError('not_supported', "Pocket Agent can't register with this service yet");
    }
    const registered = await this.register(settings, redirectUri);
    if (registered) return registered;
    const cimd = await this.cimdClient(settings, redirectUri);
    if (cimd) return cimd;
    throw new OAuthFlowError('oauth_failed', 'The service refused to register Pocket Agent');
  }

  /** Pocket Agent's CIMD `client_id` (on the API that owns the callback), when the server takes CIMD clients. */
  private async cimdClient(settings: OAuthSettings, redirectUri: string): Promise<string | null> {
    const clientId = clientMetadataUrl(redirectUri);
    if (!clientId) return null;
    const meta = await discoverAuthorizationServer(this.fetchFn, settings.issuer).catch(() => null);
    if (meta?.['client_id_metadata_document_supported'] !== true) return null;
    await this.vault.setRegistration(settings.issuer, {
      clientId,
      redirectUri,
      registeredAt: new Date(this.now()).toISOString(),
    });
    return clientId;
  }

  /**
   * The auth method to register with: "none" (a public client), unless the server's metadata lists methods without
   * it; then the secret method it takes (client_secret_post first). Null: the server's metadata says nothing.
   */
  private async authMethodFor(settings: OAuthSettings): Promise<string | null> {
    if (!settings.registrationEndpoint) return null;
    const meta = await discoverAuthorizationServer(this.fetchFn, settings.issuer).catch(() => null);
    const methods = meta?.['token_endpoint_auth_methods_supported'];
    if (!Array.isArray(methods) || methods.length === 0 || methods.includes('none')) return 'none';
    return methods.includes('client_secret_post')
      ? 'client_secret_post'
      : methods.includes('client_secret_basic')
        ? 'client_secret_basic'
        : 'none';
  }

  private async needsSecret(settings: OAuthSettings): Promise<boolean> {
    const m = await this.authMethodFor(settings);
    return m !== null && m !== 'none';
  }

  /** Dynamic Client Registration; null when the server refuses it. */
  private async register(settings: OAuthSettings, redirectUri: string): Promise<string | null> {
    const asked = (await this.authMethodFor(settings)) ?? 'none';
    const res = await this.fetchFn(settings.registrationEndpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Pocket Agent',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: asked,
      }),
      redirect: 'manual',
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof j['client_id'] !== 'string' || !j['client_id']) return null;
    // Even asked for a public client, some servers issue a secret and require it (Supabase, 2026-12-15).
    const secret = typeof j['client_secret'] === 'string' && j['client_secret'] ? j['client_secret'] : null;
    await this.vault.setRegistration(settings.issuer, {
      clientId: j['client_id'],
      redirectUri,
      registeredAt: new Date(this.now()).toISOString(),
      ...(secret
        ? {
            clientSecret: secret,
            tokenAuth:
              (j['token_endpoint_auth_method'] ?? asked) === 'client_secret_basic'
                ? ('client_secret_basic' as const)
                : ('client_secret_post' as const),
          }
        : {}),
    });
    return j['client_id'];
  }

  /**
   * The scopes to ask for: the integration's, plus `offline_access` when the authorization server lists it and
   * can refresh. Without it some servers (Vercel, Firecrawl) issue no refresh token, so the PC was signed out
   * as soon as the access token expired. Only added to a non-empty request (an empty one gets the server's
   * default set, which `offline_access` alone could narrow).
   */
  async scopesFor(settings: OAuthSettings): Promise<string[]> {
    const scopes = settings.scopes;
    if (!scopes.length || scopes.includes('offline_access')) return scopes;
    const meta = await discoverAuthorizationServer(this.fetchFn, settings.issuer).catch(() => null);
    const listed = meta?.['scopes_supported'];
    const grants = meta?.['grant_types_supported'];
    const refreshes = !Array.isArray(grants) || grants.includes('refresh_token');
    return Array.isArray(listed) && listed.includes('offline_access') && refreshes
      ? [...scopes, 'offline_access']
      : scopes;
  }

  async start(
    integrationId: string,
    settings: OAuthSettings,
    given: { state: string; pendingRequestId: string; redirectUri: string },
  ): Promise<string> {
    if (settings.method !== 'code' || !settings.authorizationEndpoint) {
      throw new OAuthFlowError('not_supported', 'This integration has no browser sign-in');
    }
    const clientId = await this.clientFor(settings, given.redirectUri);
    const verifier = b64url(randomBytes(32));
    const url = new URL(settings.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', given.redirectUri);
    url.searchParams.set('state', given.state);
    url.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    url.searchParams.set('code_challenge_method', 'S256');
    if (settings.resource) url.searchParams.set('resource', settings.resource);
    const scopes = await this.scopesFor(settings);
    if (scopes.length) url.searchParams.set('scope', scopes.join(' '));
    this.pending.set(integrationId, { verifier, clientId, createdAt: this.now(), ...given });
    return url.toString();
  }

  /** Exchanges the code for tokens (single use; must match this PC's own pending sign-in). */
  async finish(
    integrationId: string,
    settings: OAuthSettings,
    given: { state: string; pendingRequestId: string; code: string; iss?: string },
  ): Promise<OAuthTokens> {
    return (await this.finishWithIdToken(integrationId, settings, given)).tokens;
  }

  /** As `finish`, plus the OpenID ID token if the server sent one (Milestone 7 identity check). */
  async finishWithIdToken(
    integrationId: string,
    settings: OAuthSettings,
    given: { state: string; pendingRequestId: string; code: string; iss?: string },
  ): Promise<{ tokens: OAuthTokens; idToken?: string }> {
    const p = this.pending.get(integrationId);
    if (
      !p ||
      p.state !== given.state ||
      p.pendingRequestId !== given.pendingRequestId ||
      this.now() - p.createdAt > CODE_TTL_MS
    ) {
      throw new OAuthFlowError('oauth_failed', 'This sign-in was not started here, already used, or expired');
    }
    this.pending.delete(integrationId);
    // RFC 9207: when the authorization server says who it is, it must be the one we used.
    if (given.iss !== undefined && given.iss.replace(/\/+$/, '') !== settings.issuer) {
      throw new OAuthFlowError('oauth_failed', 'The sign-in came back from a different service');
    }
    const auth = clientAuth(await this.vault.getRegistration(settings.issuer), p.clientId);
    const { json } = await postForm(
      this.fetchFn,
      settings.tokenEndpoint,
      {
        grant_type: 'authorization_code',
        code: given.code,
        redirect_uri: p.redirectUri,
        client_id: p.clientId,
        code_verifier: p.verifier,
        ...(settings.resource ? { resource: settings.resource } : {}),
        ...auth.body,
      },
      auth.headers,
    );
    return {
      tokens: tokensFrom(json, p.clientId, this.now()),
      ...(typeof json['id_token'] === 'string' ? { idToken: json['id_token'] } : {}),
    };
  }
}

// ---------------------------------------------------------------- using and refreshing tokens

/**
 * Access tokens of one integration: refreshed before they expire, at most one refresh at a time (concurrent
 * callers share it), the rotated refresh token saved atomically with the new access token. A refused refresh
 * means the user must sign in again (NeedsAuthError); it is not retried in a loop.
 */
/**
 * Refreshes in flight, by integration: shared by every token source of this process (the gateway's, an account
 * check's), so a rotating refresh token is never spent twice at once (the second use would sign the PC out).
 */
const inflight = new Map<string, Promise<string>>();

/** Token endpoint errors that mean the sign-in itself is gone (RFC 6749 §5.2); anything else may pass. */
const SIGNED_OUT_ERRORS = new Set([
  'invalid_grant',
  'bad_refresh_token',
  'invalid_token',
  'unauthorized_client',
]);

export class OAuthTokenSource {
  lostSignIn = false;

  constructor(
    private readonly vault: Vault,
    private readonly id: string,
    private readonly settings: OAuthSettings,
    private readonly fetchFn: FetchFn,
    private readonly now: () => number = Date.now,
  ) {}

  async accessToken(): Promise<string> {
    const t = await this.vault.getOAuthTokens(this.id);
    if (!t) throw new NeedsAuthError('not signed in');
    if (!t.expiresAt || t.expiresAt - REFRESH_MARGIN_MS > this.now()) return t.accessToken;
    return this.refresh();
  }

  /** The server refused the access token: refresh once (if possible). */
  async invalidate(): Promise<void> {
    const t = await this.vault.getOAuthTokens(this.id);
    if (t?.refreshToken) await this.refresh().catch(() => undefined);
  }

  refresh(): Promise<string> {
    let p = inflight.get(this.id);
    if (!p) {
      p = this.doRefresh().finally(() => inflight.delete(this.id));
      inflight.set(this.id, p);
    }
    return p.then(
      (token) => {
        this.lostSignIn = false;
        return token;
      },
      (err: unknown) => {
        if (err instanceof NeedsAuthError) this.lostSignIn = true;
        throw err;
      },
    );
  }

  private async doRefresh(retried = false): Promise<string> {
    const t = await this.vault.getOAuthTokens(this.id);
    if (!t?.refreshToken || (t.refreshExpiresAt && t.refreshExpiresAt <= this.now())) {
      throw new NeedsAuthError('the sign-in expired');
    }
    const auth = clientAuth(await this.vault.getRegistration(this.settings.issuer), t.clientId);
    const { status, json } = await postForm(
      this.fetchFn,
      this.settings.tokenEndpoint,
      {
        grant_type: 'refresh_token',
        refresh_token: t.refreshToken,
        client_id: t.clientId,
        ...(this.settings.resource ? { resource: this.settings.resource } : {}),
        ...auth.body,
      },
      auth.headers,
    );
    const error = typeof json['error'] === 'string' ? json['error'] : null;
    const refused = status === 401 || (error ? SIGNED_OUT_ERRORS.has(error) : status === 400);
    if (refused) {
      // Another process (or an older copy of this one) may have refreshed meanwhile, rotating the refresh token
      // we sent: use what it saved instead of signing out.
      const now = await this.vault.getOAuthTokens(this.id);
      if (now?.refreshToken && now.refreshToken !== t.refreshToken) {
        if (!now.expiresAt || now.expiresAt - REFRESH_MARGIN_MS > this.now()) return now.accessToken;
        if (!retried) return this.doRefresh(true);
      }
      throw new NeedsAuthError('the service signed this PC out');
    }
    if (status !== 200) {
      // A busy or failing server (429, 5xx, a 400 such as temporarily_unavailable): the sign-in is still good.
      throw new Error(`the service could not refresh the sign-in (${error ?? `HTTP ${status}`})`);
    }
    const next = tokensFrom(json, t.clientId, this.now(), t);
    await this.vault.setOAuthTokens(this.id, next);
    return next.accessToken;
  }
}

/** Best-effort revocation (RFC 7009) when the server offers it to public clients; the caller deletes locally anyway. */
export async function revokeTokens(
  fetchFn: FetchFn,
  settings: OAuthSettings,
  t: OAuthTokens,
): Promise<boolean> {
  if (!settings.revocationEndpoint) return false;
  let ok = true;
  for (const [token, hint] of [
    [t.refreshToken, 'refresh_token'],
    [t.accessToken, 'access_token'],
  ] as const) {
    if (!token) continue;
    try {
      const { status } = await postForm(fetchFn, settings.revocationEndpoint, {
        token,
        token_type_hint: hint,
        client_id: t.clientId,
      });
      ok &&= status === 200;
    } catch {
      ok = false;
    }
  }
  return ok;
}
