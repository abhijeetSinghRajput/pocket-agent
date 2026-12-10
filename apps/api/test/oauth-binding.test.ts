import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hashesEqual,
  sha256Hex,
  verifyCallbackBinding,
  verifyCompletion,
} from '../src/integrations/oauth-binding.js';

/**
 * Server-side enforcement of bound completion (M8.1 addendum v3): the server alone decides C2 and K1–K4 with a
 * constant-time comparison; nothing from the app or the PC is trusted.
 */
const secret = randomBytes(32).toString('base64url');
const secretHash = createHash('sha256').update(secret).digest('hex');
const cookie = randomBytes(32).toString('base64url');
const cookieHash = createHash('sha256').update(cookie).digest('hex');
const now = Date.parse('2026-12-10T10:00:00.000Z');

describe('hashesEqual (crypto.timingSafeEqual)', () => {
  it('is true only for the same SHA-256 hex digest', () => {
    expect(hashesEqual(secretHash, secretHash)).toBe(true);
    expect(hashesEqual(secretHash, sha256Hex(`${secret}x`))).toBe(false);
  });

  it.each([
    ['shorter', 'ab'],
    ['longer', `${'a'.repeat(64)}00`],
    ['upper-case', 'A'.repeat(64)],
    ['not hex', 'z'.repeat(64)],
    ['empty', ''],
  ])('is false, without throwing, for a %s value', (_n, other) => {
    expect(hashesEqual(secretHash, other)).toBe(false);
    expect(hashesEqual(other, secretHash)).toBe(false);
  });

  it('is false for non-strings', () => {
    expect(hashesEqual(secretHash, undefined as unknown as string)).toBe(false);
    expect(hashesEqual(null as unknown as string, secretHash)).toBe(false);
  });

  it('hashes with SHA-256', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('verifyCallbackBinding (C2): a forwarded consent URL is refused', () => {
  it('accepts the launching browser’s cookie', () => {
    expect(verifyCallbackBinding(cookie, cookieHash)).toEqual({ ok: true });
  });

  it.each([
    ['no cookie (another browser opened the forwarded consent URL)', undefined],
    ['empty cookie', ''],
    ['another browser’s cookie', randomBytes(32).toString('base64url')],
  ])('refuses %s', (_n, value) => {
    expect(verifyCallbackBinding(value, cookieHash)).toEqual({ ok: false, reason: 'browser_mismatch' });
  });

  it('refuses when the state has no stored hash', () => {
    expect(verifyCallbackBinding(cookie, null)).toEqual({ ok: false, reason: 'browser_mismatch' });
  });
});

describe('verifyCompletion (K1–K4): only the initiator’s app can complete', () => {
  const good = {
    handle: { expiresAt: now + 120_000, usedAt: null },
    sessionUserId: 'user-a',
    stateUserId: 'user-a',
    secret,
    completionHash: secretHash,
    deviceOwned: true,
    now,
  };

  it('accepts the initiator with the right secret', () => {
    expect(verifyCompletion(good)).toEqual({ ok: true });
  });

  it.each([
    ['another user’s session (the victim’s app)', { sessionUserId: 'user-b' }, 'wrong_user'],
    ['the right user with a wrong secret', { secret: randomBytes(32).toString('base64url') }, 'wrong_secret'],
    ['a missing secret', { secret: undefined }, 'wrong_secret'],
    ['a mismatched stored hash', { completionHash: sha256Hex('other') }, 'wrong_secret'],
    ['a malformed stored hash', { completionHash: 'not-a-hash' }, 'wrong_secret'],
    ['a spent handle', { handle: { expiresAt: now + 1, usedAt: now - 1 } }, 'used'],
    ['an expired handle', { handle: { expiresAt: now, usedAt: null } }, 'expired'],
    ['an unknown handle', { handle: null }, 'not_found'],
    ['a revoked PC', { deviceOwned: false }, 'device_revoked'],
  ] as const)('refuses %s', (_n, over, reason) => {
    expect(verifyCompletion({ ...good, ...over })).toEqual({ ok: false, reason });
  });
});
