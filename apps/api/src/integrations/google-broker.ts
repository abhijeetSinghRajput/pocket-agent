import { createHash } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import {
  MANAGED_GOOGLE_SCOPES,
  ManagedGoogleResult,
  type ManagedGoogleRequest,
} from '@pocket-agent/protocol';
import type { AppContext } from '../context.js';
import { redisKey } from '../context.js';

type Context = Pick<AppContext, 'env' | 'redis'>;
export class GoogleBrokerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function managedGoogleClient(ctx: Pick<AppContext, 'env'>) {
  const {
    GOOGLE_MCP_CLIENT_ID: clientId,
    GOOGLE_MCP_CLIENT_SECRET: clientSecret,
    PUBLIC_API_URL: base,
  } = ctx.env;
  if (!clientId || !clientSecret || !base)
    throw new GoogleBrokerError(503, 'not_configured', 'Google connection is not configured on this server.');
  const redirectUri = new URL('/integrations/google/callback', base).toString();
  if (!redirectUri.startsWith('https://'))
    throw new GoogleBrokerError(503, 'not_configured', 'Google connection requires an HTTPS callback.');
  return { clientId, clientSecret, redirectUri };
}
/** Whether this server can offer managed Google sign-in (client, secret and an HTTPS callback). */
export function managedGoogleConfigured(ctx: Pick<AppContext, 'env'>): boolean {
  try {
    managedGoogleClient(ctx);
    return true;
  } catch {
    return false;
  }
}
export const exchangeKey = (ctx: Context, id: string) => redisKey(ctx, 'google-exchange', id);
export const codeHash = (code: string) => createHash('sha256').update(code).digest('hex');
export interface GoogleExchangeTicket {
  deviceId: string;
  userId: string;
  integrationId: string;
  clientId: string;
  nonce: string;
  codeHash: string;
}

const verifier = new OAuth2Client();
export const verifyGoogleIdToken = async (idToken: string, audience: string) =>
  (await verifier.verifyIdToken({ idToken, audience })).getPayload();

/** Google secrets exist only in this server process. No upstream response/error bodies are logged. */
export async function googleBroker(
  ctx: Context,
  device: { id: string; userId: string },
  request: ManagedGoogleRequest,
  deps = { fetch, verify: verifyGoogleIdToken },
): Promise<ManagedGoogleResult> {
  const client = managedGoogleClient(ctx);
  let nonce: string | undefined;
  const body: Record<string, string> = { client_id: client.clientId, client_secret: client.clientSecret };
  if (request.grant === 'code') {
    const key = exchangeKey(ctx, request.pendingRequestId);
    const raw = await ctx.redis.get(key);
    const ticket = raw ? (JSON.parse(raw) as GoogleExchangeTicket) : null;
    if (
      !ticket ||
      ticket.deviceId !== device.id ||
      ticket.userId !== device.userId ||
      ticket.integrationId !== request.integrationId ||
      ticket.clientId !== client.clientId ||
      ticket.codeHash !== codeHash(request.code)
    )
      throw new GoogleBrokerError(
        400,
        'invalid_transaction',
        'This sign-in expired or belongs to another connection.',
      );
    if ((await ctx.redis.getdel(key)) !== raw)
      throw new GoogleBrokerError(400, 'invalid_transaction', 'This sign-in was already used.');
    nonce = ticket.nonce;
    Object.assign(body, {
      grant_type: 'authorization_code',
      code: request.code,
      code_verifier: request.verifier,
      redirect_uri: client.redirectUri,
    });
  } else {
    if (request.clientId !== client.clientId)
      throw new GoogleBrokerError(409, 'needs_auth', 'Google configuration changed. Reconnect this account.');
    Object.assign(body, { grant_type: 'refresh_token', refresh_token: request.refreshToken });
  }
  let response: Response;
  try {
    response = await deps.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
  } catch {
    throw new GoogleBrokerError(502, 'temporarily_unavailable', 'Google could not be reached. Try again.');
  }
  const json: unknown = await response.json().catch(() => null);
  const data: Record<string, unknown> =
    json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  if (!response.ok) {
    if (data['error'] === 'invalid_grant')
      throw new GoogleBrokerError(
        401,
        'needs_auth',
        'Google authorization expired or was revoked. Reconnect this account.',
      );
    throw new GoogleBrokerError(502, 'oauth_failed', 'Google could not complete authorization. Try again.');
  }
  try {
    if (
      typeof data['access_token'] !== 'string' ||
      typeof data['expires_in'] !== 'number' ||
      data['expires_in'] <= 0
    )
      throw new Error();
    let identity:
      | {
          sub?: string;
          nonce?: string;
          email_verified?: boolean;
          email?: string;
          name?: string;
          picture?: string;
        }
      | undefined;
    if (typeof data['id_token'] === 'string') {
      identity = await deps.verify(data['id_token'], client.clientId);
    } else if (request.grant === 'refresh') {
      // OIDC permits refresh responses without an ID token. Verify the refreshed access token's owner.
      const info = await deps.fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { authorization: `Bearer ${data['access_token']}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!info.ok) throw new Error();
      identity = (await info.json()) as typeof identity;
    }
    if (
      !identity?.sub ||
      (nonce && identity.nonce !== nonce) ||
      (request.grant === 'refresh' && identity.sub !== request.subject)
    )
      throw new Error();
    // OAuth permits omission when the granted scope is unchanged from the request/original grant.
    const scope = typeof data['scope'] === 'string' ? data['scope'] : MANAGED_GOOGLE_SCOPES.join(' ');
    if (!scope.split(' ').includes(MANAGED_GOOGLE_SCOPES[3]!))
      throw new GoogleBrokerError(
        400,
        'missing_scope',
        'Gmail access was not granted. Connect again and allow Gmail access.',
      );
    if (request.grant === 'code' && typeof data['refresh_token'] !== 'string') throw new Error();
    return ManagedGoogleResult.parse({
      clientId: client.clientId,
      accessToken: data['access_token'],
      refreshToken: data['refresh_token'],
      expiresAt: Date.now() + Number(data['expires_in']) * 1000,
      scope,
      identity: {
        subject: identity.sub,
        email: identity.email_verified === true ? (identity.email ?? null) : null,
        name: identity.name,
        picture: identity.picture,
      },
    });
  } catch (error) {
    if (error instanceof GoogleBrokerError) throw error;
    throw new GoogleBrokerError(400, 'oauth_failed', 'Google account verification failed. Connect again.');
  }
}
