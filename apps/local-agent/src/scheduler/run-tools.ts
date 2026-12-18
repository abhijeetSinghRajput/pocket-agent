import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isBlockedFolder } from '../folder-access.js';
import path from 'node:path';
import { RUN_COMMAND_OUTPUT_MAX, type IntegrationPreview, type RunPolicy } from '@pocket-agent/protocol';
import type { RunContext } from './runner.js';

/**
 * Gateway enforcement for workflow runs (plan §2.1). Every tool a scheduled agent can use is a
 * Pocket Agent MCP tool, and the decision is made here, from the run's frozen policy: what the agent
 * itself would auto-approve doesn't matter. Not listed means denied.
 */

export type RunDecision = 'allow' | 'ask' | 'deny';

/** `*` within a path segment, `**` across segments, `?` one character. Matched on `/` paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

/**
 * The run policy's decision for one tool (`pa_<server>.<tool>`), optionally for one relative path
 * (pa_workspace file tools). Exact rules beat `server.*` rules; a step's `tools` list narrows.
 */
export function runDecision(
  policy: RunPolicy,
  stepTools: string[] | undefined,
  ref: string,
  relPath?: string,
): RunDecision {
  const server = ref.split('.')[0]!;
  const wildcard = `${server}.*`;
  if (stepTools && !stepTools.includes(ref) && !stepTools.includes(wildcard)) return 'deny';
  const applies = (r: RunPolicy['tools'][number]) => {
    if (r.match === undefined) return true;
    if (relPath === undefined) return false;
    return globToRegExp(r.match).test(relPath.split(path.sep).join('/'));
  };
  const pick = (rules: RunPolicy['tools']) => {
    const hit = rules.filter(applies);
    if (!hit.length) return undefined;
    return hit.some((r) => r.decision === 'allow') ? 'allow' : 'ask';
  };
  return (
    pick(policy.tools.filter((r) => r.tool === ref)) ??
    pick(policy.tools.filter((r) => r.tool === wildcard)) ??
    'deny'
  );
}

/**
 * Whether the approved run policy allows exactly this tool (a rule naming it with `allow`, no path pattern) and
 * the step doesn't narrow it away. Wildcards don't count: the user approved this tool by name.
 */
export function explicitAllow(policy: RunPolicy, stepTools: string[] | undefined, ref: string): boolean {
  if (stepTools && !stepTools.includes(ref)) return false;
  return policy.tools.some((r) => r.tool === ref && r.decision === 'allow' && r.match === undefined);
}

/** Combines the PC's integration policy with the run's (the narrower one wins). */
export function combine(integration: 'allow' | 'ask' | 'off', run: RunDecision): RunDecision {
  if (integration === 'off' || run === 'deny') return 'deny';
  if (integration === 'ask' || run === 'ask') return 'ask';
  return 'allow';
}

/** Matches argv against a pattern: `*` one argument, a final `...` any remaining arguments. */
export function argvMatches(pattern: string[], argv: string[]): boolean {
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;
    if (p === '...' && i === pattern.length - 1) return true;
    if (i >= argv.length) return false;
    if (p !== '*' && p !== argv[i]) return false;
  }
  return pattern.length === argv.length;
}

export function commandDecision(policy: RunPolicy, argv: string[]): RunDecision {
  const hits = policy.commands.filter((c) => argvMatches(c.argv, argv));
  if (!hits.length) return 'deny';
  return hits.some((h) => h.decision === 'allow') ? 'allow' : 'ask';
}

// ───────────── Run registry: run tokens → run context ─────────────

export interface RunEntry {
  ctx: RunContext;
  /** Null: a workflow with no AI agent (only deterministic steps reach the gateway). */
  agentId: string | null;
  /** Integration ids this run's bridges may reach (from the policy). */
  integrations: Set<string>;
  title: string;
}

export class RunRegistry {
  private readonly runs = new Map<string, RunEntry>();

  register(entry: RunEntry): string {
    const token = randomBytes(24).toString('base64url');
    this.runs.set(token, entry);
    return token;
  }
  get(token: string): RunEntry | undefined {
    return this.runs.get(token);
  }
  release(token: string): void {
    this.runs.delete(token);
  }
  get size(): number {
    return this.runs.size;
  }
}

/** Integration ids a policy names (pa_<id>.<tool>), without Pocket Agent's own servers. */
export function policyIntegrations(policy: RunPolicy): Set<string> {
  const out = new Set<string>();
  for (const r of policy.tools) {
    const server = r.tool.split('.')[0]!;
    if (server !== 'pa_workspace' && server !== 'pa_workflow') out.add(server.slice(3));
  }
  return out;
}

// ───────────── Tool results ─────────────

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}
const text = (t: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError } : {}),
});

export interface Asker {
  (
    entry: RunEntry,
    /** `preview`: a sensitive tool's approval preview (shown on the phone, never stored on the PC). */
    req: { tool: string; message: string; preview?: IntegrationPreview },
  ): Promise<'allow' | 'deny' | 'timeout'>;
}

/** Asks (when needed) and records the call in the run journal. */
async function gate(
  entry: RunEntry,
  ask: Asker,
  ref: string,
  decision: RunDecision,
  mutating: boolean,
  what: string,
): Promise<ToolResult | null> {
  if (decision === 'deny') {
    entry.ctx.recordCall({ tool: ref, mutating, decision: 'deny', ran: false, detail: what });
    return text(
      `Not allowed by this workflow's approved policy: ${ref}${what ? ` (${what})` : ''}. Don't retry it.`,
      true,
    );
  }
  if (decision === 'ask') {
    const answer = await ask(entry, { tool: ref, message: `${ref}${what ? `: ${what}` : ''}` });
    if (answer !== 'allow') {
      entry.ctx.recordCall({ tool: ref, mutating, decision: 'ask', ran: false, detail: answer });
      return text(
        answer === 'timeout'
          ? 'Nobody approved this in time. Not run.'
          : 'The user did not allow this. Not run.',
        true,
      );
    }
  }
  return null;
}

// ───────────── pa_workspace ─────────────

const READ_MAX = 256 * 1024;
const LIST_MAX = 500;
const SEARCH_FILES_MAX = 5000;
const SEARCH_HITS_MAX = 200;
const COMMAND_RETURN_MAX = 64 * 1024;

export const WORKSPACE_TOOLS = [
  {
    name: 'read',
    description: 'Read a text file inside the workflow folders.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'list',
    description: 'List a folder inside the workflow folders.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'search',
    description: 'Find files containing a literal text under a folder.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, text: { type: 'string' }, glob: { type: 'string' } },
      required: ['path', 'text'],
    },
  },
  {
    name: 'write',
    description: 'Create or replace a text file.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit',
    description: 'Replace one exact, unique piece of text in a file.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } },
      required: ['path', 'old', 'new'],
    },
  },
  {
    name: 'run_command',
    description: 'Run one allowed program with arguments (no shell). Returns exit code and output.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        argv: { type: 'array', items: { type: 'string' }, minItems: 1 },
        cwd: { type: 'string' },
      },
      required: ['argv'],
    },
  },
] as const;

export interface WorkspaceDeps {
  allowedPath(p: string): Promise<boolean>;
  ask: Asker;
  /** The PC's blocked folders (default: folder-access isBlockedFolder). */
  isBlocked?: (p: string) => boolean;
}

/**
 * Resolves a path against the policy's folders. It must stay inside one of them; the PC's blocked
 * folders (hidden ones such as .git and .ssh, system folders, app data) apply at every depth, not
 * only to the root; and no part of it between the root and the path may be a link (a link, even a
 * dangling one, could lead outside). Returns the absolute path, its root and the path relative to it.
 */
export async function resolveInside(
  policy: RunPolicy,
  deps: WorkspaceDeps,
  p: string,
): Promise<{ abs: string; root: string; rel: string } | null> {
  if (!policy.paths.length || typeof p !== 'string' || !p) return null;
  const candidate = path.isAbsolute(p) ? path.resolve(p) : path.resolve(policy.paths[0]!, p);
  const blocked = deps.isBlocked ?? ((x: string) => isBlockedFolder(x));
  for (const root0 of policy.paths) {
    const root = path.resolve(root0);
    const rel = path.relative(root, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (!(await deps.allowedPath(root))) return null;
    if (blocked(candidate)) return null;
    let cur = root;
    for (const seg of rel ? rel.split(path.sep) : []) {
      cur = path.join(cur, seg);
      const st = await lstat(cur).catch(() => null);
      if (!st) break; // the rest doesn't exist yet (a new file or folder)
      if (st.isSymbolicLink()) return null;
    }
    return { abs: candidate, root, rel: (rel || '.').split(path.sep).join('/') };
  }
  return null;
}

/**
 * The program for argv[0], from PATH only (absolute entries; never the working folder, where a
 * planted git.exe could hide). On Windows only .exe/.com run (no shell, so no .cmd/.bat).
 */
export function resolveProgram(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const win = process.platform === 'win32';
  const isFile = (f: string) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const runnable = (f: string) => !win || /\.(exe|com)$/i.test(f);
  if (path.isAbsolute(name)) return isFile(name) && runnable(name) ? name : null;
  if (name.includes('/') || name.includes(String.fromCharCode(92))) return null;
  const dirs = (env['PATH'] ?? env['Path'] ?? '')
    .split(path.delimiter)
    .filter((d) => d && path.isAbsolute(d));
  const exts = win ? (/\.(exe|com)$/i.test(name) ? [''] : ['.exe', '.com']) : [''];
  for (const d of dirs)
    for (const e of exts) {
      const f = path.join(d, name + e);
      if (isFile(f) && runnable(f)) return f;
    }
  return null;
}

export async function callWorkspace(
  entry: RunEntry,
  deps: WorkspaceDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const policy = entry.ctx.policy;
  const blocked = deps.isBlocked ?? ((x: string) => isBlockedFolder(x));
  const ref = `pa_workspace.${name}`;
  const spec = WORKSPACE_TOOLS.find((t) => t.name === name);
  if (!spec) return text(`pa_workspace has no tool "${name}".`, true);
  const mutating = !spec.readOnly;

  if (name === 'run_command') {
    const argv = args['argv'];
    if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string'))
      return text('argv must be a non-empty list of strings.', true);
    const cwdArg = typeof args['cwd'] === 'string' ? args['cwd'] : (policy.paths[0] ?? '');
    const cwd = await resolveInside(policy, deps, cwdArg);
    const toolDec = runDecision(policy, entry.ctx.stepTools, ref);
    const cmdDec = commandDecision(policy, argv as string[]);
    const decision: RunDecision =
      !cwd || toolDec === 'deny' || cmdDec === 'deny'
        ? 'deny'
        : toolDec === 'ask' || cmdDec === 'ask'
          ? 'ask'
          : 'allow';
    // What leaves the PC (ask text, synced journal): the program and which allowed pattern matched,
    // never the arguments (they may carry tokens).
    const pattern = policy.commands.findIndex((c) => argvMatches(c.argv, argv as string[]));
    const what = `${path.basename(String(argv[0])).slice(0, 80)}${pattern >= 0 ? ` (allowed command ${pattern + 1})` : ''}`;
    const program = resolveProgram(String(argv[0]));
    const refused = await gate(
      entry,
      deps.ask,
      ref,
      program ? decision : 'deny',
      true,
      program ? what : `${what}: program not found on PATH`,
    );
    if (refused) return refused;
    const r = await runCommand([program!, ...(argv as string[]).slice(1)], cwd!.abs, entry.ctx.signal);
    entry.ctx.recordCall({
      tool: ref,
      mutating: true,
      decision,
      ran: true,
      detail: `${what} → exit ${r.code}`,
    });
    const out = `exit code: ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
    return text(out.slice(0, COMMAND_RETURN_MAX), r.code !== 0);
  }

  const target = await resolveInside(policy, deps, String(args['path'] ?? ''));
  if (!target) {
    entry.ctx.recordCall({
      tool: ref,
      mutating,
      decision: 'deny',
      ran: false,
      detail: 'path outside the workflow folders',
    });
    return text('That path is outside the folders this workflow may use. Not run.', true);
  }
  const decision = runDecision(policy, entry.ctx.stepTools, ref, target.rel);
  const refused = await gate(entry, deps.ask, ref, decision, mutating, target.rel);
  if (refused) return refused;
  const record = (detail: string) =>
    entry.ctx.recordCall({ tool: ref, mutating, decision, ran: true, detail });
  try {
    switch (name) {
      case 'read': {
        const st = await stat(target.abs);
        if (!st.isFile()) return text('Not a file.', true);
        if (st.size > READ_MAX)
          return text(`The file is ${st.size} bytes; only files up to ${READ_MAX} bytes can be read.`, true);
        record(`${target.rel} (${st.size} bytes)`);
        return text(await readFile(target.abs, 'utf8'));
      }
      case 'list': {
        const entries = await readdir(target.abs, { withFileTypes: true });
        record(`${target.rel} (${entries.length} entries)`);
        return text(
          entries
            .slice(0, LIST_MAX)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .join('\n') + (entries.length > LIST_MAX ? `\n… ${entries.length - LIST_MAX} more` : ''),
        );
      }
      case 'search': {
        const needle = String(args['text'] ?? '');
        if (!needle) return text('text is required.', true);
        const filter = typeof args['glob'] === 'string' ? globToRegExp(args['glob']) : null;
        const hits: string[] = [];
        let seen = 0;
        const walk = async (dir: string): Promise<void> => {
          for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            if (hits.length >= SEARCH_HITS_MAX || seen >= SEARCH_FILES_MAX) return;
            if (e.name === 'node_modules' || e.name === '.git') continue;
            const full = path.join(dir, e.name);
            // The PC's blocked folders (.ssh, .aws, app data, …) apply inside the search too, and
            // links are never followed (they could lead outside the workflow folders).
            if (e.isSymbolicLink() || blocked(full)) continue;
            if (e.isDirectory()) await walk(full);
            else if (e.isFile()) {
              seen++;
              const rel = path.relative(target.abs, full).split(path.sep).join('/');
              if (filter && !filter.test(rel)) continue;
              const st = await stat(full).catch(() => null);
              if (!st || st.size > READ_MAX) continue;
              const lines = (await readFile(full, 'utf8').catch(() => '')).split('\n');
              lines.forEach((l, i) => {
                if (hits.length < SEARCH_HITS_MAX && l.includes(needle))
                  hits.push(`${rel}:${i + 1}: ${l.slice(0, 200)}`);
              });
            }
          }
        };
        await walk(target.abs);
        record(`${target.rel} (${hits.length} hits)`);
        return text(hits.join('\n') || 'No matches.');
      }
      case 'write': {
        const content = String(args['content'] ?? '');
        await mkdir(path.dirname(target.abs), { recursive: true });
        await writeFile(target.abs, content, 'utf8');
        record(`${target.rel} (${Buffer.byteLength(content, 'utf8')} bytes)`);
        return text(`Wrote ${target.rel}.`);
      }
      case 'edit': {
        const old = String(args['old'] ?? '');
        const next = String(args['new'] ?? '');
        const body = await readFile(target.abs, 'utf8');
        const first = body.indexOf(old);
        if (!old || first === -1) return text('The old text was not found.', true);
        if (body.indexOf(old, first + 1) !== -1)
          return text('The old text appears more than once; give more context.', true);
        await writeFile(target.abs, body.slice(0, first) + next + body.slice(first + old.length), 'utf8');
        record(`${target.rel} (${old.length} → ${next.length} chars)`);
        return text(`Edited ${target.rel}.`);
      }
    }
  } catch (err) {
    return text(`Failed: ${(err as Error).message}`, true);
  }
  return text('Unknown tool.', true);
}

function runCommand(
  argv: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      shell: false,
      windowsHide: true,
      signal,
      timeout: 10 * 60_000,
    });
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < COMMAND_RETURN_MAX) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < COMMAND_RETURN_MAX) stderr += d.toString('utf8');
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err.message) }));
    child.on('close', (code) =>
      resolve({
        code: code ?? -1,
        stdout: stdout.slice(0, RUN_COMMAND_OUTPUT_MAX * 16),
        stderr: stderr.slice(0, RUN_COMMAND_OUTPUT_MAX * 16),
      }),
    );
  });
}

// ───────────── pa_workflow ─────────────

export const WORKFLOW_TOOLS = [
  {
    name: 'report_result',
    description:
      'Report this step’s result (an object matching the step’s schema). Call it once, at the end.',
    inputSchema: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'] },
  },
  {
    name: 'read_skill',
    description: 'Read one of the workflow’s skills (the version approved with this workflow).',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
] as const;

export async function callWorkflowTool(
  entry: RunEntry,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (name === 'report_result') {
    const r = entry.ctx.reportResult(args['result']);
    return r.ok ? text('Result recorded.') : text(r.error, true);
  }
  if (name === 'read_skill') {
    const content = await entry.ctx.readSkill(String(args['name'] ?? ''));
    return content === undefined ? text('No such skill in this workflow.', true) : text(content);
  }
  return text(`pa_workflow has no tool "${name}".`, true);
}
