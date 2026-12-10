import { createHash, timingSafeEqual } from 'node:crypto';
import { checkCallbackBinding, checkCompletion, type BindingCheck } from '@pocket-agent/core';

/**
 * Server-side enforcement of bound completion (M8.1 security addendum v3). The pure rules live in core; every
 * comparison of a secret's hash happens here, in constant time. The M8.4 callback and `/integrations/oauth/complete`
 * routes MUST go through these functions: the server checks C2 and K1–K4 itself and never relies on the app or the
 * PC having checked anything.
 */

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** SHA-256 of a secret, hex. Only hashes are stored and compared. */
export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * Constant-time equality of two SHA-256 hex digests. Anything that isn't exactly a 64-character lower-case hex
 * digest is unequal (no exception, no early length signal from `timingSafeEqual`).
 */
export function hashesEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!HEX_SHA256.test(a) || !HEX_SHA256.test(b)) return false;
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  if (x.length !== 32 || y.length !== 32) return false;
  return timingSafeEqual(x, y);
}

/** C2: the binding cookie presented at the callback matches the state's stored hash. */
export function verifyCallbackBinding(
  cookieValue: string | null | undefined,
  stateBindingHash: string | null,
): BindingCheck {
  return checkCallbackBinding(
    { cookieHash: cookieValue ? sha256Hex(cookieValue) : null, stateBindingHash },
    hashesEqual,
  );
}

/** K3, K1, K2, K4 for `/integrations/oauth/complete`; `secret` is the raw completion secret from the app. */
export function verifyCompletion(input: {
  handle: { expiresAt: number; usedAt: number | null } | null;
  sessionUserId: string | null;
  stateUserId: string;
  secret: string | null | undefined;
  completionHash: string | null;
  deviceOwned: boolean;
  now: number;
}): BindingCheck {
  return checkCompletion(
    {
      handle: input.handle,
      sessionUserId: input.sessionUserId,
      stateUserId: input.stateUserId,
      secretHash: input.secret ? sha256Hex(input.secret) : null,
      completionHash: input.completionHash,
      deviceOwned: input.deviceOwned,
      now: input.now,
    },
    hashesEqual,
  );
}
