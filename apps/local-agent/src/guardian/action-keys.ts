import { createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { guardianDir } from './paths.js';
import { testOverridesAllowed } from './trust.js';

/**
 * The API's action keys the Guardian trusts (G2), pinned in its frozen code: keyId → Ed25519
 * public key (DER SubjectPublicKeyInfo, base64). Only an action signed by one of these is ever
 * run, so neither a database leak, a man in the middle nor a fake API can issue one.
 *
 * EMPTY ON PURPOSE for now: the production key is added here at release (its private half is an
 * environment secret of the API, never in git). Until then no production action can verify, and
 * the Guardian refuses every action it receives.
 */
export const PINNED_ACTION_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'ga-2026-12': 'MCowBQYDK2VwAyEACIg7Ig9ICyxsU5tB4egRCvvOt66CezrRZS5YLj42u/A=',
});

/** Tests only: <home>/guardian/test-action-keys.json may add keys (as test-timing.json does timing). */
export const testActionKeysFile = (home: string) => path.join(guardianDir(home), 'test-action-keys.json');

const KEY_ID = /^[A-Za-z0-9_-]{4,64}$/;

/**
 * The action keys in effect: the pinned ones, plus any test keys (never replacing a pinned one;
 * honoured only when the API is a loopback test URL, see trust.ts).
 */
export function actionKeys(home: string, log?: (msg: string) => void): Map<string, KeyObject> {
  return loadPinnedKeys(
    testActionKeysFile(home),
    PINNED_ACTION_KEYS,
    testOverridesAllowed(home, log, 'test-action-keys.json'),
  );
}

/**
 * One set of Ed25519 public keys: the pinned ones, plus those in a test file (never replacing a
 * pinned one). Each purpose (actions, release manifests) has its own pinned set and its own test
 * file, so a key for one is never accepted for the other.
 */
export function loadPinnedKeys(
  testFile: string,
  pinned: Readonly<Record<string, string>>,
  allowTestKeys = true,
): Map<string, KeyObject> {
  const all: Record<string, string> = {};
  try {
    if (allowTestKeys && existsSync(testFile)) {
      const extra = JSON.parse(readFileSync(testFile, 'utf8')) as Record<string, unknown>;
      for (const [id, k] of Object.entries(extra)) if (typeof k === 'string') all[id] = k;
    }
  } catch {
    /* unreadable: no test keys */
  }
  Object.assign(all, pinned);
  const keys = new Map<string, KeyObject>();
  for (const [id, der] of Object.entries(all)) {
    if (!KEY_ID.test(id)) continue;
    try {
      const k = createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' });
      if (k.asymmetricKeyType === 'ed25519') keys.set(id, k);
    } catch {
      /* not a key */
    }
  }
  return keys;
}
