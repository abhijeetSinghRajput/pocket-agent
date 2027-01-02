#!/usr/bin/env node
/**
 * Publishes the PC app (apps/local-agent/npm, built by `pnpm pack:npm`) to npm, approved through
 * npm's web link, from a phone if need be.
 *
 * Why not `npm publish`: npm 11+ masks the approval link in its output and its log (`***`) and,
 * without a terminal, exits with EOTP instead of waiting. This uses npm's own bundled libraries
 * (its config, libnpmpublish, npm-registry-fetch) the way `npm publish --auth-type=web` does, but
 * writes the link out: open it, approve, and the publish goes on by itself.
 *
 *   node apps/local-agent/scripts/publish-npm.mjs [--link-file <path>]
 *
 * Needs `npm login` done once on this PC. Nothing here reads or prints the npm token: npm's config
 * loader passes it to npm's fetch, as for any npm command.
 */
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, '..', 'npm');
const args = process.argv.slice(2);
const linkAt = args.indexOf('--link-file');
const linkFile = linkAt >= 0 ? args[linkAt + 1] : null;
// --tgz <file>: publish exactly this tested tarball (byte for byte) instead of packing again.
const tgzAt = args.indexOf('--tgz');
const givenTgz = tgzAt >= 0 ? path.resolve(args[tgzAt + 1]) : null;
// --tag <name>: the dist-tag (e.g. beta, so `latest` and ordinary updates are untouched).
const tagAt = args.indexOf('--tag');
const distTag = tagAt >= 0 ? args[tagAt + 1] : 'latest';
if (!/^[a-z][a-z0-9-]{0,30}$/.test(distTag)) throw new Error(`bad --tag ${distTag}`);

// npm's own copy of its libraries (the versions its `publish` uses).
const npmRoot = path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'npm');
const req = createRequire(path.join(npmRoot, 'package.json'));
const Config = req('@npmcli/config');
const { definitions, flatten, shorthands, nerfDarts } = req('@npmcli/config/lib/definitions');
const { publish } = req('libnpmpublish');
const fetch = req('npm-registry-fetch');

const APPROVE_FOR_MS = 10 * 60_000;

const out = mkdtempSync(path.join(os.tmpdir(), 'pa-npm-'));
let manifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
try {
  let data;
  if (givenTgz) {
    data = readFileSync(givenTgz);
    // The manifest comes from inside that very tarball.
    execSync(`tar --force-local -xzf "${givenTgz}" -C "${out}" package/package.json`, { stdio: 'ignore' });
    manifest = JSON.parse(readFileSync(path.join(out, 'package', 'package.json'), 'utf8'));
    const { createHash } = await import('node:crypto');
    console.log(
      `tarball ${path.basename(givenTgz)}: sha256 ${createHash('sha256').update(data).digest('hex')}, sha512-${createHash('sha512').update(data).digest('base64')}`,
    );
  } else {
    execSync(`npm pack --pack-destination "${out}"`, { cwd: pkgDir, stdio: 'ignore' });
    const tgz = readdirSync(out).find((f) => f.endsWith('.tgz'));
    if (!tgz) throw new Error('npm pack made no tarball');
    data = readFileSync(path.join(out, tgz));
  }
  console.log(`publishing ${manifest.name}@${manifest.version} with tag "${distTag}"`);

  const conf = new Config({ npmPath: npmRoot, definitions, flatten, shorthands, nerfDarts });
  await conf.load();
  // Both are needed for the registry to answer EOTP with an approval link instead of a bare error.
  const opts = {
    ...conf.flat,
    access: 'public',
    authType: 'web',
    npmCommand: 'publish',
    defaultTag: distTag,
  };

  try {
    await publish(manifest, data, opts);
  } catch (err) {
    if (err.code !== 'EOTP' || !err.body?.authUrl || !err.body?.doneUrl) throw err;
    if (linkFile) writeFileSync(linkFile, err.body.authUrl);
    console.log(`Approve the publish of ${manifest.name}@${manifest.version}:\n${err.body.authUrl}`);
    const otp = await approved(err.body.doneUrl, opts);
    await publish(manifest, data, { ...opts, otp });
  }
  console.log(
    `Published ${manifest.name}@${manifest.version} as "${distTag}" (npm can take a few minutes to list it).`,
  );
} catch (err) {
  console.error(`Not published: ${err.code ? `${err.code} ` : ''}${err.message}`);
  process.exitCode = 1;
} finally {
  rmSync(out, { recursive: true, force: true });
  if (linkFile) rmSync(linkFile, { force: true });
}

/** Waits for the link to be approved; npm then hands over a one-time token to publish with. */
async function approved(doneUrl, opts) {
  const until = Date.now() + APPROVE_FOR_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 3000));
    const res = await fetch(doneUrl, { ...opts, method: 'GET' }).catch(() => null);
    if (res?.status === 200) return (await res.json()).token;
  }
  throw new Error('the link was not approved within 10 minutes');
}
