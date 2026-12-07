import { ShellsResponse, type ShellInfo } from '@pocket-agent/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { apiRequest } from '@/lib/api';
import { useLiveEvents } from '@/lib/live';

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

/** A chat's shells, newest first. Empty while unknown or when the PC can't have any. */
export function useShells(deviceId: string | undefined, sessionId: string | undefined) {
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const load = useCallback(async () => {
    if (!deviceId || !sessionId) return;
    try {
      const r = await apiRequest(shellsPath(deviceId, { sessionId }), ShellsResponse);
      setShells(r.shells);
    } catch {
      // Offline PC, an older agent, no answer: no shells to show.
    }
  }, [deviceId, sessionId]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);
  useLiveEvents((e) => {
    if (e.eventType !== 'shell.updated' || e.payload.deviceId !== deviceId) return;
    if (e.payload.sessionId !== sessionId) return;
    const { deviceId: _d, ...info } = e.payload;
    setShells((list) => {
      const rest = list.filter((s) => s.shellId !== info.shellId);
      return [info, ...rest].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    });
  });
  // The PC reconnected or the app came back: ask again.
  useLiveEvents((e) => {
    if (e.eventType === 'device.status.changed' && e.deviceId === deviceId && e.payload.status === 'Online')
      void load();
  });
  return { shells, reload: load };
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
