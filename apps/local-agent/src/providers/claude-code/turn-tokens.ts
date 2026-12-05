import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anthropicTokens, type TurnTokens } from '../../sessions/turn-usage.js';

/**
 * Counting a Claude turn's tokens without counting anything twice.
 *
 * A turn's tokens come from exactly one source:
 * - a session Pocket Agent runs (SDK): the growth of the SDK's running total (`modelUsage`, which
 *   covers the main agent, its sub-agents and Claude Code's side calls) between two results; when
 *   that total includes earlier turns too (the first result of a resumed session), the turn's
 *   transcripts instead;
 * - a session in the editor or terminal (hooks): its transcripts, the main one and its sub-agents'
 *   (`<session>/subagents/agent-*.jsonl`).
 *
 * Transcripts go through a ledger keyed by message id: a reply written over several lines counts
 * once (its last line has its final count), and what was already reported is never reported again,
 * so a background sub-agent still writing when a turn ends adds only its new tokens next time.
 */

/** Replies remembered by the ledger at most (the oldest reported ones are dropped). */
const LEDGER_MAX = 5_000;

export class TokenLedger {
  private readonly latest = new Map<string, TurnTokens>();
  private readonly reported = new Map<string, TurnTokens>();

  /** A reply's count as last seen (a later line of the same reply replaces it). */
  note(messageId: string, tokens: TurnTokens): void {
    this.latest.set(messageId, tokens);
  }

  /** What was seen and not reported yet; it counts as reported from now on. */
  take(): TurnTokens | null {
    let inputTokens = 0;
    let outputTokens = 0;
    for (const [id, t] of this.latest) {
      const before = this.reported.get(id);
      inputTokens += Math.max(0, t.inputTokens - (before?.inputTokens ?? 0));
      outputTokens += Math.max(0, t.outputTokens - (before?.outputTokens ?? 0));
      this.reported.set(id, t);
    }
    while (this.reported.size > LEDGER_MAX) {
      const oldest = this.reported.keys().next().value!;
      this.reported.delete(oldest);
      this.latest.delete(oldest);
    }
    return inputTokens || outputTokens ? { inputTokens, outputTokens } : null;
  }
}

/** The tokens of a model reply line in a transcript (main thread, or a sub-agent's own file). */
export function lineTokens(
  line: string,
  { sidechain }: { sidechain: boolean },
): { messageId: string; tokens: TurnTokens } | undefined {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return undefined; // cheap pre-filter
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (o['type'] !== 'assistant' || (o['isSidechain'] === true) !== sidechain) return undefined;
  const message = o['message'] as { id?: unknown; usage?: unknown } | undefined;
  if (typeof message?.id !== 'string') return undefined;
  const tokens = anthropicTokens(message.usage);
  return tokens ? { messageId: message.id, tokens } : undefined;
}

/** Reads whole new lines of a file from `offset` (the incomplete last line waits). */
function readNew(
  file: string,
  state: { offset: number; rest: string },
  onLine: (line: string) => void,
): void {
  let chunk: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const total = fstatSync(fd).size;
      if (total < state.offset) {
        state.offset = total; // rewritten: go on from its end
        state.rest = '';
        return;
      }
      const len = Math.min(total - state.offset, 16 * 1024 * 1024);
      if (len <= 0) return;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, state.offset);
      state.offset += len;
      chunk = buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
  const lines = (state.rest + chunk).split('\n');
  state.rest = lines.pop() ?? '';
  for (const l of lines) onLine(l);
}

function sizeOf(file: string): number {
  try {
    const fd = openSync(file, 'r');
    try {
      return fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    return 0;
  }
}

/** A session's sub-agent transcripts (`<transcript without .jsonl>/subagents/agent-*.jsonl`), read as they grow. */
export class SubagentFiles {
  private readonly files = new Map<string, { offset: number; rest: string }>();

  constructor(private readonly dir: string) {}

  static of(transcript: string): SubagentFiles {
    return new SubagentFiles(path.join(transcript.replace(/\.jsonl$/i, ''), 'subagents'));
  }

  private list(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => /^agent-.*\.jsonl$/i.test(f))
        .map((f) => path.join(this.dir, f));
    } catch {
      return [];
    }
  }

  /** From now on: what the files hold already is not read. */
  skipToEnd(): void {
    for (const f of this.list()) this.files.set(f, { offset: sizeOf(f), rest: '' });
  }

  /** New lines of every sub-agent file (a new file from its start). */
  read(onLine: (line: string) => void): void {
    for (const f of this.list()) {
      let state = this.files.get(f);
      if (!state) this.files.set(f, (state = { offset: 0, rest: '' }));
      readNew(f, state, onLine);
    }
  }
}

/** Where Claude Code keeps a session's transcript: `~/.claude/projects/<project>/<id>.jsonl`. */
export function findTranscript(
  sessionId: string,
  projectsDir = path.join(os.homedir(), '.claude', 'projects'),
): string | undefined {
  let dirs: string[];
  try {
    dirs = readdirSync(projectsDir);
  } catch {
    return undefined;
  }
  for (const d of dirs) {
    const p = path.join(projectsDir, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** A session's transcripts (main and sub-agents) from a point on, through a ledger. */
export class TranscriptTokens {
  private main: { file: string; offset: number; rest: string } | null = null;
  private subagents: SubagentFiles | null = null;
  private readonly ledger = new TokenLedger();
  /** The files' sizes when counting began (a file that wasn't there yet starts at 0). */
  private readonly startedAt: number;

  constructor(
    private readonly sessionId: string,
    private readonly locate: (id: string) => string | undefined = findTranscript,
  ) {
    this.startedAt = Date.now();
    const file = this.locate(sessionId);
    if (file) this.open(file, true);
  }

  private open(file: string, atEnd: boolean): void {
    this.main = { file, offset: atEnd ? sizeOf(file) : 0, rest: '' };
    this.subagents = SubagentFiles.of(file);
    if (atEnd) this.subagents.skipToEnd();
  }

  /** The tokens written since the last call (or since counting began). */
  take(): TurnTokens | null {
    if (!this.main) {
      // A new session: its transcript appears with its first turn.
      const file = this.locate(this.sessionId);
      if (!file) return null;
      this.open(file, false);
    }
    readNew(this.main!.file, this.main!, (l) => {
      const t = lineTokens(l, { sidechain: false });
      if (t) this.ledger.note(t.messageId, t.tokens);
    });
    this.subagents!.read((l) => {
      const t = lineTokens(l, { sidechain: true });
      if (t) this.ledger.note(t.messageId, t.tokens);
    });
    return this.ledger.take();
  }
}

/** The SDK's running total, summed over models: input without cache reads, and output. */
export function modelUsageTotal(modelUsage: unknown): TurnTokens | null {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let any = false;
  for (const u of Object.values(modelUsage as Record<string, Record<string, unknown>>)) {
    if (!u || typeof u !== 'object') continue;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    inputTokens += n(u['inputTokens']) + n(u['cacheCreationInputTokens']);
    outputTokens += n(u['outputTokens']);
    any = true;
  }
  return any ? { inputTokens, outputTokens } : null;
}

/**
 * One SDK session's turns (a phone chat, or an editor chat woken from the phone). Create it when its
 * query starts; `resumed`: the session has earlier turns, so the SDK's first total includes them.
 */
export class SdkTurnTokens {
  /** The SDK's total after the last result; null while unknown (before the first result of a resumed session). */
  private base: TurnTokens | null;
  private readonly transcripts: TranscriptTokens;

  constructor(sessionId: string, resumed: boolean, locate?: (id: string) => string | undefined) {
    this.base = resumed ? null : { inputTokens: 0, outputTokens: 0 };
    this.transcripts = new TranscriptTokens(sessionId, locate);
  }

  /**
   * A result came: the turn's tokens. `usage` is the result's main-loop count (the last resort when
   * neither the total nor a transcript can say).
   */
  turn(modelUsage: unknown, usage: unknown): TurnTokens | null {
    // Always read the transcripts, so a later turn never counts these replies again.
    const fromTranscripts = this.transcripts.take();
    const total = modelUsageTotal(modelUsage);
    let turn: TurnTokens | null;
    if (total && this.base) {
      const d = {
        inputTokens: total.inputTokens - this.base.inputTokens,
        outputTokens: total.outputTokens - this.base.outputTokens,
      };
      // The total went down: it was reset (a /clear); all of it is this turn's.
      turn = d.inputTokens < 0 || d.outputTokens < 0 ? total : d;
    } else {
      turn = fromTranscripts ?? anthropicTokens(usage);
    }
    if (total) this.base = total;
    return turn && (turn.inputTokens || turn.outputTokens) ? turn : null;
  }
}
