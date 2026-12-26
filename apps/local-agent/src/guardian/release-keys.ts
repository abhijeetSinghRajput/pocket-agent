import type { KeyObject } from 'node:crypto';
import path from 'node:path';
import { loadPinnedKeys } from './action-keys.js';
import { guardianDir } from './paths.js';
import { testOverridesAllowed } from './trust.js';

/**
 * The API's RELEASE keys the Guardian trusts (G3), pinned in its frozen code: keyId → Ed25519
 * public key (DER SubjectPublicKeyInfo, base64). They sign the release manifest (which versions
 * exist and the sha512 of each tarball), never actions; the action keys (action-keys.ts) never
 * sign a manifest. A reinstall or update only installs a tarball whose hash a manifest signed by
 * one of these lists.
 *
 * EMPTY ON PURPOSE for now: the production key is added here at release (its private half is an
 * environment secret of the API, never in git). Until then no manifest verifies, and the Guardian
 * refuses every reinstall and update.
 */
export const PINNED_RELEASE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'gr-2026-12': 'MCowBQYDK2VwAyEAzeUJu8SWeX3Ec52IOvuvDkVjAPjFXcHwGTpJtZsBojU=',
});

/** Tests only: <home>/guardian/test-release-keys.json may add keys (as test-action-keys.json does). */
export const testReleaseKeysFile = (home: string) => path.join(guardianDir(home), 'test-release-keys.json');

/**
 * The release keys in effect: the pinned ones, plus any test keys (never replacing a pinned one;
 * honoured only when the API is a loopback test URL, see trust.ts).
 */
export function releaseKeys(home: string, log?: (msg: string) => void): Map<string, KeyObject> {
  return loadPinnedKeys(
    testReleaseKeysFile(home),
    PINNED_RELEASE_KEYS,
    testOverridesAllowed(home, log, 'test-release-keys.json'),
  );
}
