import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Identifies an installed runtime package without reading all of it (its Claude Code binary alone
 * is hundreds of MB): its package.json, every file of its own code (dist/), and npm's record of the
 * dependencies it installed with their integrity hashes. Two folders with the same fingerprint run
 * the same code; a corrupt or half-written install has a different one (or none).
 */
export function packageFingerprint(pkgDir: string): string | null {
  try {
    const h = createHash('sha256');
    const add = (rel: string) => {
      const file = path.join(pkgDir, rel);
      h.update(`${rel}\0`);
      h.update(readFileSync(file));
      h.update('\0');
    };
    add('package.json');
    const dist = path.join(pkgDir, 'dist');
    const files = readdirSync(dist)
      .filter((f) => statSync(path.join(dist, f)).isFile())
      .sort();
    if (!files.includes('cli.js')) return null;
    for (const f of files) add(path.join('dist', f));
    const lock = path.join('node_modules', '.package-lock.json');
    if (existsSync(path.join(pkgDir, lock))) add(lock);
    return h.digest('hex');
  } catch {
    return null;
  }
}

/** The version in a package folder's package.json, or null when it can't be read. */
export function packageVersion(pkgDir: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { version?: unknown })
      .version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}
