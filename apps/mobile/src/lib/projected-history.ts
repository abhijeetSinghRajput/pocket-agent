import { Platform } from 'react-native';

import { appendProjectedPage, refreshProjectedHistory } from '@pocket-agent/core';
import { ChatHistoryPage } from '@pocket-agent/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiClientError, apiRequest } from '@/lib/api';
import { foreground, useLiveState } from '@/lib/live';

const enabled = Platform.OS === 'android' && process.env.EXPO_PUBLIC_PROJECTED_CHAT_HISTORY === 'true';

export function useProjectedHistory(id: string) {
  const client = useQueryClient();
  const key = ['projected-chat-history', id];
  const path = `/sessions/${id}/messages`;
  const loading = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While live, the chat's live events refresh it (refreshHead); it polls only while preparing or not live.
  const live = useLiveState() === 'live';
  const query = useQuery({
    queryKey: key,
    enabled,
    queryFn: async ({ signal }) => {
      try {
        return await refreshProjectedHistory(
          (params) => apiRequest(`${path}?${params}`, ChatHistoryPage, { signal }),
          client.getQueryData<ChatHistoryPage>(key),
        );
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 404) return { status: 'disabled' } as const;
        throw err;
      }
    },
    refetchInterval: (value) => {
      if (!foreground()) return false;
      if (value.state.data?.status === 'preparing') return 1500;
      return value.state.data?.status === 'ready' && !loading.current && !live ? 5000 : false;
    },
    staleTime: 0,
  });
  const data = enabled && query.data?.status === 'ready' ? query.data : undefined;
  const useLegacy = !enabled || (!data && (query.data?.status === 'disabled' || query.isError));

  async function loadMore() {
    if (!data?.nextCursor || loading.current) return;
    loading.current = true;
    setLoadingMore(true);
    setError(null);
    try {
      let current = data;
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = current.nextCursor;
        if (!before) return;
        const older = await apiRequest(`${path}?${new URLSearchParams({ before })}`, ChatHistoryPage);
        if (older.status === 'ready' && older.revision === current.revision) {
          await client.cancelQueries({ queryKey: key, exact: true });
          client.setQueryData<ChatHistoryPage>(key, (latest) =>
            latest?.status === 'ready' && latest.revision === older.revision && latest.nextCursor === before
              ? appendProjectedPage(latest, older)
              : latest,
          );
          return;
        }
        const refreshed = (await query.refetch()).data;
        if (refreshed?.status !== 'ready') return;
        current = refreshed;
      }
      setError('History changed while loading. Try again.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      loading.current = false;
      setLoadingMore(false);
    }
  }
  return {
    data,
    useLegacy,
    loadMore,
    loadingMore,
    error,
    refreshHead: () => {
      if (enabled && data && !loading.current) void query.refetch();
    },
  };
}
