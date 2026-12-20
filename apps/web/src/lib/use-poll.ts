'use client';

import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useLiveState } from '@/lib/live';

export type PollState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: string | null }
  | { status: 'error'; data: null; error: string };

/** When a refresh last started a fetch, by query key: refreshes moments apart are one burst (one event). */
const refreshStarted = new Map<string, number>();
const SAME_BURST_MS = 100;

/**
 * Cached API data (TanStack Query) under `key`. Every component using the same key shares one
 * request and one cache entry. While live updates are connected there is no polling at all: live
 * events call `refresh()`; only when the live connection is down does it poll every `intervalMs`.
 * Keeps the last good data when a refresh fails and reports the error alongside it.
 */
export function usePoll<T>(
  key: QueryKey,
  fetcher: (signal: AbortSignal) => Promise<T>,
  /** Fallback polling while not live; `false`: never (loaded when shown, refreshed after a change). */
  intervalMs: number | false,
  /**
   * Also poll this often while live (default: not at all): a safety net for what has no live event, or where a
   * missed one would leave the user stuck (approvals).
   */
  whileLiveMs?: number,
) {
  const live = useLiveState() === 'live';
  const client = useQueryClient();
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetcher(signal),
    refetchInterval: live ? (whileLiveMs ?? false) : intervalMs,
  });

  const keyJson = JSON.stringify(key);
  // Several components refreshing the same key at once share one request. A refresh asked while a fetch is already
  // running (one that may have started before the change it is for) fetches once more when that one ends, so a live
  // event or a reconnect is never answered with older data.
  const refresh = useCallback(async () => {
    const queryKey = JSON.parse(keyJson) as QueryKey;
    const filters = { queryKey, exact: true };
    const now = Date.now();
    const running = client.getQueryState(queryKey)?.fetchStatus === 'fetching';
    // A fetch another refresh started moments ago is for the same event (every screen part holding this list
    // refreshes on it): join it. One already running from before (a load, a poll, an earlier event) may predate
    // the change: one more after it.
    const sameBurst = running && now - (refreshStarted.get(keyJson) ?? 0) < SAME_BURST_MS;
    if (!running) refreshStarted.set(keyJson, now);
    await client.invalidateQueries(filters, { cancelRefetch: false });
    if (running && !sameBurst) {
      refreshStarted.set(keyJson, Date.now());
      await client.refetchQueries(filters, { cancelRefetch: false });
    }
  }, [client, keyJson]);

  const state = useMemo<PollState<T>>(() => {
    if (q.data !== undefined) {
      return { status: 'ready', data: q.data, error: q.error ? q.error.message : null };
    }
    if (q.error) return { status: 'error', data: null, error: q.error.message };
    return { status: 'loading', data: null, error: null };
  }, [q.data, q.error]);

  return { state, refresh };
}
