import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

/**
 * Connecting a connector from inside a chat (a connection card, the email drawer): what was asked, where, and how
 * far it got. Kept on this phone, so the chat it started in can always be found again: the sign-in opens a browser
 * tab over the app and normally hands back to the same screen, but Android may close the app meanwhile. Then the
 * sign-in's return link (or the next start) brings the owner back to that chat, at that message, with the card
 * saying what happened. One record per place it was asked from (`key`); every chat card and drawer uses this, so a
 * connection the agent asks for (P2) comes back the same way.
 */

/** What to connect: a verified connector by its template, or a listed server from Browse. */
export type ConnectTarget =
  { kind: 'template'; template: string } | { kind: 'listing'; id: string; title: string; url: string };

export type ConnectStage =
  /** Being added, or its sign-in is open in the browser. */
  | 'connecting'
  /** Handed to its connector screen (a key to paste, a code to enter): it comes back here when connected. */
  | 'finishing'
  | 'connected'
  /** The app was closed while signing in: the sign-in can't be finished, it is started again. */
  | 'interrupted'
  | 'failed';

export interface ConnectIntent {
  /** Where it was asked from: `<chat>|<place>` (e.g. `…|email:<message key>`). */
  key: string;
  chatId: string;
  deviceId: string;
  target: ConnectTarget;
  /** The chat row it belongs to: the chat scrolls back to it when reopened. */
  focusKey: string;
  stage: ConnectStage;
  /** The connection made for it, once added. */
  integrationId?: string;
  error?: string;
  /** The sign-in was refused as a duplicate of this turned-off connection (same verified email): offer to turn it on. */
  turnOn?: string;
  /** The app run it started in: one from an earlier run can't still be signing in. */
  run: string;
  at: number;
}

const KEY = 'pocket-agent:connect-intents';
/** Long enough to finish a sign-in and come back, short enough that an old drawer never reopens by surprise. */
const KEEP_MS = 30 * 60_000;
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

let intents: ConnectIntent[] = [];
const listeners = new Set<() => void>();
let loaded: Promise<void> | null = null;

const fresh = (i: ConnectIntent) => Date.now() - i.at < KEEP_MS;
/** Signing in when an earlier app run ended: that sign-in is gone with it. */
const settled = (i: ConnectIntent): ConnectIntent =>
  i.run !== RUN && i.stage === 'connecting' ? { ...i, stage: 'interrupted' } : i;

function save(next: ConnectIntent[]) {
  intents = next.filter(fresh);
  void AsyncStorage.setItem(KEY, JSON.stringify(intents)).catch(() => undefined);
  listeners.forEach((l) => l());
}

/** Reads the saved records once (before anything is decided from them). */
export function loadConnectIntents(): Promise<void> {
  loaded ??= (async () => {
    const raw = await AsyncStorage.getItem(KEY).catch(() => null);
    try {
      const saved = raw ? (JSON.parse(raw) as ConnectIntent[]) : [];
      const here = new Set(intents.map((i) => i.key));
      intents = [...saved.filter((i) => !here.has(i.key)).map(settled), ...intents].filter(fresh);
    } catch {
      /* unreadable: dropped */
    }
    listeners.forEach((l) => l());
  })();
  return loaded;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  void loadConnectIntents();
  return () => {
    listeners.delete(listener);
  };
}

export const connectIntentKey = (chatId: string, place: string) => `${chatId}|${place}`;

export function getConnectIntent(key: string): ConnectIntent | undefined {
  const found = intents.find((i) => i.key === key);
  return found && fresh(found) ? found : undefined;
}

/** Starts (or restarts) one: a new record for that place, in this app run. */
export function beginConnectIntent(
  i: Omit<ConnectIntent, 'stage' | 'run' | 'at' | 'integrationId' | 'error' | 'turnOn'>,
): void {
  save([...intents.filter((x) => x.key !== i.key), { ...i, stage: 'connecting', run: RUN, at: Date.now() }]);
}

export function updateConnectIntent(key: string, change: Partial<Omit<ConnectIntent, 'key' | 'run'>>): void {
  if (!intents.some((i) => i.key === key)) return;
  save(intents.map((i) => (i.key === key ? { ...i, ...change, at: Date.now() } : i)));
}

/** Done with it (sent, dismissed, or "Not now"). */
export function clearConnectIntent(key: string): void {
  if (intents.some((i) => i.key === key)) save(intents.filter((i) => i.key !== key));
}

/** The one being signed in most recently (where a sign-in's return link takes the owner back to). */
export function latestConnectIntent(): ConnectIntent | undefined {
  return intents
    .filter((i) => fresh(i) && (i.stage === 'connecting' || i.stage === 'interrupted'))
    .sort((a, b) => b.at - a.at)[0];
}

/** One place's record (live), once the saved ones have been read. */
export function useConnectIntent(key: string): ConnectIntent | undefined {
  return useSyncExternalStore(subscribe, () => getConnectIntent(key));
}
