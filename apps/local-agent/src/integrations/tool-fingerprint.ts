import { createHash } from 'node:crypto';
import { asksByDefault } from './policy.js';
import type { Tool } from '@modelcontextprotocol/client';
import type { IntegrationConfig } from './config.js';

/**
 * Tool-definition fingerprints (docs/mcp-integrations-ui-plan.md §9.4). A server can change what a
 * tool says it does — its description, its input — after the owner has allowed it ("rug pull").
 * Any change to a known tool resets it to Ask: Allow becomes Ask, Off stays Off (a reset never
 * widens access), and it is marked "changed" until the owner sets it again.
 */

/** RFC 8785 (JCS) canonical JSON: object keys sorted by UTF-16 code units, ES number formatting. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value))
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 (hex) of the canonical `{ name, title, description, inputSchema, outputSchema, annotations }`. */
export function toolFingerprint(tool: Pick<Tool, 'name'> & Partial<Tool>): string {
  const subject = {
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? null,
  };
  return createHash('sha256').update(canonicalJson(subject), 'utf8').digest('hex');
}

export interface Reconciled {
  /** True when anything was recorded or reset (the config must be saved). */
  dirty: boolean;
  /** Tools whose definition changed in this listing. */
  changed: string[];
}

/**
 * Compares a fresh tool list with the recorded fingerprints and updates `config` in place:
 * new tools are recorded (their default policy applies), changed tools are reset to Ask (Off stays
 * Off) and marked, removed tools are forgotten (an Allow is dropped with them).
 */
export function reconcileTools(config: IntegrationConfig, tools: Tool[]): Reconciled {
  let dirty = false;
  const changed: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    seen.add(tool.name);
    const fp = toolFingerprint(tool);
    const known = config.fingerprints[tool.name];
    if (!known) {
      config.fingerprints[tool.name] = fp;
      dirty = true;
      continue;
    }
    if (known === fp) continue;
    config.fingerprints[tool.name] = fp;
    if (config.tools[tool.name] !== 'off') config.tools[tool.name] = 'ask';
    if (!config.changedTools.includes(tool.name)) config.changedTools.push(tool.name);
    changed.push(tool.name);
    dirty = true;
  }
  // Ask by default (connections from 3.7.0 on): every tool without a setting gets an explicit Ask, so the choice
  // survives a downgrade (an older agent respects explicit settings, not the marker).
  if (asksByDefault(config)) {
    for (const name of seen) {
      if (config.tools[name] !== undefined) continue;
      config.tools[name] = 'ask';
      dirty = true;
    }
  }
  for (const name of Object.keys(config.fingerprints)) {
    if (seen.has(name)) continue;
    delete config.fingerprints[name];
    config.changedTools = config.changedTools.filter((t) => t !== name);
    // A tool that comes back must be allowed again; Off is kept (it never widens access).
    if (config.tools[name] === 'allow') delete config.tools[name];
    dirty = true;
  }
  return { dirty, changed };
}
