'use client';

import type { ProviderId } from '@pocket-agent/protocol';
import { useSyncExternalStore } from 'react';

/**
 * What was typed in New chat but not sent, kept in this browser per PC and folder (like the app):
 * leaving and coming back keeps it, and the chat list shows it as a draft.
 */
export interface NewChatDraft {
  text: string;
  /** The agent picked for it. */
  provider?: ProviderId;
  /** When it was last changed (ms): its time in the chat list. */
  at: number;
}

const KEY = 'pocket-agent:new-chat-draft:';
const draftKey = (deviceId: string, path: string) => `${KEY}${deviceId}:${path}`;

const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, NewChatDraft> | null = null;
const EMPTY: ReadonlyMap<string, NewChatDraft> = new Map();

/** Every saved draft, by `deviceId:path`. */
function read(): ReadonlyMap<string, NewChatDraft> {
  const out = new Map<string, NewChatDraft>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(KEY)) continue;
      try {
        const d = JSON.parse(localStorage.getItem(k) ?? '') as NewChatDraft;
        if (d.text?.trim()) out.set(k.slice(KEY.length), d);
      } catch {
        /* unreadable: dropped */
      }
    }
  } catch {
    /* storage blocked */
  }
  return out;
}

const emit = () => {
  snapshot = null;
  listeners.forEach((l) => l());
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab typed or sent one.
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key.startsWith(KEY)) emit();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The draft for a folder on a PC, as saved now. */
export function getNewChatDraft(deviceId: string, path: string): Partial<NewChatDraft> {
  try {
    return JSON.parse(localStorage.getItem(draftKey(deviceId, path)) ?? '{}') as Partial<NewChatDraft>;
  } catch {
    return {};
  }
}

/** Saves (or, with no text, forgets) the draft for a folder on a PC. */
export function saveNewChatDraft(
  deviceId: string,
  path: string,
  draft: { text: string; provider?: ProviderId },
): void {
  try {
    if (!draft.text.trim()) localStorage.removeItem(draftKey(deviceId, path));
    else localStorage.setItem(draftKey(deviceId, path), JSON.stringify({ ...draft, at: Date.now() }));
  } catch {
    /* storage full or blocked: the text just isn't kept */
  }
  emit();
}

/** The PC and folder of a draft key from `useNewChatDrafts`. */
export function parseNewChatDraftKey(key: string): { deviceId: string; path: string } | null {
  // Device ids have no ':'; the path may (C:\…), so only the first one splits.
  const i = key.indexOf(':');
  return i > 0 ? { deviceId: key.slice(0, i), path: key.slice(i + 1) } : null;
}

/** Every New chat draft (live), for the chat list. Empty while rendering on the server. */
export function useNewChatDrafts(): ReadonlyMap<string, NewChatDraft> {
  return useSyncExternalStore(
    subscribe,
    () => (snapshot ??= read()),
    () => EMPTY,
  );
}
