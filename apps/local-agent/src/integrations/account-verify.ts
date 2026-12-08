import { capabilitiesFor } from '@pocket-agent/core';
import { z } from 'zod';
import type { VerifiedAccount } from './accounts.js';
import { credentialMaterial, identityKindFor, providerFor } from './accounts.js';
import type { IntegrationConfig } from './config.js';
import { GoogleTokenSource, type FetchFn, type GoogleIdentity } from './google-oauth.js';
import type { GoogleBroker } from './google-broker.js';
import { OAuthTokenSource } from './oauth-flows.js';
import type { Vault } from './vault.js';

/**
 * Who a credential belongs to, per provider (Milestone 7, docs/mcp-integrations-m7-multi-account-plan.md §4.3).
 * Only provider-verified, stable ids count as a subject: Google's `sub`, GitHub's numeric user id, an OpenID
 * issuer's `sub`. Emails, logins and labels are display only and never decide anything.
 */

export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const GITHUB_ISSUER = 'https://github.com';
const GITHUB_USER = 'https://api.github.com/user';

function profileOf(name: unknown, email: unknown, avatar: unknown, host: RegExp) {
  const displayName = typeof name === 'string' ? name.trim().slice(0, 200) : '';
  const address = z.email().max(200).safeParse(email);
  const picture = z
    .url({ protocol: /^https$/, hostname: host })
    .max(1000)
    .safeParse(avatar);
  return {
    ...(displayName ? { name: displayName } : {}),
    ...(address.success ? { email: address.data } : {}),
    ...(picture.success ? { avatarUrl: picture.data } : {}),
  };
}

export function googleAccount(identity: GoogleIdentity | null): VerifiedAccount {
  return {
    scheme: 'oidc',
    issuer: GOOGLE_ISSUER,
    subject: identity?.subject ?? null,
    display: identity?.email ?? null,
    kind: 'email',
    ...(identity
      ? {
          profile: profileOf(
            identity.name,
            identity.email,
            identity.picture,
            /(^|\.)googleusercontent\.com$/,
          ),
        }
      : {}),
  };
}

/** GitHub's numeric user id (stable across login renames) and the login for display. */
export async function githubAccount(fetchFn: FetchFn, token: string): Promise<VerifiedAccount> {
  const unverified: VerifiedAccount = {
    scheme: 'github',
    issuer: GITHUB_ISSUER,
    subject: null,
    display: null,
    kind: 'login',
  };
  try {
    const res = await fetchFn(GITHUB_USER, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'pocket-agent',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return unverified;
    const j = (await res.json()) as Record<string, unknown>;
    const id = j['id'];
    const login = j['login'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return unverified;
    return {
      ...unverified,
      subject: String(id),
      display: typeof login === 'string' ? login.slice(0, 200) : null,
      profile: profileOf(j['name'], j['email'], j['avatar_url'], /^avatars\.githubusercontent\.com$/),
    };
  } catch {
    return unverified;
  }
}

/**
 * The `sub` of an ID token from a generic OAuth issuer, received directly from its token endpoint over TLS: the
 * issuer must be the one this connection signs in with, the audience this PC's client, and it must not be
 * expired. Anything off → no subject.
 */
export function oidcAccount(
  idToken: string | undefined,
  issuer: string,
  clientId: string,
  now = Date.now(),
): VerifiedAccount {
  const none: VerifiedAccount = { scheme: 'oidc', issuer, subject: null, display: null, kind: 'email' };
  if (!idToken) return none;
  try {
    const p = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const aud = p['aud'];
    const audOk = aud === clientId || (Array.isArray(aud) && aud.includes(clientId));
    const issOk = typeof p['iss'] === 'string' && p['iss'].replace(/\/+$/, '') === issuer.replace(/\/+$/, '');
    const fresh = typeof p['exp'] === 'number' && p['exp'] * 1000 > now - 300_000;
    const sub = p['sub'];
    if (!audOk || !issOk || !fresh || typeof sub !== 'string' || !sub || sub.length > 255) return none;
    const email = p['email_verified'] === true && typeof p['email'] === 'string' ? p['email'] : null;
    const name = typeof p['preferred_username'] === 'string' ? p['preferred_username'] : null;
    return { ...none, subject: sub, display: (email ?? name)?.slice(0, 200) ?? null };
  } catch {
    return none;
  }
}

/** A pasted token without any way to ask who it belongs to: the same token twice is the same account. */
export function credentialAccount(provider: string, material: string): VerifiedAccount {
  return {
    scheme: 'credential',
    issuer: provider,
    subject: material,
    display: null,
    kind: identityKindFor(provider) === 'email' ? 'none' : identityKindFor(provider),
  };
}

/** The bearer value of a stored `Authorization` secret ("Bearer x" or "x"). */
export function bearerOf(secrets: Record<string, string>): string | null {
  const v = secrets['Authorization'];
  if (!v) return null;
  return v.replace(/^Bearer\s+/i, '') || null;
}

/**
 * Re-verifies a stored connection now (network): used to backfill connections from before Milestone 7 and to
 * decide, after a rollback, whether withheld metadata comes back.
 */
export function makeVerifier(
  vault: Vault,
  fetchFor: (c: IntegrationConfig) => FetchFn,
  broker?: GoogleBroker,
) {
  return async (config: IntegrationConfig): Promise<VerifiedAccount | null> => {
    const provider = providerFor(config);
    const stored = (await vault.read()).integrations[config.id];
    if (!stored) return null;
    if (config.auth.kind === 'google') {
      if (!stored.google) return null;
      return googleAccount(
        await new GoogleTokenSource(vault, config.id, fetchFor(config), Date.now, broker).verifyAccount(),
      );
    }
    if (provider === 'github') {
      const token = stored.oauth
        ? config.oauth &&
          (await new OAuthTokenSource(vault, config.id, config.oauth, fetchFor(config))
            .accessToken()
            .catch(() => null))
        : bearerOf(stored.secrets);
      return token ? githubAccount(fetchFor(config), token) : null;
    }
    if (provider === 'filesystem' && config.transport.type === 'stdio') {
      const folders = config.transport.args.filter((a) => !a.startsWith('-') && !a.startsWith('@')).sort();
      return {
        scheme: 'folders',
        issuer: 'filesystem',
        subject: JSON.stringify(folders),
        display: null,
        kind: 'folders',
      };
    }
    // Providers whose accounts can be verified (Google, GitHub) never fall back to the weaker credential check.
    if (['oidc', 'github'].includes(capabilitiesFor(provider).identity)) return null;
    if (!stored.oauth && Object.keys(stored.secrets).length) {
      const material = credentialMaterial(stored);
      return material ? credentialAccount(provider, material) : null;
    }
    return null;
  };
}
