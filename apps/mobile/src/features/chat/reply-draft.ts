import { draftFinal, nextDraft, type ChatItem, type ReplyDraft } from '@pocket-agent/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveConnection, useLiveEvents } from '@/lib/live';

/** How long a draft stays once the agent stopped working without its final reply arriving. */
const STALE_MS = 8000;

let counter = 0;

/**
 * The reply the agent is writing right now (M10), from the live `agent.output.draft` events: shown
 * as the chat's last reply until its final form arrives with the conversation. In the render where
 * that happens the draft is gone and the final reply takes over the draft's row key, so the row
 * stays in place (no second copy, no new row rising in). Never stored anywhere.
 */
export function useReplyDraft(sessionId: string, history: readonly ChatItem[], working: boolean) {
  const [draft, setDraft] = useState<ReplyDraft | null>(null);
  /** Final replies that took a draft's place → that draft's row key (kept while the chat is open). */
  const [took, setTook] = useState<ReadonlyMap<string, string>>(() => new Map());
  const historyRef = useRef(history);
  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  useLiveEvents((e) => {
    if (e.eventType !== 'agent.output.draft' || e.sessionId !== sessionId) return;
    const text = e.payload.text;
    const make = () => ({ key: `draft-${++counter}`, at: new Date().toISOString(), now: Date.now() });
    setDraft((prev) => nextDraft(prev, text, historyRef.current, make));
  });

  // A lost connection may have missed the end: what was shown would be stale.
  const live = useLiveConnection() === 'live';
  const [wasLive, setWasLive] = useState(live);
  if (live !== wasLive) {
    setWasLive(live);
    if (!live) setDraft(null);
  }

  // The final reply, once it is in the conversation: from then on it has the draft's row.
  const final = useMemo(() => draftFinal(draft, history), [draft, history]);
  if (final && draft) {
    // Done in this render (React redraws before anything is shown), so no frame has both.
    setTook(new Map(took).set(final.key, draft.key));
    setDraft(null);
  }

  // Stopped without a final reply (and no word to drop it): it goes after a moment.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!draft || working) return;
    const t = setTimeout(() => setNow(Date.now()), STALE_MS + 50);
    return () => clearTimeout(t);
  }, [draft, working]);
  const stale = !!draft && !working && now - draft.updated > STALE_MS;

  const show = !!draft && !final && !stale;
  const key = show ? draft.key : undefined;
  const text = show ? draft.text : undefined;
  const at = show ? draft.at : undefined;
  /** The conversation with the draft as its last reply, and final replies keeping their draft's row. */
  const visible = useMemo(() => {
    const keyed: ChatItem[] = history.map((i) => {
      const row = i.kind === 'assistant' ? took.get(i.key) : undefined;
      return row ? { ...i, key: row } : i;
    });
    if (key && text !== undefined && at) keyed.push({ kind: 'assistant', key, at, text, live: true });
    return keyed;
  }, [history, took, key, text, at]);
  return { drafting: show, visible };
}
