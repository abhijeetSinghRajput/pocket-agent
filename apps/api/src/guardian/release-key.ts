import {
  ReleaseManifest,
  SignedReleaseManifest,
  type ReleaseManifest as Manifest,
} from '@pocket-agent/protocol';
import type { z } from 'zod';
import { createEd25519Signer, type Ed25519Signer } from './action-key.js';

type Signed = z.infer<typeof SignedReleaseManifest>;

/**
 * The API's release key (Guardian G3): the release manifest (which PC agent versions exist and the
 * sha512 of each tarball) is the exact JSON text of a ReleaseManifest signed with this key. It is a
 * SEPARATE key from the action key, so a manifest can never pass as an action nor an action as a
 * manifest; the Guardian pins both public keys.
 */
export interface ReleaseSigner extends Ed25519Signer {
  sign(manifest: Manifest): Signed;
}

export function createReleaseSigner(pkcs8Base64: string, keyId: string): ReleaseSigner {
  const signer = createEd25519Signer(pkcs8Base64, keyId, 'GUARDIAN_RELEASE_SIGNING_KEY');
  return {
    ...signer,
    sign(manifest) {
      const text = JSON.stringify(ReleaseManifest.parse(manifest));
      // Belt and braces: the release key only ever signs text that says what it is.
      if (!text.startsWith('{"kind":"release-manifest",'))
        throw new Error('refusing to sign with the release key: not a release manifest');
      return SignedReleaseManifest.parse({ manifest: text, signature: signer.signText(text), keyId });
    },
  };
}
