/**
 * Bound completion of a browser sign-in (M8.1 security addendum v3), as pure rules. Platform-independent: this module
 * makes no timing guarantee and never compares secrets itself. The caller supplies `equals`; on the server that MUST
 * be a constant-time comparison (Node's `crypto.timingSafeEqual` on equal-length buffers; see the API's
 * `oauth-binding.ts`). The server enforces every check here on its own: the app and the PC are never trusted to.
 *
 *   C2   the callback's browser carries the binding cookie set at launch (forwarded consent URLs fail here)
 *   K1   the completing session is the user who started the sign-in
 *   K2   the completing app presents the secret whose hash was stored at start
 *   K3   the handle exists, is unused and young; any attempt consumes it (enforced by the server's store)
 *   K4   the PC is still owned by that user and not revoked
 */

/** The browser-binding cookie: host-only (`__Host-`, no Domain), HttpOnly, Secure, top-level-GET safe, short. */
export const OAUTH_BINDING_COOKIE = {
  name: '__Host-pa_oauth',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  path: '/',
  maxAgeSeconds: 600,
} as const;

/** `Set-Cookie` attributes for the binding cookie (the server appends `name=value; `). */
export const OAUTH_BINDING_COOKIE_ATTRIBUTES = 'Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax';

/** One-time launch link, the consent-result handle, and the sign-in state, in milliseconds. */
export const LAUNCH_TTL_MS = 60_000;
export const HANDLE_TTL_MS = 120_000;
export const STATE_TTL_MS = 600_000;

/** Compares two hashes. The server passes a constant-time implementation; tests may pass any. */
export type HashEquals = (a: string, b: string) => boolean;

export type BindingRefusal =
  'not_found' | 'used' | 'expired' | 'browser_mismatch' | 'wrong_user' | 'wrong_secret' | 'device_revoked';

export type BindingCheck = { ok: true } | { ok: false; reason: BindingRefusal };

const ok: BindingCheck = { ok: true };
const refuse = (reason: BindingRefusal): BindingCheck => ({ ok: false, reason });

interface OneTime {
  expiresAt: number;
  usedAt: number | null;
}

function oneTime(record: OneTime | null, now: number): BindingCheck | null {
  if (!record) return refuse('not_found');
  if (record.usedAt !== null) return refuse('used');
  if (now >= record.expiresAt) return refuse('expired');
  return null;
}

/** The launch link: exists, unused, within `LAUNCH_TTL_MS`. */
export function checkLaunch(record: OneTime | null, now: number): BindingCheck {
  return oneTime(record, now) ?? ok;
}

/** C2: the callback's cookie hash equals the hash stored in the sign-in state at launch. */
export function checkCallbackBinding(
  input: { cookieHash: string | null; stateBindingHash: string | null },
  equals: HashEquals,
): BindingCheck {
  if (!input.cookieHash || !input.stateBindingHash) return refuse('browser_mismatch');
  return equals(input.cookieHash, input.stateBindingHash) ? ok : refuse('browser_mismatch');
}

/** K3, K1, K2, K4, in that order (the handle first: an unknown or spent handle reveals nothing else). */
export function checkCompletion(
  input: {
    handle: OneTime | null;
    sessionUserId: string | null;
    stateUserId: string;
    secretHash: string | null;
    completionHash: string | null;
    deviceOwned: boolean;
    now: number;
  },
  equals: HashEquals,
): BindingCheck {
  const h = oneTime(input.handle, input.now);
  if (h) return h;
  if (!input.sessionUserId || input.sessionUserId !== input.stateUserId) return refuse('wrong_user');
  if (!input.secretHash || !input.completionHash || !equals(input.secretHash, input.completionHash)) {
    return refuse('wrong_secret');
  }
  if (!input.deviceOwned) return refuse('device_revoked');
  return ok;
}
