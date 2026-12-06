import { randomBytes } from 'node:crypto';
import {
  fromBase64Url,
  integrationKeyId,
  integrationKeyPair,
  keyFingerprint,
  toBase64Url,
} from '@pocket-agent/core/sealed-secret';
import type { IntegrationKeyInfo } from '@pocket-agent/protocol';
import type { Vault } from './vault.js';

/**
 * This PC's integration key (docs/mcp-integrations-ui-plan.md §9.1): an X25519 key pair the phone
 * seals secrets to. The private half lives only in the DPAPI vault. It changes only by an explicit
 * `pocket-agent mcp key rotate` (or a lost vault); the old key id is then retired, and the app must
 * have the user verify the new fingerprint against this PC's screen before it seals anything.
 */

export interface PcKey extends IntegrationKeyInfo {
  privateKey: Uint8Array;
  publicKeyBytes: Uint8Array;
}

const random = (n: number) => new Uint8Array(randomBytes(n));

function toKey(stored: { privateKey: string; publicKey: string }): PcKey {
  const publicKeyBytes = fromBase64Url(stored.publicKey);
  return {
    privateKey: fromBase64Url(stored.privateKey),
    publicKeyBytes,
    publicKey: stored.publicKey,
    keyId: integrationKeyId(publicKeyBytes),
    fingerprint: keyFingerprint(publicKeyBytes),
  };
}

/** The key, creating it the first time. */
export async function ensurePcKey(vault: Vault): Promise<PcKey> {
  const existing = (await vault.read()).integrationKey;
  if (existing) return toKey(existing);
  const pair = integrationKeyPair(random);
  await vault.update((d) => {
    // Another process may have created one meanwhile: keep that one.
    d.integrationKey ??= {
      privateKey: toBase64Url(pair.privateKey),
      publicKey: toBase64Url(pair.publicKey),
      createdAt: new Date().toISOString(),
    };
  });
  return toKey((await vault.read()).integrationKey!);
}

/** The key's public description, if there is one (never creates it). */
export async function pcKeyInfo(vault: Vault): Promise<IntegrationKeyInfo | null> {
  const stored = (await vault.read().catch(() => null))?.integrationKey;
  if (!stored) return null;
  const k = toKey(stored);
  return { keyId: k.keyId, publicKey: k.publicKey, fingerprint: k.fingerprint };
}

/** Replaces the key; the old key id is retired (sealed secrets for it are refused). */
export async function rotatePcKey(vault: Vault): Promise<PcKey> {
  const pair = integrationKeyPair(random);
  await vault.update((d) => {
    if (d.integrationKey) {
      const old = integrationKeyId(fromBase64Url(d.integrationKey.publicKey));
      if (!d.retiredKeyIds.includes(old)) d.retiredKeyIds.push(old);
    }
    d.integrationKey = {
      privateKey: toBase64Url(pair.privateKey),
      publicKey: toBase64Url(pair.publicKey),
      createdAt: new Date().toISOString(),
    };
  });
  return toKey((await vault.read()).integrationKey!);
}
