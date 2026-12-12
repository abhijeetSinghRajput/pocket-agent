import type { Tool } from '@modelcontextprotocol/client';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameRetrying } from './atomic-rename.js';

/** Tools kept per connection; a server with more is cut (the app shows at most 300). */
const MAX_TOOLS = 300;

/**
 * The last tool list of each connection, saved between runs of the PC agent so the app can show a connection's
 * tools before it is used again (a local server starts only when first used). Display only: calls, policies and
 * tool fingerprints always use a list fetched from the server in this run. Holds tool names, descriptions and
 * schemas — never secrets or results.
 */
export class ToolCache {
  private data: Map<string, Tool[]> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(
    readonly file: string,
    private readonly log?: (level: 'info' | 'warn', msg: string) => void,
  ) {}

  async load(): Promise<Map<string, Tool[]>> {
    if (this.data) return this.data;
    const data = new Map<string, Tool[]>();
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as { tools?: Record<string, unknown> };
      for (const [id, list] of Object.entries(raw.tools ?? {})) {
        if (!Array.isArray(list)) continue;
        const tools = list.filter(
          (t): t is Tool =>
            typeof t === 'object' && t !== null && typeof (t as { name?: unknown }).name === 'string',
        );
        if (tools.length) data.set(id, tools.slice(0, MAX_TOOLS));
      }
    } catch {
      // missing or unreadable: start empty (it is only a cache)
    }
    this.data ??= data;
    return this.data;
  }

  set(id: string, tools: Tool[]): void {
    void this.load().then((d) => {
      d.set(id, tools.slice(0, MAX_TOOLS));
      this.save();
    });
  }

  /** Forgets removed connections. */
  keepOnly(ids: Set<string>): void {
    if (!this.data) return;
    let changed = false;
    for (const id of this.data.keys()) {
      if (ids.has(id)) continue;
      this.data.delete(id);
      changed = true;
    }
    if (changed) this.save();
  }

  /** Resolves once pending writes are on disk. */
  flush(): Promise<void> {
    return this.writing;
  }

  private save(): void {
    if (this.dirty) return;
    this.dirty = true;
    // One write at a time; changes made meanwhile go in the next one.
    this.writing = this.writing.then(async () => {
      this.dirty = false;
      const body = JSON.stringify({ version: 1, tools: Object.fromEntries(this.data ?? []) });
      const tmp = `${this.file}.${process.pid}.tmp`;
      try {
        await mkdir(path.dirname(this.file), { recursive: true });
        await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
        await renameRetrying(tmp, this.file);
      } catch (err) {
        this.log?.('warn', `could not save the tool list cache: ${(err as Error).message}`);
      }
    });
  }
}
