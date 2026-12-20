import { BackendToWeb } from '@pocket-agent/protocol';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import { z } from 'zod';
import { ApiClientError, apiRequest, WS_URL } from '@/lib/api';

const WsTicket = z.object({ ticket: z.string().min(1) });

/** The server sends a keepalive every 25 s; this long without any frame means the connection died silently. */
const SILENT_MS = 70_000;
/** How many recent event ids are kept to drop a repeat (a reconnect or a second API instance can resend one). */
const SEEN_MAX = 300;

/** `null` = resync: we (re)connected and may have missed events, so refresh everything. */
type Listener = (event: BackendToWeb | null) => void;
export type LiveState = 'connecting' | 'live' | 'reconnecting';

interface LiveApi {
  state: LiveState;
  subscribe(listener: Listener): () => void;
}

const LiveContext = createContext<LiveApi | null>(null);

/** Everything but the background counts as the foreground (`unknown` at a cold start, too). */
export const foreground = (state: string | null | undefined = AppState.currentState) =>
  state !== 'background';

/**
 * One WebSocket to `/ws/client` while the app is in the foreground (opened with a one-time
 * ticket). Server → app only: events say *what changed*; screens re-fetch what they show. Screens
 * also poll slowly as a fallback, so a dropped socket never leaves the UI stale for long.
 */
export function LiveProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<LiveState>('connecting');
  const listeners = useRef(new Set<Listener>());

  useEffect(() => {
    let ws: WebSocket | null = null;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    // Connected unless the app is in the background. At a cold start Android can report the state
    // as unknown for a moment: that counts as the foreground (waiting for "active" would leave the
    // app without live updates until it is backgrounded and reopened).
    let active = foreground(AppState.currentState);
    // Each connect() gets a number; only the latest may open a socket (a quick trip to the
    // background and back can leave an older one still waiting for its ticket).
    let generation = 0;
    // When the last frame arrived, and whether this server sends keepalives (an older one doesn't: then a quiet
    // connection is not a dead one).
    let lastFrame = 0;
    let keepalives = false;
    const seen = new Set<string>();

    const scheduleRetry = () => {
      if (disposed || !active) return;
      setState('reconnecting');
      const delay = Math.min(30_000, 1000 * 2 ** attempt++) * (0.5 + Math.random() / 2);
      retry = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      clearTimeout(retry);
      const mine = ++generation;
      let ticket: string;
      try {
        ticket = (await apiRequest('/ws/tickets', WsTicket, { method: 'POST' })).ticket;
      } catch (err) {
        if (disposed || (err instanceof ApiClientError && err.status === 401)) return; // signed out
        return scheduleRetry();
      }
      if (disposed || !active || mine !== generation) return;
      ws?.close();
      const socket = new WebSocket(`${WS_URL}?ticket=${encodeURIComponent(ticket)}`);
      ws = socket;
      socket.onopen = () => {
        attempt = 0;
        lastFrame = Date.now();
        keepalives = false;
        setState('live');
        // Anything may have changed while we were away.
        listeners.current.forEach((l) => l(null));
      };
      socket.onmessage = (m) => {
        lastFrame = Date.now();
        try {
          const raw: unknown = JSON.parse(String(m.data));
          if (raw && typeof raw === 'object' && 'keepalive' in raw) {
            keepalives = true;
            return;
          }
          // The server lost events (its Redis was down): refresh everything, as after a reconnect.
          if (raw && typeof raw === 'object' && 'resync' in raw) {
            listeners.current.forEach((l) => l(null));
            return;
          }
          const parsed = BackendToWeb.safeParse(raw);
          if (!parsed.success) return;
          // The same event twice (a resend after a reconnect) is handled once.
          if (seen.has(parsed.data.eventId)) return;
          seen.add(parsed.data.eventId);
          if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!);
          listeners.current.forEach((l) => l(parsed.data));
        } catch {
          /* ignore malformed frames */
        }
      };
      socket.onclose = (e) => {
        // A socket closed on purpose (background, replaced) doesn't schedule a reconnect.
        if (ws !== socket) return;
        ws = null;
        if (disposed || e.code === 4401) return; // signed out: the auth layer takes over
        scheduleRetry();
      };
    };

    // Phones suspend sockets in the background: close on the way out, reconnect on the way back.
    const sub = AppState.addEventListener('change', (next) => {
      const now = foreground(next);
      if (now === active) return;
      active = now;
      if (!active) {
        clearTimeout(retry);
        generation++; // a connect() still waiting for its ticket gives up
        const closing = ws;
        ws = null;
        closing?.close();
        // Not live any more: screens poll again until the socket is back.
        setState('reconnecting');
      } else {
        attempt = 0;
        void connect();
      }
    });

    // A connection that died without closing (a network switch, a sleeping radio) would leave the app "live"
    // with nothing arriving and no polling: past SILENT_MS of silence it is dropped and reconnected.
    const watchdog = setInterval(() => {
      if (!active || !ws || !keepalives || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastFrame < SILENT_MS) return;
      const dead = ws;
      ws = null;
      dead.close();
      scheduleRetry();
    }, 15_000);

    if (active) void connect();
    return () => {
      disposed = true;
      clearInterval(watchdog);
      sub.remove();
      clearTimeout(retry);
      const closing = ws;
      ws = null;
      closing?.close();
    };
  }, []);

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);
  const api = useMemo<LiveApi>(() => ({ state, subscribe }), [state, subscribe]);

  return <LiveContext.Provider value={api}>{children}</LiveContext.Provider>;
}

export function useLiveState(): LiveState {
  return useContext(LiveContext)?.state ?? 'connecting';
}

/** The live connection's state, or null where there is none (signed out: sign-in screens). */
export function useLiveConnection(): LiveState | null {
  return useContext(LiveContext)?.state ?? null;
}

/**
 * Calls `onChange` when a matching live event arrives, and after every reconnect. A burst (Claude
 * streaming tool steps) is throttled: the first event refreshes soon, then at most once every
 * `everyMs`, with a last refresh after the burst so nothing is missed.
 */
export function useLiveRefresh(
  onChange: () => void,
  filter: (e: BackendToWeb) => boolean = () => true,
  everyMs = 1000,
) {
  const subscribe = useContext(LiveContext)?.subscribe;
  const cb = useRef(onChange);
  const match = useRef(filter);
  useEffect(() => {
    cb.current = onChange;
    match.current = filter;
  });
  useEffect(() => {
    if (!subscribe) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const run = () => {
      timer = undefined;
      last = Date.now();
      cb.current();
    };
    const unsubscribe = subscribe((e) => {
      // A reply draft changes nothing stored: nothing to fetch again for it.
      if (e?.eventType === 'agent.output.draft') return;
      if (e && !match.current(e)) return;
      if (timer) return; // a refresh is already due and will see this event too
      // Events often come in twos (status + event): a short wait catches the pair in one fetch.
      timer = setTimeout(run, Math.max(150, last + everyMs - Date.now()));
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribe, everyMs]);
}

/** Calls `onEvent` with each live event as it arrives (no batching, unlike useLiveRefresh). */
export function useLiveEvents(onEvent: (e: BackendToWeb) => void) {
  const subscribe = useContext(LiveContext)?.subscribe;
  const cb = useRef(onEvent);
  useEffect(() => {
    cb.current = onEvent;
  });
  useEffect(() => {
    if (!subscribe) return;
    return subscribe((e) => {
      if (e) cb.current(e);
    });
  }, [subscribe]);
}
