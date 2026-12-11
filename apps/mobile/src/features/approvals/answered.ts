import { useSyncExternalStore } from 'react';

/**
 * Answers sent from this phone to Claude's questions, by the question's request id (its tool call):
 * the chat's question card shows them as soon as they are sent, instead of an empty card until the
 * PC reports the answers a few seconds later. Kept for this run of the app only; the PC's answers
 * replace them once they arrive.
 */
const sent = new Map<string, Record<string, string>>();
const listeners = new Set<() => void>();

export function rememberAnswers(requestId: string, answers: Record<string, string>): void {
  sent.set(requestId, answers);
  if (sent.size > 100) sent.delete(sent.keys().next().value!);
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The answers sent from this phone to this question, if any. */
export function useSentAnswers(requestId: string | undefined): Record<string, string> | undefined {
  return useSyncExternalStore(subscribe, () => (requestId ? sent.get(requestId) : undefined));
}
