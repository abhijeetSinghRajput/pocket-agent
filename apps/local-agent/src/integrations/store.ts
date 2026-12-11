import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IntegrationConfig, IntegrationsFile, type IntegrationInput, type ToolPolicy } from './config.js';
import { newConnectionId, providerFor } from './accounts.js';
import { assertPolicyAllowed, NEW_TOOLS_ASK, type ToolInfo } from './policy.js';
import { renameRetrying } from './atomic-rename.js';

/**
 * `integrations.json` in the agent's state directory: the integrations on this PC, without
 * secrets, plus a `revision` that increases with every change (plan §9.6) and the owner's
 * phone-changes switch. Edited by the CLI and by requests from the app; every write in this
 * process goes through one queue, so a read-check-write is never interleaved with another.
 */
export class IntegrationStore {
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Called after every write, inside the write queue (Milestone 7: the rollback backup). A failure is reported
   * through `onAfterWriteError` and never undoes or fails the write itself.
   */
  afterWrite: ((file: IntegrationsFile) => Promise<void>) | null = null;
  onAfterWriteError: ((err: Error) => void) | null = null;

  constructor(readonly file: string) {}

  static inHome(home: string): IntegrationStore {
    return new IntegrationStore(path.join(home, 'integrations.json'));
  }

  /** The whole file (an empty one when it doesn't exist yet). */
  async read(): Promise<IntegrationsFile> {
    const raw = await readFile(this.file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (raw === null) return IntegrationsFile.parse({});
    const parsed = IntegrationsFile.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(
        `integrations.json is not valid: ${parsed.error.issues[0]?.message ?? 'unknown error'}`,
      );
    }
    return parsed.data;
  }

  async list(): Promise<IntegrationConfig[]> {
    return (await this.read()).integrations;
  }

  async revision(): Promise<number> {
    return (await this.read()).revision;
  }

  async get(id: string): Promise<IntegrationConfig | undefined> {
    return (await this.list()).find((i) => i.id === id);
  }

  async require(id: string): Promise<IntegrationConfig> {
    const found = await this.get(id);
    if (!found) throw new Error(`No integration "${id}" on this PC (see: pocket-agent mcp list)`);
    return found;
  }

  /** Adds a new integration; refuses an id that exists. */
  add(input: IntegrationInput): Promise<IntegrationConfig> {
    return this.change((file) => {
      const config = IntegrationConfig.parse(input);
      if (file.integrations.some((i) => i.id === config.id))
        throw new Error(`An integration "${config.id}" already exists`);
      // A handle is never handed out twice (Milestone 7 §3.1), and every new record gets its connection id.
      if (file.retired.handles.includes(config.id))
        throw new Error(`The name "${config.id}" was used before on this PC; choose another`);
      config.connectionId ??= newConnectionId(file);
      config.provider ??= providerFor(config);
      config.connectionRevision ??= 0;
      // Milestone 9.1: a new connection's tools start at Ask (existing ones never get this; see NEW_TOOLS_ASK).
      config.tools[NEW_TOOLS_ASK] ??= 'ask';
      file.integrations.push(config);
      return config;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.change((file) => {
      const at = file.integrations.findIndex((i) => i.id === id);
      if (at < 0) return false;
      file.integrations.splice(at, 1);
      return true;
    });
  }

  /** Changes one integration; the result is validated again as a whole. */
  update(id: string, change: (c: IntegrationConfig) => void): Promise<IntegrationConfig> {
    return this.change((file) => {
      const at = file.integrations.findIndex((i) => i.id === id);
      if (at < 0) throw new Error(`No integration "${id}" on this PC`);
      const prev = file.integrations[at]!;
      const next = structuredClone(prev);
      change(next);
      if (next.id !== id) throw new Error('an integration id cannot change');
      // A connection id never changes here (only the accounts layer's reconciliation replaces one, §9.5).
      if (prev.connectionId && next.connectionId !== prev.connectionId)
        throw new Error('a connection id cannot change');
      next.connectionRevision = (prev.connectionRevision ?? 0) + 1;
      file.integrations[at] = IntegrationConfig.parse(next);
      return file.integrations[at]!;
    });
  }

  /** Records that a connection changed outside this file (sign-in, secret): its revision goes up. */
  touch(id: string): Promise<IntegrationConfig> {
    return this.update(id, () => undefined);
  }

  setEnabled(id: string, enabled: boolean): Promise<IntegrationConfig> {
    return this.update(id, (c) => {
      c.enabled = enabled;
    });
  }

  /** Sets one tool's policy. `allow` on a sensitive tool is refused. Clears its "changed" mark. */
  setToolPolicy(
    id: string,
    tool: ToolInfo,
    policy: ToolPolicy,
    fingerprint?: string,
  ): Promise<IntegrationConfig> {
    return this.update(id, (c) => {
      assertPolicyAllowed(c, tool, policy);
      c.tools[tool.name] = policy;
      if (fingerprint) c.fingerprints[tool.name] = fingerprint;
      c.changedTools = c.changedTools.filter((t) => t !== tool.name);
    });
  }

  setPhoneChanges(on: boolean): Promise<void> {
    return this.change((file) => {
      file.phoneChanges = on;
    });
  }

  /**
   * Runs `fn` on the current file and writes the result with `revision + 1`, atomically with
   * respect to every other change in this process. `fn` may throw to change nothing.
   */
  transact<T>(
    fn: (file: IntegrationsFile) => T | Promise<T>,
    opts: { write?: (result: T) => boolean } = {},
  ): Promise<T> {
    return this.change(fn, opts);
  }

  /**
   * As `transact`, but all-or-nothing including the Milestone 7 backup (used by conversion, M8.2): if the backup
   * can't be written, the previous file is put back byte for byte, the backup is re-written for it (best effort),
   * and the error is thrown. `fn` may throw to change nothing.
   */
  transactStrict<T>(fn: (file: IntegrationsFile) => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const previousText = await readFile(this.file, 'utf8').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      const previous = await this.read();
      const file = await this.read();
      const result = await fn(file);
      file.revision += 1;
      await this.write(file);
      if (this.afterWrite) {
        try {
          await this.afterWrite(IntegrationsFile.parse(file));
        } catch (err) {
          if (previousText !== null) await this.writeText(previousText);
          await this.afterWrite(previous).catch((e: Error) => this.onAfterWriteError?.(e));
          throw err;
        }
      }
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private change<T>(
    fn: (file: IntegrationsFile) => T | Promise<T>,
    opts: { write?: (result: T) => boolean } = {},
  ): Promise<T> {
    const run = this.queue.then(async () => {
      const file = await this.read();
      const result = await fn(file);
      if (opts.write?.(result) === false) return result;
      file.revision += 1;
      await this.write(file);
      if (this.afterWrite) {
        await this.afterWrite(IntegrationsFile.parse(file)).catch((err: Error) =>
          this.onAfterWriteError?.(err),
        );
      }
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(file: IntegrationsFile): Promise<void> {
    await this.writeText(`${JSON.stringify(IntegrationsFile.parse(file), null, 2)}\n`);
  }

  /** Writes the file's exact text atomically (a temporary file, then a rename). */
  private async writeText(text: string): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
    await renameRetrying(tmp, this.file);
  }
}
