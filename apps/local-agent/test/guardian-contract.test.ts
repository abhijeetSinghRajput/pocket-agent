// The Guardian contract: language-independent fixtures that any Guardian implementation (this
// TypeScript one, the Go port) must pass. The TypeScript Guardian is the reference.
//
//   Check:      npx vitest run test/guardian-contract.test.ts
//   Regenerate: GUARDIAN_CONTRACT_WRITE=1 npx vitest run test/guardian-contract.test.ts
//
// Regenerate only after a deliberate change to a rule, and review the fixture diff: it is the
// contract change the Go Guardian has to follow.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PINNED_ACTION_KEYS } from '../src/guardian/action-keys.js';
import { PINNED_RELEASE_KEYS } from '../src/guardian/release-keys.js';
import { build, FIXTURES, FIXTURES_DIR, serialize, type FixtureFile } from './contract/index.js';

const WRITE = process.env['GUARDIAN_CONTRACT_WRITE'] === '1';
const fileOf = (name: string) => path.join(FIXTURES_DIR, `${name}.json`);
const read = (name: string) => JSON.parse(readFileSync(fileOf(name), 'utf8')) as FixtureFile;

describe('guardian contract fixtures', () => {
  for (const f of FIXTURES) {
    const skip = !!f.windowsOnly && process.platform !== 'win32';
    describe.skipIf(skip)(f.name, () => {
      it('the file matches what the TypeScript Guardian computes now', async () => {
        const built = await build(f);
        if (WRITE) {
          mkdirSync(FIXTURES_DIR, { recursive: true });
          writeFileSync(fileOf(f.name), serialize(built), 'utf8');
        }
        expect(existsSync(fileOf(f.name)), `${fileOf(f.name)} missing: regenerate`).toBe(true);
        expect(read(f.name)).toEqual(built);
      });

      it('every case replays from the file alone (as a port would)', async () => {
        const file = read(f.name);
        expect(file.cases.length).toBeGreaterThan(0);
        for (const c of file.cases)
          expect(
            JSON.parse(JSON.stringify((await f.evaluate(c.input, file.context)) ?? null)),
            c.name,
          ).toEqual(c.expect);
      });

      it('holds no production key and no private key material', () => {
        const text = readFileSync(fileOf(f.name), 'utf8');
        for (const k of [...Object.values(PINNED_ACTION_KEYS), ...Object.values(PINNED_RELEASE_KEYS)])
          expect(text).not.toContain(k);
        // An Ed25519 PKCS#8 private key (DER, base64) starts with this.
        expect(text).not.toContain('MC4CAQAwBQYDK2VwBCIEI');
      });
    });
  }

  it('no stray fixture files', async () => {
    const { readdirSync } = await import('node:fs');
    const names = new Set(FIXTURES.map((f) => `${f.name}.json`));
    expect(readdirSync(FIXTURES_DIR).filter((n) => n.endsWith('.json') && !names.has(n))).toEqual([]);
  });
});
