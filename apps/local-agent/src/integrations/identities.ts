import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { dpapiProtect, dpapiUnprotect } from '../secret-store.js';
import type { Protector } from './vault.js';
import { renameRetrying } from './atomic-rename.js';

/**
 * `integration-identities.vault` (Milestone 7, docs/mcp-integrations-m7-multi-account-plan.md §3.3, §9.5): the
 * keys of the multi-account layer and, per handle, the **verified** account behind each connection.
 *
 * A file of its own (DPAPI, own entropy) because PC agent 3.3.x rewrites `integrations.vault` and drops fields it
 * doesn't know; this file survives a rollback untouched. Raw account subjects (Google `sub`, GitHub user id, a
 * token) are never stored: only an HMAC with `identityKey`, so they can be compared but not read back.
 */

const ENTROPY = 'Pocket Agent-identities-v1';

export function identityProtector(platform: NodeJS.Platform = process.platform): Protector {
  if (platform === 'win32') {
    return { protect: (p) => dpapiProtect(p, ENTROPY), unprotect: (b) => dpapiUnprotect(b, ENTROPY) };
  }
  return { protect: async (p) => p, unprotect: async (b) => b };
}

/** How an account was verified (plan §4.3). */
export const IdentityScheme = z.enum(['oidc', 'github', 'registry', 'credential', 'folders', 'none']);
export type IdentityScheme = z.infer<typeof IdentityScheme>;

const Entry = z.object({
  /** The connection this was verified for (a handle can only ever belong to one). */
  connectionId: z.string(),
  provider: z.string(),
  scheme: IdentityScheme,
  /** HMAC(identityKey, provider | scheme | issuer | subject); null when nothing could be verified. */
  subjectKey: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** Shown only (email / login / workspace): never compared. */
  display: z.string().max(200).nullable(),
  profile: z
    .object({
      name: z.string().max(200).optional(),
      email: z.email().max(200).optional(),
      avatarUrl: z
        .url({ protocol: /^https$/ })
        .max(1000)
        .optional(),
    })
    .optional(),
  kind: z.enum(['email', 'login', 'workspace', 'folders', 'server', 'none']),
  /** The record's createdAt when this was written (record continuity after a rollback). */
  createdAt: z.string(),
  verifiedAt: z.string(),
});
export type IdentityEntry = z.infer<typeof Entry>;

const Data = z.object({
  version: z.literal(1).default(1),
  /** base64url, 32 bytes each. */
  metaKey: z.string(),
  identityKey: z.string(),
  entries: z.record(z.string(), Entry).default({}),
});
type Data = z.infer<typeof Data>;

export class IdentityUnreadableError extends Error {}

export class IdentityVault {
  private cache: { data: Data; mtimeMs: number; size: number } | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly file: string,
    private readonly protector: Protector = identityProtector(),
  ) {}

  static inHome(home: string, protector?: Protector): IdentityVault {
    return new IdentityVault(path.join(home, 'integration-identities.vault'), protector);
  }

  /** Whether the file exists (a missing file is created with fresh keys on first use). */
  async exists(): Promise<boolean> {
    return Boolean(await stat(this.file).catch(() => null));
  }

  /** Decrypted contents, created with new keys when there is no file. Unreadable → IdentityUnreadableError. */
  async read(): Promise<Data> {
    const st = await stat(this.file).catch(() => null);
    if (!st) {
      let created: Data | undefined;
      await this.update((d) => {
        created = d;
      });
      return structuredClone(created!);
    }
    if (this.cache && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size)
      return structuredClone(this.cache.data);
    try {
      const blob = (await readFile(this.file, 'utf8')).trim();
      const json = Buffer.from(await this.protector.unprotect(blob), 'base64').toString('utf8');
      const data = Data.parse(JSON.parse(json));
      this.cache = { data, mtimeMs: st.mtimeMs, size: st.size };
      return structuredClone(data);
    } catch {
      // Another Windows user, another PC, corrupted: never guess (plan §9.5 "failure handling").
      throw new IdentityUnreadableError('The integration identities file could not be read on this PC/user');
    }
  }

  /** Serialised read-change-write; creates the keys on first use. */
  update(change: (d: Data) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const st = await stat(this.file).catch(() => null);
      const data: Data = st
        ? await this.readExisting()
        : { version: 1, metaKey: rnd(), identityKey: rnd(), entries: {} };
      change(data);
      await this.write(Data.parse(data));
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async readExisting(): Promise<Data> {
    this.cache = null;
    const blob = (await readFile(this.file, 'utf8')).trim();
    try {
      const json = Buffer.from(await this.protector.unprotect(blob), 'base64').toString('utf8');
      return Data.parse(JSON.parse(json));
    } catch {
      throw new IdentityUnreadableError('The integration identities file could not be read on this PC/user');
    }
  }

  private async write(data: Data): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const blob = await this.protector.protect(Buffer.from(JSON.stringify(data), 'utf8').toString('base64'));
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, blob, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    await renameRetrying(tmp, this.file);
    const st = await stat(this.file);
    this.cache = { data: structuredClone(data), mtimeMs: st.mtimeMs, size: st.size };
  }

  async entry(handle: string): Promise<IdentityEntry | undefined> {
    return (await this.read()).entries[handle];
  }

  async entries(): Promise<Record<string, IdentityEntry>> {
    return (await this.read()).entries;
  }

  setEntry(handle: string, entry: IdentityEntry): Promise<void> {
    return this.update((d) => {
      d.entries[handle] = Entry.parse(entry);
    });
  }

  /** Puts one entry back exactly where it was (undoing a removal: M8.2 conversion's all-or-nothing rollback). */
  restoreEntry(handle: string, entry: IdentityEntry | undefined, index: number): Promise<void> {
    return this.update((d) => {
      const rest = Object.entries(d.entries).filter(([k]) => k !== handle);
      if (entry) rest.splice(Math.min(Math.max(index, 0), rest.length), 0, [handle, Entry.parse(entry)]);
      d.entries = Object.fromEntries(rest);
    });
  }

  removeEntry(handle: string): Promise<void> {
    return this.update((d) => {
      delete d.entries[handle];
    });
  }

  /** HMAC that identifies an account without storing it (plan §3.3). */
  async subjectKey(
    provider: string,
    scheme: IdentityScheme,
    issuer: string,
    subject: string,
  ): Promise<string> {
    const { identityKey } = await this.read();
    return hmac(identityKey, `${provider}\u0000${scheme}\u0000${issuer}\u0000${subject}`);
  }

  /** HMAC of a credential (the "same credential" fast path after a rollback, and the credential scheme). */
  async credentialFingerprint(material: string): Promise<string> {
    const { identityKey } = await this.read();
    return hmac(identityKey, `credential\u0000${material}`);
  }

  /** The key that signs the rollback backup slots. */
  async metaKey(): Promise<Buffer> {
    return Buffer.from((await this.read()).metaKey, 'base64url');
  }

  async reset(): Promise<void> {
    await rm(this.file, { force: true });
    this.cache = null;
  }
}

const rnd = () => randomBytes(32).toString('base64url');

export function hmac(keyB64url: string | Buffer, text: string): string {
  const key = typeof keyB64url === 'string' ? Buffer.from(keyB64url, 'base64url') : keyB64url;
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

/** Constant-time equality of two hex strings. */
export function sameHex(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
