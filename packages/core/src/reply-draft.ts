import type { ChatItem } from './chat.js';

type Assistant = Extract<ChatItem, { kind: 'assistant' }>;

/** The reply an agent is writing right now (M10), as the app shows it until its final form arrives. */
export interface ReplyDraft {
  key: string;
  text: string;
  at: string;
  /** Replies already in the chat when this draft began: none of them can be its final form. */
  before: ReadonlySet<string>;
  updated: number;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Two texts that begin the same way (one is the start of the other, give or take spacing). */
export function sameStart(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  const k = Math.min(x.length, y.length, 160);
  return k > 0 && x.slice(0, k) === y.slice(0, k);
}

/** The replies after the last message sent: the ones a draft of this turn can turn into. */
export function turnReplies(items: readonly ChatItem[]): Assistant[] {
  const out: Assistant[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user' && !it.local) break;
    if (it.kind === 'assistant') out.push(it);
  }
  return out;
}

/**
 * The draft after a live update with `text` (all of the reply so far): null when it was dropped
 * (empty text) or its final form is already in the chat (a late update); the same draft grown;
 * or a new one (another reply started).
 */
export function nextDraft(
  prev: ReplyDraft | null,
  text: string,
  history: readonly ChatItem[],
  make: () => { key: string; at: string; now: number },
): ReplyDraft | null {
  if (!text.trim()) return null;
  if (turnReplies(history).some((r) => sameStart(r.text, text))) return null;
  const { key, at, now } = make();
  if (prev && sameStart(prev.text, text)) return { ...prev, text, updated: now };
  return { key, text, at, before: new Set(turnReplies(history).map((r) => r.key)), updated: now };
}

/** The draft's final form, once it is in the chat. */
export function draftFinal(draft: ReplyDraft | null, history: readonly ChatItem[]): Assistant | undefined {
  return draft
    ? turnReplies(history).find((r) => !draft.before.has(r.key) && sameStart(r.text, draft.text))
    : undefined;
}
