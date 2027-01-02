// Shared helpers for the Guardian contract fixtures (packages/guardian-contract/fixtures).
// Everything here is deterministic: the same code always writes the same bytes.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

export interface Case<I = unknown, O = unknown> {
  name: string;
  input: I;
  expect: O;
}

/** One fixture file: inputs built here, outputs computed by the real TypeScript Guardian. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a registry of fixtures with different input types
export interface Fixture<I = any, C = any> {
  name: string;
  describe: string;
  /** The rule depends on Windows path semantics (node:path win32): only checked on Windows. */
  windowsOnly?: boolean;
  /** Shared data every case refers to (public keys, timing). */
  context?: () => C;
  inputs: () => Array<{ name: string; input: I }>;
  evaluate: (input: I, context: C) => unknown | Promise<unknown>;
  /** Notes for porters, written into the file. */
  notes?: string[];
}

/** mulberry32: a small seeded PRNG, so random cases are the same on every run. */
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
    bytes: (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(next() * 256))),
  };
}

/** A fixed Ed25519 test key from a label (never a real key: the seed is public). */
export interface TestKey {
  id: string;
  seed: string; // hex, 32 bytes
  spki: string; // base64 DER SubjectPublicKeyInfo: the pinned format
  priv: KeyObject;
  pub: KeyObject;
}
export function testKey(id: string): TestKey {
  const seed = createHash('sha256').update(`guardian-contract-test-key:${id}`).digest();
  const priv = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const pub = createPublicKey(priv);
  return {
    id,
    seed: seed.toString('hex'),
    spki: (pub.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64'),
    priv,
    pub,
  };
}
export const signText = (k: TestKey, text: string) =>
  sign(null, Buffer.from(text, 'utf8'), k.priv).toString('base64');
export const keyMap = (spkis: Record<string, string>) =>
  new Map(
    Object.entries(spkis).map(([id, der]) => [
      id,
      createPublicKey({ key: Buffer.from(der, 'base64'), format: 'der', type: 'spki' }),
    ]),
  );
export const publicKeys = (...keys: TestKey[]) => Object.fromEntries(keys.map((k) => [k.id, k.spki]));

/** JSON round trip: what the file holds (undefined dropped, key order kept). */
export const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
