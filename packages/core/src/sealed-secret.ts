import { x25519 } from '@noble/curves/ed25519.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

/**
 * Sealed secrets v1 (docs/mcp-integrations-ui-plan.md §10): a secret typed on the phone, encrypted
 * to one PC's integration key so that only that PC can open it. The server relays the envelope and
 * can neither read nor alter it unnoticed.
 *
 *   shared = X25519(ephemeralPrivate, pcPublic)            (low-order points rejected)
 *   key    = HKDF-SHA256(shared, salt = epk ‖ pcPublic, info = "pocket-agent/sealed-secret/v1", 32)
 *   ct     = XChaCha20-Poly1305(key, 24-byte nonce, plaintext, AAD)
 *   AAD    = "pocket-agent/sealed-secret/v1\n<deviceId>\n<integrationId>\n<secretName>\n<requestId>\n<keyId>"
 *
 * One implementation for the phone and the PC; the random source is passed in (the phone and the
 * PC have different ones).
 */

export const SEALED_VERSION = 1;
export const SEALED_ALG = 'X25519-HKDF-SHA256-XChaCha20Poly1305';
const LABEL = 'pocket-agent/sealed-secret/v1';
const KEY_ID_LABEL = 'pa-integration-key-v1';
export const SEALED_PLAINTEXT_MAX = 8192;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** Cryptographically secure random bytes (the caller's platform source). */
export type RandomBytes = (length: number) => Uint8Array;

export interface SealedSecret {
  v: 1;
  alg: typeof SEALED_ALG;
  keyId: string;
  /** base64url, 32 bytes */
  epk: string;
  /** base64url, 24 bytes */
  nonce: string;
  /** base64url, ciphertext ‖ 16-byte tag */
  ct: string;
}

/** What a sealed secret is bound to: opening it under any other context fails. */
export interface SealContext {
  deviceId: string;
  integrationId: string;
  secretName: string;
  requestId: string;
  keyId: string;
}

export class SealError extends Error {
  constructor(
    readonly code: 'bad_envelope' | 'wrong_key' | 'bad_context' | 'bad_plaintext' | 'open_failed',
    message: string,
  ) {
    super(message);
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new SealError('bad_envelope', 'not base64url');
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** `hex(SHA-256("pa-integration-key-v1" ‖ publicKey))[0..32]`. */
export function integrationKeyId(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new SealError('wrong_key', 'a public key is 32 bytes');
  return hex(sha256(concat(enc.encode(KEY_ID_LABEL), publicKey))).slice(0, 32);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** First 20 bytes of SHA-256(publicKey) in Crockford base32: 32 characters, shown as 8 groups of 4. */
export function keyFingerprint(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new SealError('wrong_key', 'a public key is 32 bytes');
  const bytes = sha256(publicKey).slice(0, 20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join('-');
}

/** The associated data a sealed secret is bound to (§10.3). */
export function sealAad(ctx: SealContext): Uint8Array {
  const fields = [ctx.deviceId, ctx.integrationId, ctx.secretName, ctx.requestId, ctx.keyId];
  if (fields.some((f) => typeof f !== 'string' || !f || /[\n\r]/.test(f) || f.length > 200)) {
    throw new SealError('bad_context', 'context fields must be 1-200 characters without line breaks');
  }
  return enc.encode([LABEL, ...fields].join('\n'));
}

function deriveKey(shared: Uint8Array, epk: Uint8Array, pcPublic: Uint8Array): Uint8Array {
  return hkdf(sha256, shared, concat(epk, pcPublic), enc.encode(LABEL), 32);
}

/** Generates a PC key pair from 32 random bytes. */
export function integrationKeyPair(random: RandomBytes): { privateKey: Uint8Array; publicKey: Uint8Array } {
  const privateKey = random(32);
  if (privateKey.length !== 32) throw new SealError('wrong_key', 'need 32 random bytes');
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

/** Encrypts `plaintext` to the PC whose public key is `pcPublic`, bound to `ctx`. */
export function sealSecret(
  plaintext: string,
  pcPublic: Uint8Array,
  ctx: SealContext,
  random: RandomBytes,
): SealedSecret {
  const data = enc.encode(plaintext);
  if (data.length < 1 || data.length > SEALED_PLAINTEXT_MAX) {
    throw new SealError('bad_plaintext', `a secret is 1-${SEALED_PLAINTEXT_MAX} bytes`);
  }
  if (ctx.keyId !== integrationKeyId(pcPublic))
    throw new SealError('wrong_key', 'keyId does not match the key');
  const aad = sealAad(ctx);
  const ephemeralPrivate = random(32);
  const nonce = random(24);
  if (ephemeralPrivate.length !== 32 || nonce.length !== 24)
    throw new SealError('bad_context', 'random source failed');
  const epk = x25519.getPublicKey(ephemeralPrivate);
  const shared = x25519.getSharedSecret(ephemeralPrivate, pcPublic);
  const key = deriveKey(shared, epk, pcPublic);
  const ct = xchacha20poly1305(key, nonce, aad).encrypt(data);
  return {
    v: SEALED_VERSION,
    alg: SEALED_ALG,
    keyId: ctx.keyId,
    epk: toBase64Url(epk),
    nonce: toBase64Url(nonce),
    ct: toBase64Url(ct),
  };
}

/**
 * Opens a sealed secret with the PC's key pair. Throws `SealError` for anything wrong: version,
 * algorithm, key id, sizes, context, or a failed authentication tag.
 */
export function openSealedSecret(
  sealed: unknown,
  pc: { privateKey: Uint8Array; publicKey: Uint8Array },
  ctx: SealContext,
): string {
  const s = sealed as Partial<SealedSecret> | null;
  if (!s || typeof s !== 'object' || s.v !== SEALED_VERSION || s.alg !== SEALED_ALG) {
    throw new SealError('bad_envelope', 'unknown sealed-secret version or algorithm');
  }
  if (
    typeof s.keyId !== 'string' ||
    typeof s.epk !== 'string' ||
    typeof s.nonce !== 'string' ||
    typeof s.ct !== 'string'
  ) {
    throw new SealError('bad_envelope', 'missing fields');
  }
  const keyId = integrationKeyId(pc.publicKey);
  if (s.keyId !== keyId || ctx.keyId !== keyId) throw new SealError('wrong_key', 'sealed for another key');
  const epk = fromBase64Url(s.epk);
  const nonce = fromBase64Url(s.nonce);
  const ct = fromBase64Url(s.ct);
  if (epk.length !== 32 || nonce.length !== 24 || ct.length < 17 || ct.length > SEALED_PLAINTEXT_MAX + 16) {
    throw new SealError('bad_envelope', 'wrong sizes');
  }
  const aad = sealAad(ctx);
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(pc.privateKey, epk);
  } catch {
    throw new SealError('open_failed', 'invalid ephemeral key');
  }
  const key = deriveKey(shared, epk, pc.publicKey);
  let data: Uint8Array;
  try {
    data = xchacha20poly1305(key, nonce, aad).decrypt(ct);
  } catch {
    throw new SealError('open_failed', 'authentication failed');
  }
  try {
    return dec.decode(data);
  } catch {
    throw new SealError('bad_plaintext', 'not UTF-8');
  }
}
