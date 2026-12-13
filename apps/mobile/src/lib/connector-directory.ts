import { ConnectorDetail, ConnectorDirectoryResponse } from '@pocket-agent/protocol';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { API_URL, apiRequest, authHeaders } from '@/lib/api';

/** One page of the connector directory (Milestone 9.3): 30 entries; the first page also has the category groups. */
const PAGE = 30;

/**
 * The connector directory for one PC, page by page (infinite scroll): verified connectors first, then the
 * hand-picked community list. A search or a category starts again from the top.
 */
export function useConnectorDirectory(deviceId: string, search: string, category: string | null) {
  return useInfiniteQuery({
    queryKey: ['connector-directory', deviceId, search, category ?? ''],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ deviceId, limit: String(PAGE) });
      if (search) params.set('search', search);
      if (category) params.set('category', category);
      if (pageParam) params.set('cursor', pageParam);
      return apiRequest(`/connectors?${params}`, ConnectorDirectoryResponse, { signal });
    },
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 60_000,
    // A new search or category keeps the current list on screen until its first page arrives.
    placeholderData: keepPreviousData,
  });
}

/** A Browse entry's detail page (`pa:<connector>` or `mcp:<listing>`), for this PC. */
export function useConnectorDetail(deviceId: string, id: string) {
  return useQuery({
    queryKey: ['connector-detail', deviceId, id],
    queryFn: ({ signal }) =>
      apiRequest(
        `/connectors/${encodeURIComponent(id)}/detail?${new URLSearchParams({ deviceId })}`,
        ConnectorDetail,
        { signal },
      ),
    staleTime: 10 * 60_000,
  });
}

/** A directory entry's icon, from our API (with this session; never from the publisher's site). */
export function directoryIconSource(icon: string) {
  return {
    uri: `${API_URL}/connector-icons/${encodeURIComponent(icon)}.png`,
    headers: authHeaders(),
    cacheKey: `connector-icon-${icon}`,
  };
}

/** The Browse icon of a server at this host (a connection added from Browse); 404 when the list has none. */
export function directoryHostIconSource(host: string) {
  return {
    uri: `${API_URL}/connector-icons/host/${encodeURIComponent(host)}.png`,
    headers: authHeaders(),
    cacheKey: `connector-host-icon-${host}`,
  };
}

export function directoryAliasIconSource(name: string) {
  return {
    uri: `${API_URL}/connector-icons/alias/${encodeURIComponent(name)}.png`,
    headers: authHeaders(),
    cacheKey: `connector-alias-icon-${name}`,
  };
}
