import {
  SHELLS_MIN_AGENT_VERSION,
  ShellsResponse,
  versionBelow,
  type DeviceDto,
  type ShellInfo,
} from '@pocket-agent/protocol';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { apiRequest } from '@/lib/api';
import { useLiveEvents, useLiveRefresh, useLiveState } from '@/lib/live';

/**
 * Live shells of a chat (long commands on the PC; see the PC's shells.ts). The list follows
 * `shell.updated` events; a shell's output is asked for when it is opened, then arrives live while
 * it stays open (the watch is renewed every 30 s, which also fills any gap).
 */

/** Kept in the app per open shell (the newest part). */
const KEEP = 200_000;
const RENEW_MS = 30_000;

const shellsPath = (deviceId: string, q: Record<string, string | number | boolean | undefined>) => {
  const params = Object.entries(q)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `/devices/${deviceId}/shells${params ? `?${params}` : ''}`;
};

const RUNNING_SHELL_SESSIONS = ['running-shell-sessions'] as const;

/** One shell snapshot per reachable PC feeds the chat list, keyed by its external session IDs. */
export function useRunningShellSessions(devices: DeviceDto[] | null) {
  const client = useQueryClient();
  const live = useLiveState() === 'live';
  const online = (devices ?? []).filter(
    (d) => d.status === 'Online' && !versionBelow(d.agentVersion, SHELLS_MIN_AGENT_VERSION),
  );
  const snapshots = useQueries({
    queries: online.map(({ id }) => ({
      queryKey: [...RUNNING_SHELL_SESSIONS, id],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { shells } = await apiRequest(shellsPath(id, {}), ShellsResponse, { signal });
        return [
          ...new Set(shells.flatMap((s) => (s.status === 'running' && s.sessionId ? [s.sessionId] : []))),
        ];
      },
      staleTime: 0,
      retry: false,
      refetchInterval: live ? false : 15_000,
    })),
  });
  useLiveRefresh(
    () => {
      const filter = { queryKey: RUNNING_SHELL_SESSIONS };
      // Restart even an initial request so a snapshot taken before the live event cannot win.
      void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
    },
    (e) => e.eventType === 'shell.updated' && Boolean(e.payload.sessionId),
  );

  return new Map(online.map(({ id }, i) => [id, snapshots[i]?.isError ? [] : (snapshots[i]?.data ?? [])]));
}

/** A chat's shells, newest first. Empty while unknown or when the PC can't have any. */
export function useShells(deviceId: string, sessionId: string) {
  const client = useQueryClient();
  const live = useLiveState() === 'live';
  const queryKey = ['chat-shells', deviceId, sessionId];
  const query = useQuery({
    queryKey,
    enabled: Boolean(sessionId),
    queryFn: ({ signal }) =>
      apiRequest(shellsPath(deviceId, { sessionId }), ShellsResponse, { signal }).then((r) => r.shells),
    staleTime: 0,
    retry: false,
    refetchInterval: live ? false : 15_000,
  });
  useLiveRefresh(
    () => {
      const filter = { queryKey, exact: true };
      void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
    },
    (e) =>
      (e.eventType === 'shell.updated' &&
        e.payload.deviceId === deviceId &&
        e.payload.sessionId === sessionId) ||
      (e.eventType === 'device.status.changed' && e.deviceId === deviceId),
  );
  return { shells: query.isError ? [] : (query.data ?? []) };
}

export type ShellView =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; text: string; info: ShellInfo | null };

/** One shell's output while it is on screen. */
export function useShellOutput(deviceId: string, shellId: string | null) {
  const [view, setView] = useState<ShellView>({ status: 'loading' });
  // Output held: `text` starts at offset `base`; `next` is where the PC's output ends so far.
  const held = useRef({ base: 0, text: '', next: 0 });
  const busy = useRef(false);

  const put = useCallback((offset: number, text: string) => {
    const h = held.current;
    const end = h.base + h.text.length;
    if (offset > end) {
      // A gap (older output we don't have): start again from here.
      h.base = offset;
      h.text = text;
    } else {
      h.text += text.slice(end - offset);
    }
    if (h.text.length > KEEP) {
      h.base += h.text.length - KEEP;
      h.text = h.text.slice(-KEEP);
    }
    h.next = Math.max(h.next, h.base + h.text.length);
  }, []);

  const fetchFrom = useCallback(
    async (from: number) => {
      if (!shellId || busy.current) return;
      busy.current = true;
      try {
        const r = await apiRequest(shellsPath(deviceId, { shellId, from, watch: 1 }), ShellsResponse);
        if (r.output) put(r.output.offset, r.output.text);
        const info = r.shells.find((s) => s.shellId === shellId) ?? null;
        setView({ status: 'ready', text: held.current.text, info });
      } catch (err) {
        setView((v) => (v.status === 'ready' ? v : { status: 'error', error: (err as Error).message }));
      } finally {
        busy.current = false;
      }
    },
    [deviceId, shellId, put],
  );

  useEffect(() => {
    held.current = { base: 0, text: '', next: 0 };
    setView({ status: 'loading' });
    if (!shellId) return;
    void fetchFrom(0);
    // Renewing the watch also brings anything missed.
    const t = setInterval(() => void fetchFrom(held.current.next), RENEW_MS);
    return () => clearInterval(t);
  }, [shellId, fetchFrom]);

  useLiveEvents((e) => {
    if (!shellId || e.payload === undefined) return;
    if (e.eventType === 'shell.output' && e.payload.shellId === shellId && e.payload.deviceId === deviceId) {
      const h = held.current;
      if (e.payload.offset > h.base + h.text.length) {
        void fetchFrom(h.base + h.text.length);
        return;
      }
      put(e.payload.offset, e.payload.text);
      setView((v) => ({
        status: 'ready',
        text: held.current.text,
        info: v.status === 'ready' ? v.info : null,
      }));
    }
    if (e.eventType === 'shell.updated' && e.payload.shellId === shellId && e.payload.deviceId === deviceId) {
      const { deviceId: _d, ...info } = e.payload;
      setView((v) => ({ status: 'ready', text: v.status === 'ready' ? v.text : held.current.text, info }));
      // Ended: pick up the last of its output.
      if (info.status !== 'running') void fetchFrom(held.current.base + held.current.text.length);
    }
  });

  return view;
}

export async function stopShell(deviceId: string, shellId: string): Promise<void> {
  await apiRequest(`/devices/${deviceId}/shells/${shellId}/stop`, z.object({ stopped: z.boolean() }), {
    method: 'POST',
  });
}
