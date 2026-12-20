import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { useLiveState } from '@/lib/live';

/**
 * One cache for the whole app (TanStack Query). Screens that ask for the same data (pending
 * approvals in the tab bar, the chat list, the approval sheet) share one request, and going back
 * to a screen shows its cached data at once instead of fetching again.
 */
export function QueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => {
    const c = new QueryClient({
      defaultOptions: {
        queries: { staleTime: 60_000, gcTime: 10 * 60_000, retry: 1, refetchOnWindowFocus: true },
      },
    });
    // A chat's conversation (useEventFeed) stays longer: going back to a chat is common.
    c.setQueryDefaults(['feed'], { gcTime: 30 * 60_000 });
    return c;
  });
  // "Window focus" on a phone is the app coming back to the foreground.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => focusManager.setFocused(s === 'active'));
    return () => sub.remove();
  }, []);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export type PollState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: string | null }
  | { status: 'error'; data: null; error: string };

/** When a refresh last started a fetch, by query key: refreshes moments apart are one burst (one event). */
const refreshStarted = new Map<string, number>();
const SAME_BURST_MS = 100;

/**
 * Cached API data under `key`. While live updates are connected there is no polling at all: live
 * events call `refresh()`; only when the live connection is down does it poll every `intervalMs`.
 * Keeps the last good data when a refresh fails and reports the error alongside it.
 */
export function usePoll<T>(
  key: QueryKey,
  fetcher: (signal: AbortSignal) => Promise<T>,
  /** Fallback polling while not live; `false`: never (loaded when shown, refreshed after a change). */
  intervalMs: number | false,
  /**
   * Also poll this often while live updates are connected (default: not at all). For lists where a missed live
   * update leaves the user stuck (a question from Claude that never opens), as a safety net.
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

  return { state, refresh, refreshing: q.isRefetching };
}
