import { lookup } from 'node:dns/promises';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statfsSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processTable as realProcessTable, type ProcRow } from '../proc.js';
import type { GuardianConfig } from './config.js';
import { packageVersion } from './fingerprint.js';
import { packagePaths } from './paths.js';
import { redact } from './redact.js';

/**
 * The diagnostics bundle (G2): what helps tell why a PC is unwell, redacted, at most 1 MB. Built
 * from a fixed allow-list of files: credentials (credentials.dpapi, any *.dpapi), the vault and
 * integration secrets, chat transcripts, the attachments folder and env.json files are never read.
 */
export const DIAGNOSTICS_MAX_BYTES = 1_048_576; // = protocol GUARDIAN_DIAGNOSTICS_MAX_BYTES (pinned by a test)
export const LOG_LINES = 500;
const TAIL_BYTES = 512 * 1024;
const MAX_LINE = 4000;
const MAX_STATE_FILE = 64 * 1024;

/** Logs, relative to the state folder (plus hosts/*.log). */
export const DIAGNOSTIC_LOGS = ['agent.log', 'supervisor.log', 'guardian/guardian.log', 'deploy.log'];
/** State files Pocket Agent itself writes (no secrets in them; redacted anyway). */
export const DIAGNOSTIC_STATE_FILES = [
  'desired-state.json',
  'intent.json',
  'supervisor.json',
  'guardian/guardian.json',
  'guardian/state/memory.json',
  'guardian/state/health.json',
];
/** Never in a bundle, whatever else changes (checked again on every file read). */
const FORBIDDEN = [
  /\.dpapi$/i,
  /(^|[\\/])credentials?(\.|$)/i,
  /env\.json$/i,
  /(^|[\\/])(vault|integrations|attachments|sessions|transcripts?)([\\/]|$)/i,
  /secret/i,
  /\.launch$/i,
];
export const isForbidden = (rel: string) => FORBIDDEN.some((r) => r.test(rel));

export interface DiagnosticsBundle {
  schema: 1;
  generatedAt: string;
  versions: Record<string, string | null>;
  state: Record<string, string | null>;
  logs: Record<string, string[]>;
  processes: Array<{ pid: number; ppid: number; name: string }>;
  disk: { freeMb: number | null; totalMb: number | null };
  network: {
    dns: { ok: boolean; ms?: number; error?: string };
    https: { ok: boolean; status?: number; ms?: number; error?: string };
  } | null;
  /** Lines left out of each log to stay under the size limit (oldest first). */
  truncated: Record<string, number>;
}

export interface DiagnosticsContext {
  home: string;
  cfg: GuardianConfig | null;
  apiUrl: string | null;
  guardianVersion: string;
  lastKnownGood?: string | null;
  processTable?: () => Promise<ProcRow[]>;
  fetchFn?: typeof fetch;
  dnsLookup?: (host: string) => Promise<unknown>;
  userNames?: string[];
  maxBytes?: number;
}

/** The last `n` lines of a file (reading at most its last 512 KB). */
export function tailLines(file: string, n = LOG_LINES): string[] {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString('utf8').split(/\r?\n/);
    if (start > 0) lines = lines.slice(1); // a partial first line
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-n).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readState(home: string, rel: string, red: (s: string) => string): string | null {
  if (isForbidden(rel)) return null;
  try {
    let text = readFileSync(path.join(home, rel), 'utf8').slice(0, MAX_STATE_FILE);
    if (rel === 'supervisor.json') {
      // Its env holds the agent's environment variables: only their names.
      try {
        const c = JSON.parse(text) as { env?: Record<string, string> };
        if (c.env) c.env = Object.fromEntries(Object.keys(c.env).map((k) => [k, REDACTED_VALUE]));
        text = JSON.stringify(c, null, 2);
      } catch {
        /* keep the text (redacted) */
      }
    }
    if (rel === 'guardian/guardian.json') {
      // The Windows account the tasks run as: its value can be the bare user name (no path for the
      // redactor to recognise it by).
      try {
        const c = JSON.parse(text) as { userId?: string };
        if (c.userId) c.userId = '<user>';
        text = JSON.stringify(c, null, 2);
      } catch {
        /* keep the text (redacted) */
      }
    }
    return red(text);
  } catch {
    return null;
  }
}
const REDACTED_VALUE = '[not included]';

function role(cmd: string): string {
  if (/guardian\.js/i.test(cmd)) return 'guardian';
  if (/supervisor(-main)?\.js/i.test(cmd)) return 'supervisor';
  if (/host-main\.js|session-host/i.test(cmd)) return 'session-host';
  if (/cli\.js"?\s+start\b/i.test(cmd)) return 'agent';
  if (/cli\.js/i.test(cmd)) return 'pocket-agent command';
  const exe = /^\s*"([^"]+)"|^\s*(\S+)/.exec(cmd);
  return path.basename((exe?.[1] ?? exe?.[2] ?? 'unknown').replace(/\\/g, '/'));
}

/** Pocket Agent's processes: pid, parent and what it is. Never their command lines. */
async function processes(ctx: DiagnosticsContext): Promise<DiagnosticsBundle['processes']> {
  const rows = await (ctx.processTable ?? realProcessTable)().catch(() => [] as ProcRow[]);
  const marks = [ctx.home, ctx.cfg?.prefix ? packagePaths(ctx.cfg.prefix).pkgDir : null]
    .filter((m): m is string => !!m)
    .map((m) => m.toLowerCase());
  return rows
    .filter((r) => {
      const c = r.cmd.toLowerCase();
      return marks.some((m) => c.includes(m)) || /pocket-agent/i.test(c);
    })
    .map((r) => ({ pid: r.pid, ppid: r.ppid, name: role(r.cmd) }))
    .slice(0, 200);
}

async function network(ctx: DiagnosticsContext): Promise<DiagnosticsBundle['network']> {
  if (!ctx.apiUrl) return null;
  let url: URL;
  try {
    url = new URL(ctx.apiUrl);
  } catch {
    return null;
  }
  const out: NonNullable<DiagnosticsBundle['network']> = { dns: { ok: false }, https: { ok: false } };
  let t = Date.now();
  try {
    await (ctx.dnsLookup ?? lookup)(url.hostname);
    out.dns = { ok: true, ms: Date.now() - t };
  } catch (e) {
    out.dns = {
      ok: false,
      ms: Date.now() - t,
      error: String((e as NodeJS.ErrnoException).code ?? (e as Error).message).slice(0, 100),
    };
  }
  t = Date.now();
  try {
    const res = await (ctx.fetchFn ?? fetch)(new URL('/health', url), {
      signal: AbortSignal.timeout(10_000),
    });
    out.https = { ok: res.ok, status: res.status, ms: Date.now() - t };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    out.https = {
      ok: false,
      ms: Date.now() - t,
      error: String(err.cause?.code ?? err.name ?? err.message).slice(0, 100),
    };
  }
  return out;
}

const size = (b: DiagnosticsBundle) => Buffer.byteLength(JSON.stringify(b), 'utf8');

/** Keeps the bundle under the limit: the oldest lines of the biggest log go first. */
export function capBundle(b: DiagnosticsBundle, maxBytes = DIAGNOSTICS_MAX_BYTES): DiagnosticsBundle {
  let over = size(b) - maxBytes;
  while (over > 0) {
    let biggest: string | null = null;
    let most = 0;
    for (const [name, lines] of Object.entries(b.logs)) {
      const bytes = lines.reduce((n, l) => n + Buffer.byteLength(l) + 3, 0);
      if (lines.length && bytes > most) [biggest, most] = [name, bytes];
    }
    if (!biggest) break;
    const lines = b.logs[biggest]!;
    // Roughly what is over, at least one line, from the start (the oldest).
    let drop = 0;
    let freed = 0;
    while (drop < lines.length && (freed < over || drop === 0))
      freed += Buffer.byteLength(lines[drop++]!) + 3;
    lines.splice(0, drop);
    b.truncated[biggest] = (b.truncated[biggest] ?? 0) + drop;
    over = size(b) - maxBytes;
  }
  // Still over (no logs left): the state files go, biggest first.
  while (size(b) > maxBytes) {
    const big = Object.entries(b.state).sort((x, y) => (y[1]?.length ?? 0) - (x[1]?.length ?? 0))[0];
    if (!big || big[1] === null) break;
    b.state[big[0]] = null;
    b.truncated[big[0]] = 1;
  }
  return b;
}

export async function buildDiagnostics(
  ctx: DiagnosticsContext,
): Promise<{ bundle: DiagnosticsBundle; bytes: number }> {
  const red = (s: string) => redact(s, ctx.userNames ? { userNames: ctx.userNames } : {});
  const { home } = ctx;
  const logs: Record<string, string[]> = {};
  const names = [...DIAGNOSTIC_LOGS];
  try {
    for (const f of readdirSync(path.join(home, 'hosts')).sort())
      if (f.endsWith('.log')) names.push(`hosts/${f}`);
  } catch {
    /* no session hosts */
  }
  for (const rel of names) {
    if (isForbidden(rel)) continue;
    const file = path.join(home, rel);
    if (!existsSync(file)) continue;
    logs[rel] = tailLines(file).map(red);
  }
  const state: Record<string, string | null> = {};
  for (const rel of DIAGNOSTIC_STATE_FILES) state[rel] = readState(home, rel, red);

  let disk: DiagnosticsBundle['disk'] = { freeMb: null, totalMb: null };
  try {
    const f = statfsSync(home);
    disk = {
      freeMb: Math.round((f.bavail * f.bsize) / 1048576),
      totalMb: Math.round((f.blocks * f.bsize) / 1048576),
    };
  } catch {
    /* unknown */
  }
  const installed = ctx.cfg ? packageVersion(packagePaths(ctx.cfg.prefix).pkgDir) : null;
  const bundle: DiagnosticsBundle = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    versions: {
      guardian: ctx.guardianVersion,
      installed,
      guardianInstalledWith: ctx.cfg?.version ?? null,
      lastKnownGood: ctx.lastKnownGood ?? null,
      node: process.version,
      os: `${os.platform()} ${os.release()} ${os.arch()}`,
    },
    state,
    logs,
    processes: await processes(ctx),
    disk,
    network: await network(ctx),
    truncated: {},
  };
  capBundle(bundle, ctx.maxBytes ?? DIAGNOSTICS_MAX_BYTES);
  return { bundle, bytes: size(bundle) };
}

/**
 * The text that leaves the PC: the whole bundle redacted once more as text, so nothing in it (a
 * path in a config, a process field, a check result) can bypass the redactor.
 */
export function diagnosticsText(bundle: DiagnosticsBundle, userNames?: string[]): string {
  return redact(JSON.stringify(bundle, null, 1), userNames ? { userNames } : {});
}
