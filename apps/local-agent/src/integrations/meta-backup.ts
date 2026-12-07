import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { renameRetrying } from './atomic-rename.js';

/**
 * The rollback backup of account metadata (docs/mcp-integrations-m7-multi-account-plan.md §9.5).
 *
 * PC agent 3.3.x drops fields it doesn't know (connection ids, labels, defaults) when it rewrites
 * `integrations.json`. 3.4.0 therefore keeps a copy in two slot files that 3.3.x never touches:
 *
 * - **Atomic:** a slot is written to a temp file, flushed to disk, renamed over the **older** slot, and the
 *   directory flushed. The newest valid slot is never the one being replaced, so a crash at any point leaves at
 *   least one complete, valid slot.
 * - **Integrity-checked:** each slot carries `mac = HMAC-SHA256(metaKey, canonical JSON of the rest)`; `metaKey`
 *   lives in the DPAPI-protected identities file. A slot that doesn't parse, has an unknown format or a wrong MAC
 *   (tampered, corrupted, from another PC or Windows user) is ignored.
 *
 * Only metadata is kept here. Credentials stay keyed by handle in the vault in every version, so restoring this
 * can never move a token to another connection.
 */

export const SlotEntry = z.object({
  handle: z.string().max(32),
  connectionId: z.string(),
  provider: z.string(),
  label: z.string().max(40).nullable(),
  /** The record's own createdAt: record continuity. */
  createdAt: z.string(),
  setup: z
    .object({
      state: z.enum(['pending', 'complete']),
      createdAt: z.string(),
      expiresAt: z.string().nullable(),
    })
    .nullable(),
  /** HMAC of the credential when this was written: account continuity without the network. */
  credentialFingerprint: z.string().nullable(),
  /** HMAC of the verified account: account continuity after re-verification. */
  subjectKey: z.string().nullable(),
});
export type SlotEntry = z.infer<typeof SlotEntry>;

export const SlotBody = z.object({
  format: z.literal(1),
  generation: z.number().int().positive(),
  integrationsRevision: z.number().int().nonnegative(),
  writtenAt: z.string(),
  entries: z.array(SlotEntry).max(500),
  providers: z.record(
    z.string(),
    z.object({ defaultConnectionId: z.string().nullable(), writesAsk: z.boolean() }),
  ),
  defaultsRevision: z.number().int().nonnegative(),
  retired: z.object({ connectionIds: z.array(z.string()), handles: z.array(z.string()) }),
});
export type SlotBody = z.infer<typeof SlotBody>;

export type SlotName = 'a' | 'b';

/** Test hooks: a step throwing simulates a crash right there. */
export type WriteStep = 'temp-written' | 'temp-flushed' | 'renamed';

/** JSON with object keys sorted at every level (the signed bytes don't depend on key order). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as object)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const macOf = (key: Buffer, body: SlotBody) => createHmac('sha256', key).update(canonicalJson(body)).digest();

export class MetaBackup {
  constructor(
    private readonly dir: string,
    private readonly key: () => Promise<Buffer>,
    private readonly onStep?: (step: WriteStep, slot: SlotName) => void | Promise<void>,
  ) {}

  static inHome(home: string, key: () => Promise<Buffer>, onStep?: MetaBackup['onStep']): MetaBackup {
    return new MetaBackup(home, key, onStep);
  }

  file(slot: SlotName): string {
    return path.join(this.dir, `integration-meta.${slot}.json`);
  }

  /** One slot, if it is valid (parses, known format, MAC verifies); otherwise null. Never throws. */
  async readSlot(slot: SlotName): Promise<SlotBody | null> {
    try {
      const raw = JSON.parse(await readFile(this.file(slot), 'utf8')) as Record<string, unknown>;
      const { mac, ...rest } = raw;
      if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return null;
      const body = SlotBody.parse(rest);
      // The MAC covers exactly what was parsed: unknown extra fields make the slot invalid.
      if (canonicalJson(body) !== canonicalJson(rest)) return null;
      const expected = macOf(await this.key(), body);
      const given = Buffer.from(mac, 'hex');
      return given.length === expected.length && timingSafeEqual(given, expected) ? body : null;
    } catch {
      return null;
    }
  }

  /** Valid slots, newest generation first. */
  async valid(): Promise<Array<{ slot: SlotName; body: SlotBody }>> {
    const out: Array<{ slot: SlotName; body: SlotBody }> = [];
    for (const slot of ['a', 'b'] as const) {
      const body = await this.readSlot(slot);
      if (body) out.push({ slot, body });
    }
    return out.sort((x, y) => y.body.generation - x.body.generation);
  }

  async newest(): Promise<SlotBody | null> {
    return (await this.valid())[0]?.body ?? null;
  }

  /** Writes a new generation into the slot that doesn't hold the newest valid one. */
  async write(body: Omit<SlotBody, 'format' | 'generation'>): Promise<SlotBody> {
    const valid = await this.valid();
    const newest = valid[0];
    const target: SlotName = newest?.slot === 'a' ? 'b' : 'a';
    const full = SlotBody.parse({ ...body, format: 1, generation: (newest?.body.generation ?? 0) + 1 });
    const mac = macOf(await this.key(), full).toString('hex');
    const text = `${JSON.stringify({ ...full, mac }, null, 2)}\n`;
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file(target)}.${randomBytes(6).toString('hex')}.tmp`;
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await this.onStep?.('temp-written', target);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await this.onStep?.('temp-flushed', target);
      await renameRetrying(tmp, this.file(target));
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    await this.onStep?.('renamed', target);
    await syncDir(this.dir);
    return full;
  }

  async reset(): Promise<void> {
    for (const slot of ['a', 'b'] as const) await rm(this.file(slot), { force: true });
  }
}

/** Flushes a directory entry where the OS allows it (not on Windows, where rename is already durable enough). */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const fh = await open(dir, 'r').catch(() => null);
  if (!fh) return;
  await fh.sync().catch(() => undefined);
  await fh.close();
}
