/**
 * Showing a reply while it is written (M10): the network brings it in uneven bursts, the screen
 * reveals it at a steady pace, word by word, as Markdown that never shows half-typed syntax.
 * Pure helpers; the app runs them on every frame.
 */

/** The reveal never trails what has arrived by much more than this. */
export const REVEAL_LAG_MS = 300;
/** The slowest pace (characters a second), so the last few words never crawl. */
const MIN_CPS = 45;
/** Once the reply is complete, what is left goes in about this long. */
const FLUSH_MS = 120;
/** Further behind than this many characters (a reopened chat, a burst after a stall): skip ahead. */
const MAX_BEHIND = 1200;
/** A word longer than this (a URL, a path) is revealed in pieces instead of waiting for its end. */
const LONG_WORD = 24;

/**
 * The next position of the reveal (a fractional character count), `dt` ms after `cursor`, with
 * `length` characters arrived. Behind by more, it goes faster: the backlog drains in about
 * REVEAL_LAG_MS, so the screen follows the network closely without copying its bursts.
 */
export function revealStep(cursor: number, length: number, dt: number, done = false): number {
  if (cursor >= length) return length;
  const behind = length - cursor;
  if (behind > MAX_BEHIND) return length - MAX_BEHIND / 4;
  const step = Math.max(
    (MIN_CPS * dt) / 1000,
    behind * (1 - Math.exp(-dt / ((done ? FLUSH_MS : REVEAL_LAG_MS) / 2.5))),
  );
  return Math.min(length, cursor + step);
}

const SPACE = /\s/;
const MARK = /\p{M}/u;

/**
 * Where to cut `text` for a reveal at `cursor`: at the end of the last whole word, so text
 * appears a word (or a few) at a time. A long word is cut where the cursor is (never inside a
 * surrogate pair or before a combining mark).
 */
export function revealCut(text: string, cursor: number): number {
  const at = Math.floor(cursor);
  if (at >= text.length) return text.length;
  if (at <= 0) return 0;
  // Just past a word: show up to its end.
  if (SPACE.test(text[at]!)) return trimEnd(text, at);
  // Inside a word: the words before it, unless it is a long one.
  let start = at;
  while (start > 0 && !SPACE.test(text[start - 1]!)) start--;
  let end = at;
  while (end < text.length && !SPACE.test(text[end]!)) end++;
  if (end - start <= LONG_WORD) return trimEnd(text, start);
  let cut = at;
  while (cut < text.length && (MARK.test(text[cut]!) || isLow(text.charCodeAt(cut)))) cut++;
  return cut;
}

const trimEnd = (text: string, at: number) => {
  let i = at;
  while (i > 0 && SPACE.test(text[i - 1]!)) i--;
  return i;
};
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * How much of a reply still being written can be shown: not its last word, which may be only
 * half here (unless it is a long one, revealed in pieces anyway).
 */
export function settledLength(text: string): number {
  let start = text.length;
  while (start > 0 && !SPACE.test(text[start - 1]!)) start--;
  return text.length - start > LONG_WORD ? text.length : trimEnd(text, start);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_START = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

/**
 * A streaming reply split into top-level blocks at blank lines (not inside code fences), so the
 * blocks already finished can be drawn once and kept: only the last one changes. A blank line
 * that a list or an indented line continues across stays inside its block.
 */
export function splitStreamBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  let blank = false;
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !line.slice(f[0].length).trim())
        fence = null;
      cur.push(line);
      continue;
    }
    if (!line.trim()) {
      blank = true;
      cur.push(line);
      continue;
    }
    if (blank) {
      const startsList = cur.find((l) => l.trim()) ?? '';
      const continues = /^\s/.test(line) || (LIST_START.test(line) && LIST_START.test(startsList));
      if (!continues && cur.some((l) => l.trim())) {
        blocks.push(cur.join('\n').replace(/\s+$/, ''));
        cur = [];
      }
      blank = false;
    }
    if (f) fence = f[1]!;
    cur.push(line);
  }
  if (cur.some((l) => l.trim())) blocks.push(cur.join('\n'));
  return blocks;
}

/**
 * Half-written Markdown made presentable: an open code fence, `**` or code span is closed for
 * now, and syntax that only means something once more arrives (a bare list marker, a heading's
 * `#`, a table's first row, a setext underline) waits. `keep` is how many characters of `text`
 * start the result (only its end is ever changed).
 */
export function closeMarkdown(text: string): { text: string; keep: number } {
  const lines = text.split('\n');
  let fence: string | null = null;
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (!f) continue;
    if (!fence) fence = f[1]!;
    else if (f[1]![0] === fence[0] && f[1]!.length >= fence.length && !line.slice(f[0].length).trim())
      fence = null;
  }
  if (fence) {
    const body = text.replace(/\n$/, '');
    return { text: `${body}\n${fence}`, keep: body.length };
  }
  // What only becomes something with the next line.
  const held = (l: string) =>
    /^\s*(?:[-*+]|\d{1,9}[.)]?)\s*$/.test(l) || // a list marker, a number on its own
    /^\s*#{1,6}\s*$/.test(l) || // a heading's marker
    /^\s*(?:[-=]+|`{1,2}|~{1,2})\s*$/.test(l); // a setext underline or rule, a fence on its way
  while (lines.length && held(lines.at(-1)!)) lines.pop();
  // A table: its header row waits for the line under it, and both for that line to be complete.
  const last = lines.at(-1) ?? '';
  const prev = lines.at(-2) ?? '';
  const isRow = (l: string) => l.trim().startsWith('|');
  const isRule = (l: string) => /^\s*\|?[\s:|-]*$/.test(l) && l.includes('-');
  if (isRow(last) && !isRow(prev)) lines.pop();
  else if (isRule(last) && isRow(prev) && !isRow(lines.at(-3) ?? '') && !/\|\s*$/.test(last))
    lines.splice(-2);
  let out = lines.join('\n');
  const keep = out.length;
  out = out.replace(/\s+$/, '');
  const tail = out.slice(out.lastIndexOf('\n') + 1);
  let closers = '';
  // Code spans first: what is inside one is not Markdown.
  let plain = '';
  for (let i = 0; i < tail.length;) {
    if (tail[i] !== '`') {
      plain += tail[i];
      i++;
      continue;
    }
    let n = 1;
    while (tail[i + n] === '`') n++;
    const run = '`'.repeat(n);
    const end = findRun(tail, i + n, n);
    if (end < 0) {
      if (tail.slice(i + n).trim()) closers += run;
      else out = out.slice(0, out.length - (tail.length - i)).replace(/\s+$/, '');
      break;
    }
    plain += ' ';
    i = end + n;
  }
  // Bold: an odd `**` is opened and not closed yet.
  const stars = plain.match(/\*\*/g)?.length ?? 0;
  if (stars % 2 && !closers) {
    if (/\*\*\s*$/.test(out)) out = out.replace(/\*\*\s*$/, '').replace(/\s+$/, '');
    else closers = '**';
  }
  // A link whose address is still arriving.
  if (!closers && /\[[^\]]*\]\([^)\s]*$/.test(tail)) closers = ')';
  return { text: out + closers, keep: Math.min(keep, out.length) };
}

function findRun(s: string, from: number, n: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] !== '`') continue;
    let m = 1;
    while (s[i + m] === '`') m++;
    if (m === n) return i;
    i += m - 1;
  }
  return -1;
}

/** Private-use characters marking where newly revealed text begins (see `withFadeMarks`). */
export const FADE_MARK_BASE = 0xe000;
export const FADE_MARKS = /[\ue000-\ue0ff]/g;

/**
 * `text` with a mark in front of each recently revealed piece: mark k (U+E000 + k) starts piece
 * k, which the app draws fading in. Marks go only between words, never in a line that is so far
 * nothing but syntax (a list's number, a heading's `#`), so they never change what Markdown means.
 */
export function withFadeMarks(text: string, starts: readonly number[], keep = text.length): string {
  let out = '';
  let from = 0;
  starts.forEach((at, k) => {
    if (at <= from || at >= keep || k > 0xff) return;
    if (!SPACE.test(text[at]!)) return;
    const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
    if (!/[\p{L}\p{N}]/u.test(line.replace(/^\s*(?:[-*+>]|\d{1,9}[.)]|#{1,6})\s*/, ''))) return;
    if (FENCE.test(line)) return;
    out += text.slice(from, at) + String.fromCharCode(FADE_MARK_BASE + k);
    from = at;
  });
  return out + text.slice(from);
}
