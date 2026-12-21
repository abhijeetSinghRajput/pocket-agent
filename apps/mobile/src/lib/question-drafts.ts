import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * What was picked or typed on Claude's question before it was answered, one per question (by approval id), kept on
 * this phone: leaving the chat or the app keeps the choices and the "Other" words, like a chat's draft. Gone once
 * answered or skipped, and after a day (a question never waits that long).
 */

const KEY = 'pocket-agent:question-draft:';
const KEEP_MS = 24 * 60 * 60_000;

type Saved<T> = { at: number; picks: T };

const memory = new Map<string, Saved<unknown>>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** What this session already knows for the question (instant; null until read from storage). */
export function questionDraftNow<T>(id: string): T | null {
  const s = memory.get(id);
  return s && Date.now() - s.at < KEEP_MS ? (s.picks as T) : null;
}

/** The saved picks for the question, read from storage the first time. */
export async function loadQuestionDraft<T>(id: string): Promise<T | null> {
  const known = questionDraftNow<T>(id);
  if (known) return known;
  try {
    const raw = await AsyncStorage.getItem(KEY + id);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Saved<T>;
    if (Date.now() - saved.at >= KEEP_MS) {
      void AsyncStorage.removeItem(KEY + id);
      return null;
    }
    memory.set(id, saved);
    return saved.picks;
  } catch {
    return null;
  }
}

/** Keeps the picks (written to storage a moment after the last change, not on every key press). */
export function saveQuestionDraft<T>(id: string, picks: T) {
  memory.set(id, { at: Date.now(), picks });
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      const s = memory.get(id);
      if (s) void AsyncStorage.setItem(KEY + id, JSON.stringify(s)).catch(() => {});
    }, 400),
  );
}

/** The question was answered or skipped: nothing to keep. */
export function clearQuestionDraft(id: string) {
  memory.delete(id);
  clearTimeout(timers.get(id));
  timers.delete(id);
  void AsyncStorage.removeItem(KEY + id).catch(() => {});
}
