import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error: plain .mjs script, no type declarations
import { BROKEN_CLI, compareVariant, readTgz, variantVersion } from '../scripts/verify-variant.mjs';

// scripts/verify-variant.mjs decides whether the package a rehearsal deploys is the validated one
// with only the intended change. These are the rules, on small packages made here.

type Files = Record<string, string>;
const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-verify-variant-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A .tgz like npm pack's: ustar entries, a pax header for a path over 100 characters. */
function tgz(name: string, files: Files): string {
  const blocks: Buffer[] = [];
  const header = (p: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(p.slice(0, 100), 0);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write(type, 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return h;
  };
  const body = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const [p, text] of Object.entries(files)) {
    if (p.length > 100) {
      const rec = ` path=${p}\n`;
      let len = rec.length + 2;
      while (`${len}${rec}`.length !== len) len = `${len}${rec}`.length;
      const pax = Buffer.from(`${len}${rec}`);
      blocks.push(header('PaxHeader', pax.length, 'x'), body(pax));
    }
    const b = Buffer.from(text);
    blocks.push(header(p, b.length, '0'), body(b));
  }
  blocks.push(Buffer.alloc(1024));
  const file = path.join(dir, `${name}.tgz`);
  writeFileSync(file, gzipSync(Buffer.concat(blocks)));
  return file;
}

const LONG = `package/dist/${'x'.repeat(120)}.js`;
const pkg = (version: string, extra: object = {}) =>
  JSON.stringify({ name: '@mrcodium/pocket-agent', version, bin: { 'pocket-agent': 'dist/cli.js' }, dependencies: { ws: '8.0.0' }, ...extra }, null, 2);
const BASE: Files = {
  'package/package.json': pkg('3.18.4-beta.go.2'),
  'package/dist/cli.js': 'console.log("agent")\n',
  'package/dist/supervisor.js': 'supervisor\n',
  [LONG]: 'long path\n',
};
const base = readTgz(tgz('base', BASE));
const check = (name: string, files: Files, kind: 'newer' | 'broken') => compareVariant(base, readTgz(tgz(name, files)), kind);

describe('verify-variant', () => {
  it('reads long paths from pax headers', () => {
    expect([...base.keys()]).toContain(LONG);
  });

  it('the version rule is makeVariant\'s', () => {
    expect(variantVersion('3.18.4-beta.go.2', 'newer')).toBe('3.18.5-p0test');
    expect(variantVersion('3.18.4-beta.go.2', 'broken')).toBe('3.18.6-broken');
  });

  it('accepts a newer variant that changes only the version', () => {
    const r = check('newer-ok', { ...BASE, 'package/package.json': pkg('3.18.5-p0test') }, 'newer');
    expect(r.problems).toEqual([]);
    expect(r.differing).toEqual(['package/package.json']);
  });

  it('accepts a broken variant: version plus the exit-1 cli.js', () => {
    const r = check('broken-ok', { ...BASE, 'package/package.json': pkg('3.18.6-broken'), 'package/dist/cli.js': BROKEN_CLI }, 'broken');
    expect(r.problems).toEqual([]);
  });

  it('refuses any other package.json change, also with the right version', () => {
    const extraKey = check('extra-key', { ...BASE, 'package/package.json': pkg('3.18.5-p0test', { scripts: { x: 'y' } }) }, 'newer');
    expect(extraKey.ok).toBe(false);
    expect(extraKey.problems.join()).toMatch(/beyond "version": scripts/);
    const dep = check('dep', { ...BASE, 'package/package.json': pkg('3.18.5-p0test', { dependencies: { ws: '8.0.1' } }) }, 'newer');
    expect(dep.problems.join()).toMatch(/beyond "version": dependencies/);
  });

  it('refuses a wrong version', () => {
    expect(check('same-version', { ...BASE }, 'newer').problems.join()).toMatch(/expected 3.18.5-p0test/);
    expect(check('v-broken', { ...BASE, 'package/package.json': pkg('3.18.6-broken') }, 'newer').ok).toBe(false);
  });

  it('refuses a changed, missing or extra file', () => {
    const v = pkg('3.18.5-p0test');
    expect(check('code', { ...BASE, 'package/package.json': v, 'package/dist/supervisor.js': 'other\n' }, 'newer').problems.join()).toMatch(
      /must be identical differ: package\/dist\/supervisor.js/,
    );
    const { [LONG]: _gone, ...missing } = BASE;
    expect(check('missing', { ...missing, 'package/package.json': v }, 'newer').problems.join()).toMatch(/missing from the variant/);
    expect(check('extra', { ...BASE, 'package/package.json': v, 'package/dist/new.js': 'x' }, 'newer').problems.join()).toMatch(/only in the variant/);
  });

  it('a broken variant must really have the stub', () => {
    const r = check('broken-no-stub', { ...BASE, 'package/package.json': pkg('3.18.6-broken') }, 'broken');
    expect(r.problems).toEqual(expect.arrayContaining(['dist/cli.js is not the exit-1 stub', 'dist/cli.js is unchanged']));
  });
});
