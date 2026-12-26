import {
  GuardianActionEnvelope,
  SignedGuardianAction,
  type GuardianActionEnvelope as Envelope,
  type SignedGuardianAction as Signed,
} from '@pocket-agent/protocol';
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

/**
 * The API's action key (Guardian G2): every action handed to a Guardian is the exact JSON text of
 * a GuardianActionEnvelope, signed with this Ed25519 key. The Guardian pins the public key, so a
 * database leak or a fake API can't issue actions. The private key is never logged or returned.
 */
export interface ActionSigner {
  keyId: string;
  /** DER SPKI, base64: what a Guardian build pins. */
  publicKey: string;
  sign(envelope: Envelope): Signed;
}

export function createActionSigner(pkcs8Base64: string, keyId: string): ActionSigner {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // Never the key itself in the message.
    throw new Error('GUARDIAN_ACTION_SIGNING_KEY is not a PKCS8 DER private key (base64)');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('GUARDIAN_ACTION_SIGNING_KEY must be Ed25519');
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  return {
    keyId,
    publicKey,
    sign(envelope) {
      // Validated first: a Guardian refuses anything off-contract, so never sign it.
      const action = JSON.stringify(GuardianActionEnvelope.parse(envelope));
      const signature = sign(null, Buffer.from(action, 'utf8'), key).toString('base64');
      return SignedGuardianAction.parse({ action, signature });
    },
  };
}
