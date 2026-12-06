import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IntegrationConfig, IntegrationsFile, type IntegrationInput, type ToolPolicy } from './config.js';
import { assertPolicyAllowed, type ToolInfo } from './policy.js';

/**
 * `integrations.json` in the agent's state directory: the integrations on this PC, without
 * secrets. Edited by the CLI (and, later, commands from the app); the running agent reloads it.
 */
export class IntegrationStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string) {}

  static inHome(home: string): IntegrationStore {
    return new IntegrationStore(path.join(home, 'integrations.json'));
  }

  async list(): Promise<IntegrationConfig[]> {
    const raw = await readFile(this.file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (raw === null) return [];
    const parsed = IntegrationsFile.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      throw new Error(
        `integrations.json is not valid: ${parsed.error.issues[0]?.message ?? 'unknown error'}`,
      );
    }
    return parsed.data.integrations;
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
    return this.change((all) => {
      const config = IntegrationConfig.parse(input);
      if (all.some((i) => i.id === config.id))
        throw new Error(`An integration "${config.id}" already exists`);
      all.push(config);
      return config;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.change((all) => {
      const at = all.findIndex((i) => i.id === id);
      if (at < 0) return false;
      all.splice(at, 1);
      return true;
    });
  }

  /** Changes one integration; the result is validated again as a whole. */
  update(id: string, change: (c: IntegrationConfig) => void): Promise<IntegrationConfig> {
    return this.change((all) => {
      const at = all.findIndex((i) => i.id === id);
      if (at < 0) throw new Error(`No integration "${id}" on this PC`);
      const next = structuredClone(all[at]!);
      change(next);
      if (next.id !== id) throw new Error('an integration id cannot change');
      all[at] = IntegrationConfig.parse(next);
      return all[at]!;
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<IntegrationConfig> {
    return this.update(id, (c) => {
      c.enabled = enabled;
    });
  }

  /** Sets one tool's policy. `allow` on a sensitive tool is refused. */
  setToolPolicy(id: string, tool: ToolInfo, policy: ToolPolicy): Promise<IntegrationConfig> {
    return this.update(id, (c) => {
      assertPolicyAllowed(c, tool, policy);
      c.tools[tool.name] = policy;
    });
  }

  private change<T>(fn: (all: IntegrationConfig[]) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const all = await this.list();
      const result = fn(all);
      await this.write(all);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(all: IntegrationConfig[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, integrations: all }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmp, this.file);
  }
}
