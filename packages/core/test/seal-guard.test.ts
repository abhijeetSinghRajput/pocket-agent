import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SealGuardError } from '../src/seal-guard.js';
import {
  checkedRandom,
  parsePin,
  serializePin,
  pinFor,
  runSealSelfTest,
  sealForPc,
  sealReadiness,
  type PinnedKey,
  type ServerKey,
} from '../src/seal-guard.js';
import {
  integrationKeyId,
  integrationKeyPair,
  keyFingerprint,
  openSealedSecret,
  toBase64Url,
} from '../src/sealed-secret.js';
import { SEALED_V1_VECTORS } from '../src/sealed-secret-vectors.js';

const nodeRandom = checkedRandom((n) => new Uint8Array(randomBytes(n)));
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as SealGuardError).code;
  }
  return 'none';
};

function pcKey() {
  const pair = integrationKeyPair(nodeRandom);
  const info = {
    keyId: integrationKeyId(pair.publicKey),
    publicKey: toBase64Url(pair.publicKey),
    fingerprint: keyFingerprint(pair.publicKey),
  };
  return { pair, info };
}

describe('bundled vectors', () => {
  it('are identical to test-vectors/sealed-secret-v1.json', () => {
    const file = JSON.parse(
      readFileSync(path.join(import.meta.dirname, '..', 'test-vectors', 'sealed-secret-v1.json'), 'utf8'),
    ) as Record<string, unknown>;
    delete file['description'];
    expect(JSON.parse(JSON.stringify(SEALED_V1_VECTORS))).toEqual(file);
  });
});

describe('checkedRandom', () => {
  it('passes exactly the bytes asked for', () => {
    expect(nodeRandom(24)).toHaveLength(24);
  });
  it('refuses a short answer, the wrong type, a throwing source and bad lengths', () => {
    expect(code(() => checkedRandom(() => new Uint8Array(3))(4))).toBe('random_failed');
    expect(code(() => checkedRandom(() => [1, 2, 3, 4])(4))).toBe('random_failed');
    expect(code(() => checkedRandom(() => 'abcd')(4))).toBe('random_failed');
    expect(code(() => checkedRandom(() => undefined)(4))).toBe('random_failed');
    expect(
      code(() =>
        checkedRandom(() => {
          throw new Error('native module missing');
        })(4),
      ),
    ).toBe('random_failed');
    expect(code(() => nodeRandom(0))).toBe('random_failed');
    expect(code(() => nodeRandom(1.5))).toBe('random_failed');
  });
});

describe('runSealSelfTest', () => {
  it('passes every step with a good random source', () => {
    const r = runSealSelfTest(nodeRandom);
    expect(r.steps.filter((s) => !s.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual([
      'X25519 (RFC 7748)',
      'HKDF-SHA256 (RFC 5869)',
      'XChaCha20-Poly1305 (draft A.3.1)',
      'Key id, fingerprint and AAD (v1 vectors)',
      'Vector "ascii token" byte for byte',
      'Vector "non-ascii" byte for byte',
      'Vector "8 KB" byte for byte',
      'Tampering and wrong context refused',
      'Random source',
      'Seal and open with real randomness',
    ]);
  });

  it('fails with a constant random source (never throws)', () => {
    const r = runSealSelfTest(checkedRandom((n) => new Uint8Array(n).fill(7)));
    expect(r.ok).toBe(false);
    expect(r.steps.find((s) => s.name === 'Random source')?.ok).toBe(false);
    expect(r.steps.find((s) => s.name === 'Seal and open with real randomness')?.ok).toBe(false);
  });

  it('fails with an all-zero or broken random source', () => {
    const zero = runSealSelfTest(checkedRandom((n) => new Uint8Array(n)));
    expect(zero.ok).toBe(false);
    expect(zero.steps.find((s) => s.name === 'Random source')?.ok).toBe(false);
    const broken = checkedRandom(() => {
      throw new Error('no native module');
    });
    const r = runSealSelfTest(broken);
    expect(r.ok).toBe(false);
    // The fixed vectors don't use the source, so they still pass: the failure is pinpointed.
    expect(r.steps.find((s) => s.name === 'Vector "ascii token" byte for byte')?.ok).toBe(true);
    expect(r.steps.find((s) => s.name === 'Random source')?.ok).toBe(false);
  });
});

describe('sealReadiness (fail closed)', () => {
  const deviceId = 'dev-1';
  const { pair, info } = pcKey();
  const verified: ServerKey = { ...info, verified: true };
  const pin: PinnedKey = pinFor(deviceId, info);
  const ready = (over: Partial<Parameters<typeof sealReadiness>[0]> = {}) =>
    sealReadiness({ deviceId, selfTestOk: true, serverKey: verified, pin, ...over });

  it('ready only with self-test passed, verified key and the same pin', () => {
    expect(ready()).toEqual({ ok: true, key: pin });
  });
  it('self-test failed → not ready', () => {
    expect(ready({ selfTestOk: false })).toEqual({ ok: false, reason: 'self_test_failed' });
  });
  it('no key from the server → not ready', () => {
    expect(ready({ serverKey: null })).toEqual({ ok: false, reason: 'no_key' });
    expect(ready({ serverKey: undefined })).toEqual({ ok: false, reason: 'no_key' });
  });
  it('secure storage unreadable → not ready (no fallback)', () => {
    expect(ready({ pin: 'unavailable' })).toEqual({ ok: false, reason: 'pin_unavailable' });
  });
  it('no pin on this phone → not ready, even if the server says verified', () => {
    expect(ready({ pin: null })).toEqual({ ok: false, reason: 'no_pin' });
    expect(ready({ pin: null, serverKey: { ...info, verified: false } })).toEqual({
      ok: false,
      reason: 'not_verified',
    });
  });
  it('a pin for another PC does not count', () => {
    expect(ready({ pin: { ...pin, deviceId: 'dev-2' } })).toEqual({ ok: false, reason: 'no_pin' });
  });
  it('server key differs from the pin → key_changed, even if the server says verified', () => {
    const other = pcKey().info;
    expect(ready({ serverKey: { ...other, verified: true } })).toEqual({ ok: false, reason: 'key_changed' });
  });
  it('server says unverified (e.g. after a reset) → not ready even with a matching pin', () => {
    expect(ready({ serverKey: { ...info, verified: false } })).toEqual({ ok: false, reason: 'not_verified' });
  });
  it('a key whose id or fingerprint is not derived from it → key_invalid', () => {
    expect(ready({ serverKey: { ...verified, keyId: '0'.repeat(32) } })).toEqual({
      ok: false,
      reason: 'key_invalid',
    });
    expect(
      ready({ serverKey: { ...verified, fingerprint: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA' } }),
    ).toEqual({
      ok: false,
      reason: 'key_invalid',
    });
    expect(ready({ serverKey: { ...verified, publicKey: '!!' } })).toEqual({
      ok: false,
      reason: 'key_invalid',
    });
  });
  it('pinFor refuses a key with a wrong id or fingerprint', () => {
    expect(code(() => pinFor(deviceId, { ...info, keyId: 'f'.repeat(32) }))).toBe('key_invalid');
  });

  it('sealForPc seals to the pinned key, bound to device, integration, name and request', () => {
    const target = { integrationId: 'github', secretName: 'Authorization', requestId: 'req-1' };
    const sealed = sealForPc(ready(), target, 'ghp_secret', nodeRandom);
    expect(sealed.keyId).toBe(info.keyId);
    expect(openSealedSecret(sealed, pair, { deviceId, keyId: info.keyId, ...target })).toBe('ghp_secret');
    expect(() =>
      openSealedSecret(sealed, pair, { deviceId, keyId: info.keyId, ...target, requestId: 'req-2' }),
    ).toThrow();
  });
  it('sealForPc refuses when not ready', () => {
    const target = { integrationId: 'github', secretName: 'Authorization', requestId: 'req-1' };
    expect(code(() => sealForPc(ready({ pin: 'unavailable' }), target, 'x', nodeRandom))).toBe(
      'pin_unavailable',
    );
    expect(code(() => sealForPc(ready({ selfTestOk: false }), target, 'x', nodeRandom))).toBe(
      'self_test_failed',
    );
  });
});

describe('stored pins (fail closed)', () => {
  const { info } = pcKey();
  const pin = pinFor('dev-1', info);

  it('round-trips', () => {
    expect(parsePin(serializePin(pin), 'dev-1')).toEqual(pin);
  });
  it('nothing stored → no pin', () => {
    expect(parsePin(null, 'dev-1')).toBeNull();
  });
  it('anything malformed or tampered → unavailable', () => {
    expect(parsePin('', 'dev-1')).toBe('unavailable');
    expect(parsePin('{', 'dev-1')).toBe('unavailable');
    expect(parsePin('null', 'dev-1')).toBe('unavailable');
    expect(parsePin(JSON.stringify(pin), 'dev-1')).toBe('unavailable'); // no version
    expect(parsePin(JSON.stringify({ v: 2, ...pin }), 'dev-1')).toBe('unavailable');
    expect(parsePin(serializePin(pin), 'dev-2')).toBe('unavailable'); // stored under another PC
    const other = pcKey().info;
    expect(parsePin(JSON.stringify({ v: 1, ...pin, publicKey: other.publicKey }), 'dev-1')).toBe(
      'unavailable',
    );
    expect(parsePin(JSON.stringify({ v: 1, ...pin, fingerprint: other.fingerprint }), 'dev-1')).toBe(
      'unavailable',
    );
  });
  it('an unavailable pin never makes a PC ready', () => {
    const stored = parsePin('{', 'dev-1');
    expect(
      sealReadiness({
        deviceId: 'dev-1',
        selfTestOk: true,
        serverKey: { ...info, verified: true },
        pin: stored,
      }),
    ).toEqual({ ok: false, reason: 'pin_unavailable' });
  });
});
