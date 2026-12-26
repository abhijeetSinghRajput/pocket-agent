import {
  GuardianActionEnvelope,
  GuardianRepairEnvelope,
  GuardianRevocationStatement,
  SignedGuardianAction,
  SignedGuardianRevocation,
  type GuardianActionEnvelope as Envelope,
  type GuardianRepairEnvelope as RepairEnvelope,
  type SignedGuardianAction as Signed,
} from '@pocket-agent/protocol';
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import type { z } from 'zod';
import type { ActionKeyEntry } from '../env.js';

/**
 * An Ed25519 signing key held only by the API (an environment secret), loaded from PKCS8 DER
 * (base64). The Guardian pins the matching public key. The private key is never logged or returned;
 * errors name the variable, never its value.
 */
export interface Ed25519Signer {
  keyId: string;
  /** DER SPKI, base64: what a Guardian build pins. */
  publicKey: string;
  /** Ed25519 signature (base64) over the exact UTF-8 text. */
  signText(text: string): string;
}

export function createEd25519Signer(pkcs8Base64: string, keyId: string, envName: string): Ed25519Signer {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // Never the key itself in the message.
    throw new Error(`${envName} is not a PKCS8 DER private key (base64)`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${envName} must be Ed25519`);
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  return {
    keyId,
    publicKey,
    signText: (text) => sign(null, Buffer.from(text, 'utf8'), key).toString('base64'),
  };
}

/**
 * The API's action keys (Guardian G2), newest first: every action handed to a Guardian is the exact
 * JSON text of a GuardianActionEnvelope (or, for a G3 repair, a GuardianRepairEnvelope), signed with
 * the newest key; the older ones are kept only so GET /guardian/keys can publish them while
 * Guardians move their pins (rotation). A database leak or a fake API can't issue actions. Never
 * the release key (release-key.ts).
 */
export interface ActionSigner extends Ed25519Signer {
  /** Every action public key, newest first (the first is the one signing). */
  publicKeys: Array<{ keyId: string; publicKey: string }>;
  sign(envelope: Envelope | RepairEnvelope): Signed;
  /** A revocation statement (M1), signed by the same key so the Guardian can trust it. */
  signRevocation(
    statement: z.input<typeof GuardianRevocationStatement>,
  ): z.infer<typeof SignedGuardianRevocation>;
}

/** From the key list (env GUARDIAN_ACTION_KEYS), or one key and its id. */
export function createActionSigner(keys: ActionKeyEntry[]): ActionSigner;
export function createActionSigner(pkcs8Base64: string, keyId: string): ActionSigner;
export function createActionSigner(a: ActionKeyEntry[] | string, keyId?: string): ActionSigner {
  const list = typeof a === 'string' ? [{ keyId: keyId!, privateKey: a }] : a;
  if (!list.length) throw new Error('GUARDIAN_ACTION_SIGNING_KEYS: no key');
  const all = list.map((k) => createEd25519Signer(k.privateKey, k.keyId, 'GUARDIAN_ACTION_SIGNING_KEYS'));
  const signer = all[0]!;
  return {
    ...signer,
    publicKeys: all.map((k) => ({ keyId: k.keyId, publicKey: k.publicKey })),
    sign(envelope) {
      // Validated first: a Guardian refuses anything off-contract, so never sign it. A repair is
      // told apart by its step-up (the Guardian refuses a repair envelope without one).
      const action = JSON.stringify(
        'stepUpAt' in envelope
          ? GuardianRepairEnvelope.parse(envelope)
          : GuardianActionEnvelope.parse(envelope),
      );
      return SignedGuardianAction.parse({ action, signature: signer.signText(action) });
    },
    signRevocation(statement) {
      const text = JSON.stringify(GuardianRevocationStatement.parse(statement));
      return SignedGuardianRevocation.parse({
        statement: text,
        signature: signer.signText(text),
        keyId: signer.keyId,
      });
    },
  };
}
