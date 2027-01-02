#!/usr/bin/env node
// Verifies that a test variant made by scripts/e2e.mjs (makeVariant) is the base package with only
// the intended change, by content, not by text filtering:
//   newer:  only package/package.json differs, and in it only "version" (= base patch + 1, -p0test)
//   broken: as newer (patch + 2, -broken), plus package/dist/cli.js = the exit-1 stub
// Every other file must be byte-identical (SHA-256), the file lists equal. Pure Node (zlib + a tar
// reader): no tar executable, no Windows / Unix path conversion.
//
//   node scripts/verify-variant.mjs --base <base.tgz> --variant <variant.tgz> --kind newer|broken [--json <out>]
// Exit 0 when it holds; 1 with the reasons otherwise; 2 for bad arguments or unreadable packages.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

export const BROKEN_CLI = '#!/usr/bin/env node\nprocess.exit(1);\n';

/** The files in a .tgz: path → contents. Handles ustar prefixes and pax path records. */
export function readTgz(file) {
  const buf = gunzipSync(readFileSync(file));
  const files = new Map();
  let off = 0;
  let paxPath = null;
  const str = (b) => b.toString('utf8').replace(/\0[\s\S]*$/, '');
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(str(h.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(h.subarray(345, 500));
    const name = str(h.subarray(0, 100));
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = m ? m[1] : null;
      continue;
    }
    if (type === 'g' || type === '5') continue; // global header, directory
    if (type !== '0' && type !== '\0' && type !== '7') throw new Error(`unexpected tar entry type "${type}" in ${file}`);
    const p = paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = null;
    if (files.has(p)) throw new Error(`duplicate entry ${p} in ${file}`);
    files.set(p, Buffer.from(body));
  }
  if (!files.size) throw new Error(`no files in ${file}`);
  return files;
}

/** The version makeVariant gives a variant of `base`. */
export function variantVersion(base, kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(base);
  if (!m) throw new Error(`cannot bump version "${base}"`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + (kind === 'newer' ? 1 : 2)}-${kind === 'newer' ? 'p0test' : 'broken'}`;
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** The comparison: { ok, problems[], ... } (pure: takes the two file maps). */
export function compareVariant(base, variant, kind) {
  const problems = [];
  const allowed = new Set(['package/package.json', ...(kind === 'broken' ? ['package/dist/cli.js'] : [])]);
  const onlyBase = [...base.keys()].filter((p) => !variant.has(p)).sort();
  const onlyVariant = [...variant.keys()].filter((p) => !base.has(p)).sort();
  if (onlyBase.length) problems.push(`missing from the variant: ${onlyBase.join(', ')}`);
  if (onlyVariant.length) problems.push(`only in the variant: ${onlyVariant.join(', ')}`);
  const differing = [...base.keys()].filter((p) => variant.has(p) && sha(base.get(p)) !== sha(variant.get(p))).sort();
  const unexpected = differing.filter((p) => !allowed.has(p));
  if (unexpected.length) problems.push(`files that must be identical differ: ${unexpected.join(', ')}`);

  let baseVersion = null;
  let variantVersionFound = null;
  const bj = base.get('package/package.json');
  const vj = variant.get('package/package.json');
  if (!bj || !vj) problems.push('package/package.json missing');
  else {
    let b;
    let v;
    try {
      b = JSON.parse(bj.toString('utf8'));
      v = JSON.parse(vj.toString('utf8'));
    } catch (e) {
      problems.push(`package.json does not parse: ${e.message}`);
    }
    if (b && v) {
      baseVersion = b.version;
      variantVersionFound = v.version;
      const want = variantVersion(b.version, kind);
      if (v.version !== want) problems.push(`variant version ${v.version}, expected ${want}`);
      const { version: _b, ...bRest } = b;
      const { version: _v, ...vRest } = v;
      if (!isDeepStrictEqual(bRest, vRest)) {
        const keys = [...new Set([...Object.keys(bRest), ...Object.keys(vRest)])].filter(
          (k) => !isDeepStrictEqual(bRest[k], vRest[k]),
        );
        problems.push(`package.json differs beyond "version": ${keys.join(', ')}`);
      }
    }
  }
  if (kind === 'broken') {
    const cli = variant.get('package/dist/cli.js');
    if (!cli || cli.toString('utf8') !== BROKEN_CLI) problems.push('dist/cli.js is not the exit-1 stub');
    if (!differing.includes('package/dist/cli.js')) problems.push('dist/cli.js is unchanged');
  }
  return {
    ok: problems.length === 0,
    kind,
    files: base.size,
    identical: base.size - differing.length - onlyBase.length,
    differing,
    baseVersion,
    variantVersion: variantVersionFound,
    problems,
  };
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const arg = (n) => {
    const i = process.argv.indexOf(`--${n}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const [baseFile, variantFile, kind, out] = [arg('base'), arg('variant'), arg('kind'), arg('json')];
  if (!baseFile || !variantFile || (kind !== 'newer' && kind !== 'broken')) {
    console.error('usage: verify-variant.mjs --base <tgz> --variant <tgz> --kind newer|broken [--json <out>]');
    process.exit(2);
  }
  let r;
  try {
    r = { base: baseFile, variant: variantFile, ...compareVariant(readTgz(baseFile), readTgz(variantFile), kind) };
  } catch (e) {
    console.error(`cannot compare: ${e.message}`);
    process.exit(2);
  }
  if (out) writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`);
  console.log(
    r.ok
      ? `${kind} variant OK: ${r.identical}/${r.files} files identical; differs only in ${r.differing.join(', ')}; version ${r.baseVersion} -> ${r.variantVersion}`
      : `${kind} variant NOT OK:\n  ${r.problems.join('\n  ')}`,
  );
  process.exit(r.ok ? 0 : 1);
}
