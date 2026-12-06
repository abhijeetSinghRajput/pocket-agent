import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import type { SealError } from '../src/sealed-secret.js';
import {
  fromBase64Url,
  integrationKeyId,
  integrationKeyPair,
  keyFingerprint,
  openSealedSecret,
  sealAad,
  sealSecret,
  toBase64Url,
  type SealContext,
} from '../src/sealed-secret.js';

const h = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const V = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', 'test-vectors', 'sealed-secret-v1.json'), 'utf8'),
) as {
  pcPrivate: string;
  pcPublic: string;
  keyId: string;
  fingerprint: string;
  context: SealContext;
  aad: string;
  vectors: Array<{
    name: string;
    plaintext: string;
    ephemeralPrivate: string;
    nonce: string;
    sealed: Record<string, unknown>;
  }>;
};
const pc = { privateKey: h(V.pcPrivate), publicKey: h(V.pcPublic) };
const nodeRandom = (n: number) => new Uint8Array(randomBytes(n));

describe('building blocks match their standards', () => {
  it('X25519 (RFC 7748 §6.1)', () => {
    const a = h('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const b = h('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    expect(hex(x25519.getPublicKey(a))).toBe(
      '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
    );
    expect(hex(x25519.getSharedSecret(a, x25519.getPublicKey(b)))).toBe(
      '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
    );
  });

  it('HKDF-SHA256 (RFC 5869 test case 1)', () => {
    const okm = hkdf(
      sha256,
      h('0b'.repeat(22)),
      h('000102030405060708090a0b0c'),
      h('f0f1f2f3f4f5f6f7f8f9'),
      42,
    );
    expect(hex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  it('XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha A.3.1)', () => {
    const key = h('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
    const nonce = h('404142434445464748494a4b4c4d4e4f5051525354555657');
    const aad = h('50515253c0c1c2c3c4c5c6c7');
    const pt = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const ct = xchacha20poly1305(key, nonce, aad).encrypt(pt);
    expect(hex(ct.slice(0, 16))).toBe('bd6d179d3e83d43b9576579493c0e939');
    expect(hex(ct.slice(-16))).toBe('c0875924c1c7987947deafd8780acf49');
  });
});

describe('sealed secrets v1: fixed vectors (§10.5)', () => {
  it('key id, fingerprint and AAD', () => {
    expect(integrationKeyId(pc.publicKey)).toBe(V.keyId);
    expect(keyFingerprint(pc.publicKey)).toBe(V.fingerprint);
    expect(V.fingerprint).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(hex(sealAad(V.context))).toBe(V.aad);
  });

  for (const v of V.vectors) {
    it(`reproduces "${v.name}" byte for byte, and opens it`, () => {
      const queue = [h(v.ephemeralPrivate), h(v.nonce)];
      const sealed = sealSecret(v.plaintext, pc.publicKey, V.context, () => queue.shift()!);
      expect(sealed).toEqual(v.sealed);
      expect(openSealedSecret(v.sealed, pc, V.context)).toBe(v.plaintext);
    });
  }
});

describe('sealed secrets v1: refusals', () => {
  const v = V.vectors[0]!;
  const sealed = v.sealed as { ct: string; epk: string; nonce: string; keyId: string };
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as SealError).code;
    }
    return 'opened';
  };

  it('a flipped tag bit fails', () => {
    const ct = fromBase64Url(sealed.ct);
    ct[ct.length - 1] = ct.at(-1)! ^ 1;
    expect(
      code(() =>
        openSealedSecret({ ...sealed, v: 1, alg: v.sealed['alg'], ct: toBase64Url(ct) }, pc, V.context),
      ),
    ).toBe('open_failed');
  });

  it('any changed context field fails (device, integration, secret name, request id)', () => {
    for (const field of ['deviceId', 'integrationId', 'secretName', 'requestId'] as const) {
      expect(
        code(() => openSealedSecret(v.sealed, pc, { ...V.context, [field]: `${V.context[field]}x` })),
        field,
      ).toBe('open_failed');
    }
  });

  it('another key or key id fails; unknown version or algorithm fails', () => {
    const other = integrationKeyPair(nodeRandom);
    expect(
      code(() =>
        openSealedSecret(v.sealed, other, { ...V.context, keyId: integrationKeyId(other.publicKey) }),
      ),
    ).toBe('wrong_key');
    expect(code(() => openSealedSecret({ ...v.sealed, keyId: '0'.repeat(32) }, pc, V.context))).toBe(
      'wrong_key',
    );
    expect(code(() => openSealedSecret({ ...v.sealed, v: 2 }, pc, V.context))).toBe('bad_envelope');
    expect(code(() => openSealedSecret({ ...v.sealed, alg: 'none' }, pc, V.context))).toBe('bad_envelope');
  });

  it('a low-order (all-zero) ephemeral key is refused', () => {
    expect(
      code(() => openSealedSecret({ ...v.sealed, epk: toBase64Url(new Uint8Array(32)) }, pc, V.context)),
    ).toBe('open_failed');
  });

  it('wrong sizes are refused before any crypto', () => {
    expect(
      code(() => openSealedSecret({ ...v.sealed, nonce: toBase64Url(new Uint8Array(12)) }, pc, V.context)),
    ).toBe('bad_envelope');
    expect(code(() => openSealedSecret({ ...v.sealed, epk: 'not base64!' }, pc, V.context))).toBe(
      'bad_envelope',
    );
  });

  it('context fields with line breaks are refused (no ambiguous AAD)', () => {
    expect(code(() => sealAad({ ...V.context, secretName: 'a\nb' }))).toBe('bad_context');
  });

  it('plaintext limits; sealing to a key id that is not the key is refused', () => {
    expect(code(() => sealSecret('', pc.publicKey, V.context, nodeRandom))).toBe('bad_plaintext');
    expect(code(() => sealSecret('x'.repeat(8193), pc.publicKey, V.context, nodeRandom))).toBe(
      'bad_plaintext',
    );
    expect(
      code(() => sealSecret('x', pc.publicKey, { ...V.context, keyId: 'f'.repeat(32) }, nodeRandom)),
    ).toBe('wrong_key');
  });

  it('fresh randomness gives different envelopes for the same secret', () => {
    const a = sealSecret('same', pc.publicKey, V.context, nodeRandom);
    const b = sealSecret('same', pc.publicKey, V.context, nodeRandom);
    expect(a.epk).not.toBe(b.epk);
    expect(a.nonce).not.toBe(b.nonce);
    expect(openSealedSecret(a, pc, V.context)).toBe('same');
  });
});
