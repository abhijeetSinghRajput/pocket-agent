/** How a tool call reads as a step of the chat timeline (web and app). */
import type { ChatItem } from './chat.js';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

/** What a step's icon shows: the brand marks for git and GitHub, or the kind of work. */
export type ToolIcon =
  'git' | 'github' | 'terminal' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'plan' | 'tool';

/** A line under a step, as in the timeline: a short fact, and a detail on the right. */
export interface SubRow {
  text: string;
  /** Monospace text (a command, a path, a pattern). */
  mono?: boolean;
  /** Right-hand detail: "+64 −41", "48/96", "origin", "#482". */
  meta?: string;
  /** "+64 −41" is drawn green / red. */
  diff?: { added: number; removed: number };
  icon?: ToolIcon;
  /** A command's output: folded to a few lines, tap for all. */
  output?: boolean;
  tone?: 'danger';
}

export interface ToolView {
  title: string;
  /** While it runs: "Editing", "Testing", "Pushing"… */
  verb: string;
  icon: ToolIcon;
  /** Editing and testing shimmer while they run. */
  shimmer: boolean;
  rows: SubRow[];
}

const SHELL = new Set(['Bash', 'PowerShell', 'BashOutput']);
const EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function json(input: string): Record<string, unknown> {
  try {
    const v = JSON.parse(input) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
const s = (v: unknown) => (typeof v === 'string' ? v : '');
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function basename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
}
/** The folder a file is in, shortened to its last two parts. */
export function folder(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).slice(-3, -1).join('/');
}

/** The first command of a line, past `cd x &&`, env assignments and `npx`/`pnpm` wrappers. */
function program(command: string): { name: string; rest: string } {
  const first = command.trim().split('\n')[0] ?? '';
  const parts = first.split(/\s*(?:&&|;|\|\|)\s*/).filter((x) => !/^cd\s/.test(x));
  // Words, a quoted one ("C:\Program Files\Git\cmd\git.exe") counting as one; `& "x"` is PowerShell's call.
  const words = ((parts[0] ?? first).trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [])
    .map((w) => w.replace(/^["']|["']$/g, ''))
    .filter((w) => w !== '&');
  while (words.length > 1 && /^[A-Z_][A-Z0-9_]*=/.test(words[0]!)) words.shift();
  const name = (words[0] ?? '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(exe|cmd)$/i, '')
    .toLowerCase();
  return { name, rest: words.slice(1).join(' ') };
}

/** The icon of a command: git and GitHub's own marks, else a terminal. */
export function commandIcon(command: string): ToolIcon {
  const { name, rest } = program(command);
  if (name === 'gh' || /github\.com/i.test(command)) return 'github';
  if (name === 'git') return 'git';
  if (name === 'hub' || (name === 'npx' && /^gh\b/.test(rest))) return 'github';
  return 'terminal';
}

/** What a command is doing, in one word, while it runs. */
export function commandVerb(command: string): { verb: string; shimmer: boolean } {
  const { name, rest } = program(command);
  const c = command.toLowerCase();
  if (name === 'git') {
    const sub = rest.split(/\s+/)[0] ?? '';
    const verbs: Record<string, string> = {
      push: 'Pushing',
      pull: 'Pulling',
      fetch: 'Fetching',
      commit: 'Committing',
      merge: 'Merging',
      rebase: 'Rebasing',
      checkout: 'Switching',
      switch: 'Switching',
      clone: 'Cloning',
      diff: 'Comparing',
      log: 'Reading',
      status: 'Checking',
      add: 'Staging',
      stash: 'Stashing',
    };
    return { verb: verbs[sub] ?? 'Running', shimmer: false };
  }
  if (name === 'gh')
    return { verb: /\bpr\s+create\b/.test(rest) ? 'Opening' : 'Asking GitHub', shimmer: false };
  if (
    /\b(vitest|jest|pytest|playwright|mocha|ava|cargo test|go test|dotnet test)\b|\btest(:\w+)?\b|\be2e\b/.test(
      c,
    )
  )
    return { verb: 'Testing', shimmer: true };
  if (/\b(tsc|eslint|lint|typecheck|prettier|ruff|mypy|clippy)\b/.test(c))
    return { verb: 'Checking', shimmer: false };
  if (/\b(build|compile|bundle|gcc|clang|make|cmake)\b|(^|\s)g\+\+(\s|$)/.test(c))
    return { verb: 'Building', shimmer: false };
  if (/\b(install|add|i)\b/.test(rest) && /^(npm|pnpm|yarn|bun|pip|pip3|cargo|uv)$/.test(name))
    return { verb: 'Installing', shimmer: false };
  return { verb: 'Running', shimmer: false };
}

function diffMeta(added?: number, removed?: number): Pick<SubRow, 'meta' | 'diff'> {
  if (added === undefined && removed === undefined) return {};
  const a = added ?? 0;
  const r = removed ?? 0;
  return { diff: { added: a, removed: r }, meta: `+${a} −${r}` };
}

/** One tool call, as a step of the timeline. */
export function toolView(t: Tool): ToolView {
  const i = json(t.input);
  const name = t.toolName;
  if (SHELL.has(name)) {
    const command = s(i['command']) || t.target;
    const desc = s(i['description']);
    const { verb, shimmer } = commandVerb(command);
    const icon = commandIcon(command);
    const firstLine = command.trim().split('\n')[0] ?? '';
    const out = t.output.trim();
    const lineCount = out ? out.split('\n').length : 0;
    const rows: SubRow[] = [];
    if (command)
      rows.push({
        text: command.trim(),
        mono: true,
        icon,
        meta: icon === 'terminal' ? name.toLowerCase() : undefined,
      });
    if (out)
      rows.push({
        text: out,
        mono: true,
        output: true,
        meta: lineCount > 1 ? `${lineCount} lines` : undefined,
        ...(t.state === 'failed' ? { tone: 'danger' as const } : {}),
      });
    return { title: desc || firstLine || name, verb, icon, shimmer, rows };
  }
  if (EDIT.has(name)) {
    const path = s(i['file_path']) || s(i['notebook_path']) || t.target;
    const writing = name === 'Write';
    const added = n(i['lines_added']);
    const removed = writing ? undefined : n(i['lines_removed']);
    const edits = n(i['edits']);
    return {
      title: `${writing ? 'Write' : 'Edit'} ${basename(path) || 'a file'}`,
      verb: writing ? 'Writing' : 'Editing',
      icon: 'edit',
      shimmer: true,
      rows: path
        ? [
            {
              text: path,
              mono: true,
              ...(added !== undefined || removed !== undefined
                ? diffMeta(added, writing ? 0 : removed)
                : edits
                  ? { meta: `${edits} edits` }
                  : {}),
            },
          ]
        : [],
    };
  }
  if (name === 'Read') {
    const path = s(i['file_path']) || t.target;
    const from = n(i['offset']);
    const count = n(i['limit']);
    const meta = count ? `lines ${(from ?? 0) + 1}–${(from ?? 0) + count}` : undefined;
    return {
      title: `Read ${basename(path) || 'a file'}`,
      verb: 'Reading',
      icon: 'read',
      shimmer: false,
      rows: path ? [{ text: path, mono: true, meta }] : [],
    };
  }
  if (name === 'Grep' || name === 'Glob') {
    const pattern = s(i['pattern']) || t.target;
    const where = s(i['path']) || s(i['glob']);
    return {
      title: name === 'Grep' ? `Search for ${pattern}` : `Find ${pattern}`,
      verb: 'Searching',
      icon: 'search',
      shimmer: false,
      rows: pattern
        ? [{ text: pattern, mono: true, meta: where ? basename(where) : name.toLowerCase() }]
        : [],
    };
  }
  if (name === 'WebFetch' || name === 'WebSearch') {
    const url = s(i['url']);
    const query = s(i['query']);
    let host = '';
    try {
      host = url ? new URL(url).host : '';
    } catch {
      host = url;
    }
    return {
      title: url ? `Open ${host}` : `Search the web`,
      verb: url ? 'Reading' : 'Searching',
      icon: /github\.com/i.test(url) ? 'github' : 'web',
      shimmer: false,
      rows: url || query ? [{ text: url || query, mono: !!url }] : [],
    };
  }
  if (name === 'Task' || name === 'Agent') {
    const desc = s(i['description']) || t.target;
    const type = s(i['subagent_type']);
    return {
      title: desc || 'Run an agent',
      verb: 'Delegating',
      icon: 'agent',
      shimmer: false,
      rows: type ? [{ text: 'Sub-agent', meta: type }] : [],
    };
  }
  if (name === 'TodoWrite') {
    const count = n(i['todos']);
    return {
      title: 'Update the plan',
      verb: 'Planning',
      icon: 'plan',
      shimmer: false,
      rows: count ? [{ text: `${count} tasks`, meta: 'plan' }] : [],
    };
  }
  return {
    title: t.target ? `${name} ${t.target}` : name,
    verb: 'Working',
    icon: 'tool',
    shimmer: false,
    rows: t.output ? [{ text: t.output, mono: true, output: true }] : [],
  };
}

/** "2s", "1m 05s". */
export function duration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
}
