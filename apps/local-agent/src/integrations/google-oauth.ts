import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { GoogleClient, GoogleTokens, Vault } from './vault.js';
import type { GoogleBroker } from './google-broker.js';

/**
 * Google OAuth for integrations. PKCE state and persisted tokens stay on the PC. Custom clients
 * exchange directly with Google; managed clients exchange and refresh through the paired backend.
 */

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_REDIRECT_URI = 'http://localhost:8765/oauth/callback';
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 120_000;

export type FetchFn = typeof fetch;

/** The account must sign in again (refresh token revoked, expired, or never obtained). */
export class NeedsAuthError extends Error {
  readonly code = 'needs_auth';
}

const b64url = (b: Buffer) => b.toString('base64url');

export interface PendingSignIn {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
}

/** The consent URL; keep `verifier` and `state` until the redirect comes back. */
export function buildAuthUrl(
  client: Pick<GoogleClient, 'clientId' | 'redirectUri'>,
  scopes: string[],
  redirectUri = client.redirectUri ?? DEFAULT_REDIRECT_URI,
  /** The server's state for a sign-in started from the phone (plan §9.3); otherwise random. */
  givenState?: string,
): PendingSignIn {
  const verifier = b64url(randomBytes(32));
  const state = givenState ?? b64url(randomBytes(16));
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    // A refresh token, and a fresh consent so Google issues one even if it did before.
    access_type: 'offline',
    // The account chooser first (Milestone 7: add another account), then a fresh consent for a refresh token.
    prompt: 'select_account consent',
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  }).toString();
  return { url: url.toString(), state, verifier, redirectUri };
}

/** The authorization code from the redirect URL; checks `state` and Google's error. */
export function parseRedirect(redirect: string, expectedState: string): string {
  let url: URL;
  try {
    url = new URL(redirect.trim());
  } catch {
    throw new Error('That is not the address of the page Google opened');
  }
  const error = url.searchParams.get('error');
  if (error) {
    throw new Error(
      error === 'access_denied'
        ? 'Sign-in was cancelled in Google'
        : error === 'admin_policy_enforced'
          ? "This Google account's administrator blocks this app (admin_policy_enforced)"
          : `Google returned an error: ${error}`,
    );
  }
  const state = url.searchParams.get('state') ?? '';
  const a = Buffer.from(state);
  const b = Buffer.from(expectedState);
  if (a.length !== b.length || !a.equals(b))
    throw new Error('This sign-in link does not belong to this request (state mismatch)');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('The address has no authorization code');
  return code;
}

async function tokenRequest(
  fetchFn: FetchFn,
  body: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const error = typeof json['error'] === 'string' ? json['error'] : `http_${res.status}`;
    // Never include the response body beyond Google's error code: it may echo request data.
    if (error === 'invalid_grant')
      throw new NeedsAuthError('Google sign-in has expired or was revoked; sign in again');
    throw new Error(`Google token request failed: ${error}`);
  }
  return json;
}

export interface GoogleIdentity {
  subject: string;
  email: string | null;
  name?: string;
  picture?: string;
}

/** Exchanges the code and returns the tokens plus the verified account (null if Google sent no usable ID token). */
export async function exchangeCodeWithIdentity(
  client: GoogleClient,
  pending: Pick<PendingSignIn, 'verifier' | 'redirectUri'>,
  code: string,
  fetchFn: FetchFn = fetch,
  now = Date.now(),
): Promise<{ tokens: GoogleTokens; identity: GoogleIdentity | null }> {
  let idToken: string | undefined;
  const tokens = await exchangeCode(client, pending, code, fetchFn, now, (t) => {
    idToken = t;
  });
  return { tokens, identity: idToken ? googleIdentityOf(idToken, client.clientId, now) : null };
}

export async function exchangeCode(
  client: GoogleClient,
  pending: Pick<PendingSignIn, 'verifier' | 'redirectUri'>,
  code: string,
  fetchFn: FetchFn = fetch,
  now = Date.now(),
  onIdToken?: (idToken: string) => void,
): Promise<GoogleTokens> {
  const j = await tokenRequest(fetchFn, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    code_verifier: pending.verifier,
  });
  if (typeof j['refresh_token'] !== 'string') {
    throw new Error('Google did not return a refresh token (was offline access granted?)');
  }
  if (typeof j['id_token'] === 'string') onIdToken?.(j['id_token']);
  return {
    refreshToken: j['refresh_token'],
    ...(typeof j['access_token'] === 'string' ? { accessToken: j['access_token'] } : {}),
    ...(typeof j['expires_in'] === 'number' ? { expiresAt: now + j['expires_in'] * 1000 } : {}),
    ...(typeof j['scope'] === 'string' ? { scope: j['scope'] } : {}),
    obtainedAt: new Date(now).toISOString(),
    ...(typeof j['id_token'] === 'string' ? emailOf(j['id_token'], client.clientId, now) : {}),
  };
}

/**
 * The account email from an ID token received directly from Google's token endpoint over TLS
 * (OpenID Connect allows skipping the signature check in that case). Issuer, audience, expiry
 * and email_verified are still checked; anything off means no email is shown.
 */
/**
 * The Google account an ID token is for (Milestone 7, §4.3): its stable `sub` plus the verified email for display.
 * Same checks as for the email (issuer, audience = this PC's client, not expired); `sub` is required, the email
 * only shown when verified. The token comes straight from Google's token endpoint over TLS.
 */
export function googleIdentityOf(idToken: string, clientId: string, now = Date.now()): GoogleIdentity | null {
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const issOk =
      payload['iss'] === 'https://accounts.google.com' || payload['iss'] === 'accounts.google.com';
    const audOk = payload['aud'] === clientId;
    const fresh = typeof payload['exp'] === 'number' && payload['exp'] * 1000 > now - 300_000;
    const sub = payload['sub'];
    if (!issOk || !audOk || !fresh || typeof sub !== 'string' || !sub || sub.length > 255) return null;
    const email = payload['email'];
    return {
      subject: sub,
      email:
        payload['email_verified'] === true && typeof email === 'string' && email.length <= 200 ? email : null,
      ...(typeof payload['name'] === 'string' ? { name: payload['name'] } : {}),
      ...(typeof payload['picture'] === 'string' ? { picture: payload['picture'] } : {}),
    };
  } catch {
    return null;
  }
}

/** The verified email only (display); `sub` not required. */
export function emailOf(idToken: string, clientId: string, now = Date.now()): { email?: string } {
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const issOk =
      payload['iss'] === 'https://accounts.google.com' || payload['iss'] === 'accounts.google.com';
    const audOk = payload['aud'] === clientId;
    const fresh = typeof payload['exp'] === 'number' && payload['exp'] * 1000 > now - 300_000;
    const email = payload['email'];
    if (
      issOk &&
      audOk &&
      fresh &&
      payload['email_verified'] === true &&
      typeof email === 'string' &&
      email.length <= 200
    ) {
      return { email };
    }
  } catch {
    // no email
  }
  return {};
}

/** Scopes asked for at sign-in: the integration's, plus the account's display identity. */
export function signInScopes(scopes: string[]): string[] {
  return [...new Set([...scopes, 'openid', 'email', 'profile'])];
}

interface Pending {
  managed?: { clientId: string; nonce: string };
  state: string;
  verifier: string;
  pendingRequestId: string;
  redirectUri: string;
  expiresAt: number;
}

/**
 * Sign-ins started from the phone (plan §9.3). The verifier stays here, in memory, for 10
 * minutes; a code is accepted only for the matching state and pending request of that
 * integration, once, before it expires. One pending sign-in per integration: a new start replaces it.
 */
export class PhoneSignIns {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly now: () => number = Date.now) {}

  start(
    integrationId: string,
    client: Pick<GoogleClient, 'clientId' | 'redirectUri'>,
    scopes: string[],
    opts: {
      state: string;
      pendingRequestId: string;
      redirectUri: string;
      managed?: { clientId: string; nonce: string };
    },
  ): string {
    const p = buildAuthUrl(client, signInScopes(scopes), opts.redirectUri, opts.state);
    this.pending.set(integrationId, {
      ...(opts.managed ? { managed: opts.managed } : {}),
      state: opts.state,
      verifier: p.verifier,
      pendingRequestId: opts.pendingRequestId,
      redirectUri: opts.redirectUri,
      expiresAt: this.now() + 10 * 60_000,
    });
    const url = new URL(p.url);
    if (opts.managed) url.searchParams.set('nonce', opts.managed.nonce);
    return url.toString();
  }

  /** Takes the pending sign-in if the code belongs to it (single use); null otherwise. */
  take(
    integrationId: string,
    state: string,
    pendingRequestId: string,
  ): (Pick<PendingSignIn, 'verifier' | 'redirectUri'> & Pick<Pending, 'managed'>) | null {
    const p = this.pending.get(integrationId);
    if (!p) return null;
    const a = Buffer.from(state);
    const b = Buffer.from(p.state);
    const stateOk = a.length === b.length && a.equals(b);
    if (!stateOk || p.pendingRequestId !== pendingRequestId) return null;
    this.pending.delete(integrationId);
    if (p.expiresAt <= this.now()) return null;
    return { verifier: p.verifier, redirectUri: p.redirectUri, ...(p.managed ? { managed: p.managed } : {}) };
  }

  cancel(integrationId: string): void {
    this.pending.delete(integrationId);
  }
}

/**
 * Hands out a valid token for one integration, refreshing through its managed broker or custom
 * Google client when it is about to expire. Concurrent callers share one refresh.
 */
export class GoogleTokenSource {
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly vault: Vault,
    private readonly integrationId: string,
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => number = Date.now,
    private readonly broker?: GoogleBroker,
  ) {}

  /** Refreshes now and returns the account Google vouches for (re-verification, Milestone 7 §9.5). */
  async verifyAccount(): Promise<GoogleIdentity | null> {
    const tokens = await this.vault.getGoogleTokens(this.integrationId);
    if (!tokens) return null;
    if (tokens.managed) {
      return (await this.refreshManaged(tokens)).identity;
    }
    let idToken: string | undefined;
    await this.refresh(tokens, (t) => {
      idToken = t;
    });
    const client = await this.vault.getGoogleClient();
    return idToken && client ? googleIdentityOf(idToken, client.clientId, this.now()) : null;
  }

  async accessToken(expectedEmail?: string): Promise<string> {
    const tokens = await this.vault.getGoogleTokens(this.integrationId);
    if (!tokens) throw new NeedsAuthError('Not signed in to Google yet');
    if (expectedEmail && tokens.email?.toLowerCase() !== expectedEmail.toLowerCase())
      throw new NeedsAuthError('This Gmail connection no longer matches the selected sender.');
    if (tokens.accessToken && tokens.expiresAt && tokens.expiresAt - REFRESH_MARGIN_MS > this.now()) {
      return tokens.accessToken;
    }
    this.inflight ??= this.refresh(tokens).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Forces the next call to refresh (after the server rejected the token). */
  async invalidate(): Promise<void> {
    const tokens = await this.vault.getGoogleTokens(this.integrationId);
    if (tokens?.accessToken) {
      const { accessToken: _drop, expiresAt: _exp, ...rest } = tokens;
      await this.vault.replaceGoogleTokens(this.integrationId, tokens, rest);
    }
  }

  private async refresh(tokens: GoogleTokens, onIdToken?: (idToken: string) => void): Promise<string> {
    if (tokens.managed) return (await this.refreshManaged(tokens)).accessToken;
    const client = await this.vault.getGoogleClient();
    if (!client) throw new NeedsAuthError('No Google client on this PC (pocket-agent mcp google client)');
    const j = await tokenRequest(this.fetchFn, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    });
    if (typeof j['access_token'] !== 'string') throw new Error('Google returned no access token');
    if (typeof j['id_token'] === 'string') onIdToken?.(j['id_token']);
    const next: GoogleTokens = {
      ...tokens,
      accessToken: j['access_token'],
      expiresAt: this.now() + (typeof j['expires_in'] === 'number' ? j['expires_in'] : 3600) * 1000,
      // Google may rotate the refresh token.
      ...(typeof j['refresh_token'] === 'string' ? { refreshToken: j['refresh_token'] } : {}),
    };
    if (!(await this.vault.replaceGoogleTokens(this.integrationId, tokens, next)))
      throw new Error('Google credentials changed while refreshing. Retry with the current account.');
    return next.accessToken!;
  }

  private async refreshManaged(tokens: GoogleTokens) {
    if (!this.broker || !tokens.managed)
      throw new NeedsAuthError('Use the running PC agent to refresh this Google account');
    const result = await this.broker({
      grant: 'refresh',
      integrationId: this.integrationId,
      ...tokens.managed,
      refreshToken: tokens.refreshToken,
    });
    if (result.clientId !== tokens.managed.clientId || result.identity.subject !== tokens.managed.subject)
      throw new NeedsAuthError('Google account changed. Reconnect the original account.');
    const saved = await this.vault.replaceGoogleTokens(this.integrationId, tokens, {
      ...tokens,
      accessToken: result.accessToken,
      expiresAt: result.expiresAt,
      scope: result.scope,
      ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
    });
    if (!saved)
      throw new Error('Google credentials changed while refreshing. Retry with the current account.');
    return result;
  }
}

/**
 * Waits for Google's redirect on this PC (sign-in in a browser on this PC). Listens on the
 * loopback address only, answers only the redirect path, and closes after the first valid code
 * or the timeout.
 */
export function waitForLoopbackCode(
  pending: Pick<PendingSignIn, 'redirectUri' | 'state'>,
  timeoutMs = 10 * 60_000,
): { code: Promise<string>; close: () => void } {
  const target = new URL(pending.redirectUri);
  if (target.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(target.hostname)) {
    throw new Error('The redirect URI is not a loopback address; paste the address instead');
  }
  let server: Server | null = null;
  let timer: NodeJS.Timeout | null = null;
  const close = () => {
    if (timer) clearTimeout(timer);
    server?.close();
    server = null;
  };
  const code = new Promise<string>((resolve, reject) => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${target.host}`);
      if (url.pathname !== target.pathname) {
        res.writeHead(404).end();
        return;
      }
      try {
        const c = parseRedirect(url.toString(), pending.state);
        res
          .writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          .end('Pocket Agent: signed in. You can close this tab.');
        close();
        resolve(c);
      } catch (err) {
        res
          .writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          .end(`Pocket Agent: ${(err as Error).message}`);
        if (url.searchParams.get('error')) {
          close();
          reject(err as Error);
        }
      }
    });
    server.once('error', (err) => {
      close();
      reject(new Error(`Could not listen on ${target.host}: ${err.message}`));
    });
    server.listen(Number(target.port || 80), '127.0.0.1');
    timer = setTimeout(() => {
      close();
      reject(new Error('Timed out waiting for Google sign-in'));
    }, timeoutMs);
  });
  return { code, close };
}
