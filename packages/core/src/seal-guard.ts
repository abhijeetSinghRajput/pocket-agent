import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  fromBase64Url,
  integrationKeyId,
  integrationKeyPair,
  keyFingerprint,
  openSealedSecret,
  sealAad,
  sealSecret,
  toBase64Url,
  type RandomBytes,
  type SealContext,
  type SealedSecret,
} from './sealed-secret.js';
import { SEALED_V1_VECTORS } from './sealed-secret-vectors.js';

/**
 * The phone's side of sealed secrets (docs/mcp-integrations-m5-plan.md §3), kept free of React Native
 * so it is tested here:
 *
 * - `checkedRandom` wraps the platform's random source and refuses anything but exactly the bytes asked for;
 * - `runSealSelfTest` proves, on the device's own JavaScript engine, that sealing gives the fixed v1 vectors
 *   byte for byte and that the random source behaves;
 * - `sealReadiness` decides whether sealing to a PC is allowed: self-test passed, the server reports the key
 *   verified, and the key equals the one pinned on this phone. Anything missing or unreadable → not allowed
 *   (fail closed);
 * - `sealForPc` seals only with a ready, pinned key.
 */

export type SealGuardCode =
  | 'random_failed'
  | 'self_test_failed'
  | 'no_key'
  | 'not_verified'
  | 'no_pin'
  | 'pin_unavailable'
  | 'key_changed'
  | 'key_invalid';

export class SealGuardError extends Error {
  constructor(
    readonly code: SealGuardCode,
    message: string,
  ) {
    super(message);
  }
}

/** Wraps a platform random source: exactly `length` bytes as a `Uint8Array`, or an error. */
export function checkedRandom(source: (length: number) => unknown): RandomBytes {
  return (length: number) => {
    if (!Number.isInteger(length) || length < 1 || length > 1024) {
      throw new SealGuardError('random_failed', 'invalid random length');
    }
    let out: unknown;
    try {
      out = source(length);
    } catch {
      throw new SealGuardError('random_failed', 'the random source failed');
    }
    if (!(out instanceof Uint8Array) || out.length !== length) {
      throw new SealGuardError('random_failed', 'the random source returned the wrong bytes');
    }
    return out;
  };
}

export interface SelfTestStep {
  name: string;
  ok: boolean;
  detail?: string;
  ms: number;
}

export interface SelfTestResult {
  ok: boolean;
  steps: SelfTestStep[];
  ms: number;
}

const h = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

function expectEq(actual: string, expected: string, what: string) {
  if (actual !== expected) throw new Error(`${what} differs`);
}

function expectThrows(fn: () => unknown, what: string) {
  try {
    fn();
  } catch {
    return;
  }
  throw new Error(`${what} was accepted`);
}

/**
 * Runs the fixed v1 vectors and live checks with `random`. Never throws: every step reports ok or
 * not, and `ok` is true only when all passed.
 */
export function runSealSelfTest(random: RandomBytes, now: () => number = () => Date.now()): SelfTestResult {
  const V = SEALED_V1_VECTORS;
  const pc = { privateKey: h(V.pcPrivate), publicKey: h(V.pcPublic) };
  const steps: SelfTestStep[] = [];
  const start = now();
  const step = (name: string, fn: () => string | void) => {
    const t = now();
    try {
      const detail = fn();
      steps.push({ name, ok: true, ms: now() - t, ...(detail ? { detail } : {}) });
    } catch (err) {
      steps.push({ name, ok: false, ms: now() - t, detail: err instanceof Error ? err.message : 'failed' });
    }
  };

  step('X25519 (RFC 7748)', () => {
    const a = h('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const b = h('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    expectEq(
      hex(x25519.getSharedSecret(a, x25519.getPublicKey(b))),
      '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
      'shared secret',
    );
  });
  step('HKDF-SHA256 (RFC 5869)', () => {
    const okm = hkdf(
      sha256,
      h('0b'.repeat(22)),
      h('000102030405060708090a0b0c'),
      h('f0f1f2f3f4f5f6f7f8f9'),
      42,
    );
    expectEq(
      hex(okm),
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
      'HKDF output',
    );
  });
  step('XChaCha20-Poly1305 (draft A.3.1)', () => {
    const ct = xchacha20poly1305(
      h('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'),
      h('404142434445464748494a4b4c4d4e4f5051525354555657'),
      h('50515253c0c1c2c3c4c5c6c7'),
    ).encrypt(
      new TextEncoder().encode(
        "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
      ),
    );
    expectEq(hex(ct.slice(-16)), 'c0875924c1c7987947deafd8780acf49', 'tag');
  });
  step('Key id, fingerprint and AAD (v1 vectors)', () => {
    expectEq(integrationKeyId(pc.publicKey), V.keyId, 'key id');
    expectEq(keyFingerprint(pc.publicKey), V.fingerprint, 'fingerprint');
    expectEq(hex(sealAad(V.context)), V.aad, 'AAD');
  });
  for (const v of V.vectors) {
    step(`Vector "${v.name}" byte for byte`, () => {
      const queue = [h(v.ephemeralPrivate), h(v.nonce)];
      const sealed = sealSecret(v.plaintext, pc.publicKey, V.context, () => queue.shift()!);
      expectEq(JSON.stringify(sealed), JSON.stringify(v.sealed), 'sealed envelope');
      expectEq(openSealedSecret(sealed, pc, V.context), v.plaintext, 'opened plaintext');
    });
  }
  step('Tampering and wrong context refused', () => {
    const v = V.vectors[0];
    const ct = fromBase64Url(v.sealed.ct);
    ct[ct.length - 1]! ^= 1;
    expectThrows(
      () => openSealedSecret({ ...v.sealed, ct: toBase64Url(ct) }, pc, V.context),
      'a changed tag',
    );
    expectThrows(
      () => openSealedSecret(v.sealed, pc, { ...V.context, requestId: `${V.context.requestId}x` }),
      'another request id',
    );
  });
  step('Random source', () => {
    for (const n of [1, 24, 32, 64]) if (random(n).length !== n) throw new Error(`asked ${n} bytes`);
    const a = random(32);
    const b = random(32);
    if (equal(a, b)) throw new Error('two draws are equal');
    if (a.every((x) => x === 0) || b.every((x) => x === 0)) throw new Error('all zero');
  });
  step('Seal and open with real randomness', () => {
    const key = integrationKeyPair(random);
    const ctx: SealContext = {
      deviceId: 'self-test-device',
      integrationId: 'self-test',
      secretName: 'Authorization',
      requestId: hex(random(16)),
      keyId: integrationKeyId(key.publicKey),
    };
    const t = now();
    const one = sealSecret('self-test secret ✓', key.publicKey, ctx, random);
    const sealMs = now() - t;
    const two = sealSecret('self-test secret ✓', key.publicKey, ctx, random);
    if (one.epk === two.epk || one.nonce === two.nonce) throw new Error('two seals share randomness');
    expectEq(openSealedSecret(one, key, ctx), 'self-test secret ✓', 'opened plaintext');
    return `one seal ${Math.max(1, Math.round(sealMs))} ms`;
  });

  return { ok: steps.every((s) => s.ok), steps, ms: now() - start };
}

/** A PC key this phone has verified with the user (the PC screen showed the same fingerprint). */
export interface PinnedKey {
  deviceId: string;
  keyId: string;
  publicKey: string;
  fingerprint: string;
}

/** The PC key as the server reports it. */
export interface ServerKey {
  keyId: string;
  publicKey: string;
  fingerprint: string;
  verified: boolean;
}

/** keyId and fingerprint must be derived from the public key, whatever the server claims. */
function checkDerived(key: { keyId: string; publicKey: string; fingerprint: string }): Uint8Array {
  let pub: Uint8Array;
  try {
    pub = fromBase64Url(key.publicKey);
  } catch {
    throw new SealGuardError('key_invalid', 'the PC key is not valid');
  }
  if (pub.length !== 32 || integrationKeyId(pub) !== key.keyId || keyFingerprint(pub) !== key.fingerprint) {
    throw new SealGuardError('key_invalid', "the PC key's id or fingerprint does not match the key");
  }
  return pub;
}

/** The pin to store after the user confirmed the fingerprint for `deviceId`. */
export function pinFor(
  deviceId: string,
  key: { keyId: string; publicKey: string; fingerprint: string },
): PinnedKey {
  checkDerived(key);
  return { deviceId, keyId: key.keyId, publicKey: key.publicKey, fingerprint: key.fingerprint };
}

export type SealReadiness =
  { ok: true; key: PinnedKey } | { ok: false; reason: Exclude<SealGuardCode, 'random_failed'> };

/**
 * Whether this phone may seal a secret to `deviceId` now. `pin` is the stored pin, `null` when there
 * is none, or `'unavailable'` when secure storage could not be read (→ not allowed).
 */
export function sealReadiness(input: {
  deviceId: string;
  selfTestOk: boolean;
  serverKey: ServerKey | null | undefined;
  pin: PinnedKey | null | 'unavailable';
}): SealReadiness {
  const { deviceId, serverKey, pin } = input;
  if (!input.selfTestOk) return { ok: false, reason: 'self_test_failed' };
  if (!serverKey) return { ok: false, reason: 'no_key' };
  try {
    checkDerived(serverKey);
  } catch {
    return { ok: false, reason: 'key_invalid' };
  }
  if (pin === 'unavailable') return { ok: false, reason: 'pin_unavailable' };
  if (!pin || pin.deviceId !== deviceId)
    return { ok: false, reason: serverKey.verified ? 'no_pin' : 'not_verified' };
  if (
    pin.keyId !== serverKey.keyId ||
    pin.publicKey !== serverKey.publicKey ||
    pin.fingerprint !== serverKey.fingerprint
  ) {
    return { ok: false, reason: 'key_changed' };
  }
  if (!serverKey.verified) return { ok: false, reason: 'not_verified' };
  try {
    checkDerived(pin);
  } catch {
    return { ok: false, reason: 'key_invalid' };
  }
  return { ok: true, key: pin };
}

/** Seals `plaintext` to the pinned key of a ready PC. */
export function sealForPc(
  readiness: SealReadiness,
  target: { integrationId: string; secretName: string; requestId: string },
  plaintext: string,
  random: RandomBytes,
): SealedSecret {
  if (!readiness.ok) throw new SealGuardError(readiness.reason, 'this PC is not ready for secrets');
  const key = readiness.key;
  const pub = checkDerived(key);
  return sealSecret(plaintext, pub, { deviceId: key.deviceId, keyId: key.keyId, ...target }, random);
}

/** The stored form of a pin. */
export const serializePin = (pin: PinnedKey): string => JSON.stringify({ v: 1, ...pin });

/**
 * Reads a stored pin. `null` text → no pin. Anything malformed, or a key whose id or fingerprint
 * is not derived from it, → 'unavailable' (sealing stays off until the user verifies again).
 */
export function parsePin(raw: string | null, deviceId: string): PinnedKey | null | 'unavailable' {
  if (raw === null) return null;
  try {
    const p = JSON.parse(raw) as Partial<PinnedKey> & { v?: unknown };
    if (
      p.v !== 1 ||
      typeof p.deviceId !== 'string' ||
      typeof p.keyId !== 'string' ||
      typeof p.publicKey !== 'string' ||
      typeof p.fingerprint !== 'string' ||
      p.deviceId !== deviceId
    ) {
      return 'unavailable';
    }
    return pinFor(p.deviceId, { keyId: p.keyId, publicKey: p.publicKey, fingerprint: p.fingerprint });
  } catch {
    return 'unavailable';
  }
}
