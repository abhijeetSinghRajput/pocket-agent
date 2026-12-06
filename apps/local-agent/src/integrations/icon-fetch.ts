import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkIconBytes,
  chooseServerIcons,
  iconSourceKind,
  ICON_MAX_BYTES,
  type IconRef,
  type McpIcon,
} from '@pocket-agent/core';

/**
 * A server's own icons (`serverInfo.icons`, docs/mcp-integrations-m6-plan.md §3.4, §11): loaded only here on
 * the PC (https through the network guard, or an inline raster data: URI), checked byte by byte (real PNG /
 * WebP / JPEG, ≤ 128 KB, ≤ 1024 px, the declared type must match), stored by SHA-256 and sent to the server
 * once. Phones and browsers never contact the server's host for an icon. Never SVG.
 */

export type FetchFn = typeof fetch;

export class IconStore {
  constructor(readonly dir: string) {}

  static inHome(home: string): IconStore {
    return new IconStore(path.join(home, 'icons'));
  }

  private file(sha256: string) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('bad icon hash');
    return path.join(this.dir, `${sha256}.img`);
  }

  async get(sha256: string): Promise<Buffer | null> {
    return readFile(this.file(sha256)).catch(() => null);
  }

  async put(bytes: Uint8Array): Promise<string> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await mkdir(this.dir, { recursive: true });
    const target = this.file(sha256);
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, target);
    return sha256;
  }
}

async function load(src: string, fetchFn: FetchFn): Promise<Uint8Array | null> {
  const kind = iconSourceKind(src);
  if (kind === 'data') {
    const b64 = src.slice(src.indexOf(',') + 1);
    if (b64.length > Math.ceil((ICON_MAX_BYTES * 4) / 3) + 4) return null;
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  if (kind !== 'https') return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  try {
    const res = await fetchFn(src, {
      signal: ac.signal,
      headers: { accept: 'image/png, image/webp, image/jpeg' },
    });
    if (!res.ok || !res.body) return null;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > ICON_MAX_BYTES) return null;
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > ICON_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      parts.push(value);
    }
    return new Uint8Array(Buffer.concat(parts));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Icons per integration: collected after a connection reports `serverInfo.icons` (again only when that list
 * changes), skipped for registry connectors (they use the reviewed brand mark), uploaded once per hash per
 * server connection.
 */
export class IconTracker {
  private refs = new Map<string, { key: string; refs: IconRef[] }>();
  private inflight = new Set<string>();
  private uploaded = new Set<string>();

  constructor(
    private readonly store: IconStore,
    private readonly fetchFor: (id: string) => FetchFn,
    private readonly onReady: () => void,
    private readonly isBranded: (part: { template: string; url: string | null }) => boolean,
  ) {}

  refsFor(id: string): IconRef[] | undefined {
    return this.refs.get(id)?.refs;
  }

  /** Looks at the current connections and starts collecting where a server's icon list is new. */
  update(parts: { id: string; template: string; url: string | null; icons: McpIcon[] | undefined }[]): void {
    for (const p of parts) {
      if (!p.icons?.length || this.isBranded(p)) continue;
      const key = JSON.stringify(p.icons.map((i) => [i.src.slice(0, 200), i.mimeType, i.theme, i.sizes]));
      if (this.refs.get(p.id)?.key === key || this.inflight.has(p.id)) continue;
      this.inflight.add(p.id);
      void collectIcons(p.icons, this.fetchFor(p.id), this.store)
        .then((refs) => {
          this.refs.set(p.id, { key, refs });
          this.onReady();
        })
        .catch(() => undefined)
        .finally(() => this.inflight.delete(p.id));
    }
  }

  forget(id: string): void {
    this.refs.delete(id);
  }

  /** A new server connection: everything is uploaded again (the server keeps them, but may be new). */
  resetUploads(): void {
    this.uploaded.clear();
  }

  /** Icons not yet sent on this connection, with their bytes. */
  async toUpload(): Promise<{ sha256: string; mimeType: IconRef['mimeType']; data: string }[]> {
    const out: { sha256: string; mimeType: IconRef['mimeType']; data: string }[] = [];
    for (const { refs } of this.refs.values()) {
      for (const r of refs) {
        if (this.uploaded.has(r.sha256) || out.some((o) => o.sha256 === r.sha256)) continue;
        const bytes = await this.store.get(r.sha256);
        if (bytes) out.push({ sha256: r.sha256, mimeType: r.mimeType, data: bytes.toString('base64') });
      }
    }
    return out;
  }

  markUploaded(sha256: string): void {
    this.uploaded.add(sha256);
  }
}

/** Validated, stored icon refs for a server's advertised icons (an empty list when none pass). */
export async function collectIcons(
  icons: readonly McpIcon[] | undefined,
  fetchFn: FetchFn,
  store: IconStore,
): Promise<IconRef[]> {
  const out: IconRef[] = [];
  for (const icon of chooseServerIcons(icons)) {
    const bytes = await load(icon.src, fetchFn);
    if (!bytes) continue;
    const declared =
      icon.mimeType ??
      (iconSourceKind(icon.src) === 'data' ? /^data:([^;]+)/.exec(icon.src)?.[1] : undefined);
    const check = checkIconBytes(bytes, declared);
    if (!check.ok) continue;
    const sha256 = await store.put(bytes);
    out.push({
      sha256,
      mimeType: check.mimeType,
      size: bytes.length,
      ...(icon.theme ? { theme: icon.theme } : {}),
    });
  }
  return out;
}
