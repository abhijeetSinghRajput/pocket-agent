import { describe, expect, it, vi } from 'vitest';
import {
  checkCallbackBinding,
  checkCompletion,
  checkLaunch,
  HANDLE_TTL_MS,
  LAUNCH_TTL_MS,
  OAUTH_BINDING_COOKIE,
  OAUTH_BINDING_COOKIE_ATTRIBUTES,
  STATE_TTL_MS,
} from '../src/oauth-completion.js';

// Pure rules only: a plain comparison stands in for the server's constant-time one (tested in the API).
const eq = (a: string, b: string) => a === b;
const H = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const now = 1_000_000;

describe('binding cookie and lifetimes', () => {
  it('is host-only, HttpOnly, Secure, SameSite=Lax (top-level GET callback), short-lived', () => {
    expect(OAUTH_BINDING_COOKIE).toEqual({
      name: '__Host-pa_oauth',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAgeSeconds: 600,
    });
    expect(OAUTH_BINDING_COOKIE_ATTRIBUTES).toBe('Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax');
    expect(OAUTH_BINDING_COOKIE_ATTRIBUTES).not.toMatch(/Domain=/i);
    expect(LAUNCH_TTL_MS).toBe(60_000);
    expect(HANDLE_TTL_MS).toBe(120_000);
    expect(STATE_TTL_MS).toBe(600_000);
  });
});

describe('checkLaunch', () => {
  it('accepts an unused, unexpired launch only', () => {
    expect(checkLaunch({ expiresAt: now + 1, usedAt: null }, now)).toEqual({ ok: true });
    expect(checkLaunch(null, now)).toEqual({ ok: false, reason: 'not_found' });
    expect(checkLaunch({ expiresAt: now + 1, usedAt: now - 1 }, now)).toEqual({ ok: false, reason: 'used' });
    expect(checkLaunch({ expiresAt: now, usedAt: null }, now)).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('checkCallbackBinding (C2)', () => {
  it('passes only when the cookie hash matches the state’s hash', () => {
    expect(checkCallbackBinding({ cookieHash: H, stateBindingHash: H }, eq)).toEqual({ ok: true });
    for (const [cookieHash, stateBindingHash] of [
      [OTHER, H],
      [null, H],
      [H, null],
      [null, null],
    ] as const) {
      expect(checkCallbackBinding({ cookieHash, stateBindingHash }, eq)).toEqual({
        ok: false,
        reason: 'browser_mismatch',
      });
    }
  });

  it('always uses the supplied comparison (never its own)', () => {
    const spy = vi.fn(() => false);
    expect(checkCallbackBinding({ cookieHash: H, stateBindingHash: H }, spy).ok).toBe(false);
    expect(spy).toHaveBeenCalledWith(H, H);
  });
});

describe('checkCompletion (K3, K1, K2, K4)', () => {
  const good = {
    handle: { expiresAt: now + HANDLE_TTL_MS, usedAt: null },
    sessionUserId: 'user-a',
    stateUserId: 'user-a',
    secretHash: H,
    completionHash: H,
    deviceOwned: true,
    now,
  };

  it('accepts the initiator’s own app', () => {
    expect(checkCompletion(good, eq)).toEqual({ ok: true });
  });

  it.each([
    ['unknown handle', { handle: null }, 'not_found'],
    ['spent handle', { handle: { expiresAt: now + 1, usedAt: now - 1 } }, 'used'],
    ['expired handle', { handle: { expiresAt: now, usedAt: null } }, 'expired'],
    ['another user (the consent-phishing victim’s own app)', { sessionUserId: 'user-b' }, 'wrong_user'],
    ['no session', { sessionUserId: null }, 'wrong_user'],
    ['wrong secret', { secretHash: OTHER }, 'wrong_secret'],
    ['no secret', { secretHash: null }, 'wrong_secret'],
    ['no stored hash (legacy start)', { completionHash: null }, 'wrong_secret'],
    ['PC revoked or moved', { deviceOwned: false }, 'device_revoked'],
  ] as const)('refuses %s', (_name, over, reason) => {
    expect(checkCompletion({ ...good, ...over }, eq)).toEqual({ ok: false, reason });
  });

  it('checks the handle before anything else (an unknown handle reveals nothing)', () => {
    expect(
      checkCompletion({ ...good, handle: null, sessionUserId: 'user-b', secretHash: OTHER }, eq),
    ).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('compares the secret only through the supplied comparison', () => {
    const spy = vi.fn(() => true);
    expect(checkCompletion(good, spy).ok).toBe(true);
    expect(spy).toHaveBeenCalledWith(H, H);
  });
});
