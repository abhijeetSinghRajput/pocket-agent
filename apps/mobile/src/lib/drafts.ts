import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AttachmentRef, ProviderId } from '@pocket-agent/protocol';
import { useSyncExternalStore } from 'react';

/**
 * Unsent messages, one per chat, kept on this phone: the text and the files already uploaded for
 * it. Leaving a chat (or the app) keeps them; the chat list shows a chat's draft as its preview.
 */

/** A file uploaded for a draft: what the server stored, and the picked file (for its preview). */
export interface DraftAttachment {
  ref: AttachmentRef;
  file: { uri: string; name: string; mime: string; size: number };
  /** The server drops uploads nobody sent after an hour: older ones are left out. */
  uploadedAt: number;
}
export interface Draft {
  text: string;
  files: DraftAttachment[];
  /** When it was last changed (ms): the chat list's time for a chat not started yet. */
  at?: number;
  /** A chat not started yet: the agent picked for it. */
  provider?: ProviderId;
}

/** A chat not started yet is kept under the PC and folder it will start in. */
const NEW_CHAT = 'new:';
export const newChatDraftKey = (deviceId: string, path: string) => `${NEW_CHAT}${deviceId}:${path}`;

/** The PC and folder of a not-started chat's draft (null for an open chat's draft). */
export function parseNewChatDraftKey(key: string): { deviceId: string; path: string } | null {
  if (!key.startsWith(NEW_CHAT)) return null;
  const rest = key.slice(NEW_CHAT.length);
  // Device ids have no ':'; the path may (C:\…), so only the first one splits.
  const i = rest.indexOf(':');
  return i > 0 ? { deviceId: rest.slice(0, i), path: rest.slice(i + 1) } : null;
}

const KEY = 'pocket-agent:chat-draft:';
/** The text-only drafts of earlier versions (moved over on first read). */
const OLD_KEY = 'pocket-agent:draft:';
/** Uploads older than this are left out of a draft (the server removes unsent ones after 1 h). */
const FILES_KEEP_MS = 55 * 60_000;

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
let snapshot = new Map(drafts);
let loaded: Promise<void> | null = null;
/** Whether the saved drafts have been read (a chat must not overwrite one before that). */
let ready = false;

const emit = () => {
  snapshot = new Map(drafts);
  listeners.forEach((l) => l());
};

const isEmpty = (d: Draft) => !d.text.trim() && !d.files.length;

/** Reads every saved draft once (and moves text-only ones from the old key). */
function load(): Promise<void> {
  loaded ??= (async () => {
    const keys = (await AsyncStorage.getAllKeys().catch(() => [] as readonly string[])).filter(
      (k) => k.startsWith(KEY) || k.startsWith(OLD_KEY),
    );
    const pairs = await AsyncStorage.multiGet(keys).catch(() => [] as readonly [string, string | null][]);
    const now = Date.now();
    for (const [k, raw] of pairs) {
      if (!raw) continue;
      if (k.startsWith(KEY)) {
        try {
          const d = JSON.parse(raw) as Draft;
          const files = (d.files ?? []).filter((f) => now - f.uploadedAt < FILES_KEEP_MS);
          if (!drafts.has(k.slice(KEY.length)) && (d.text || files.length))
            drafts.set(k.slice(KEY.length), { ...d, files });
        } catch {
          /* unreadable: dropped */
        }
      } else {
        const id = k.slice(OLD_KEY.length);
        if (!drafts.has(id)) {
          drafts.set(id, { text: raw, files: [] });
          void AsyncStorage.setItem(KEY + id, JSON.stringify(drafts.get(id))).catch(() => undefined);
        }
        void AsyncStorage.removeItem(k).catch(() => undefined);
      }
    }
    ready = true;
    emit();
  })();
  return loaded;
}

/** A chat's draft as saved now. */
export const getDraft = (sessionId: string): Draft => drafts.get(sessionId) ?? { text: '', files: [] };

/** Saves (or, empty, forgets) a chat's draft. */
export function saveDraft(sessionId: string, draft: Draft): void {
  if (isEmpty(draft)) {
    if (!drafts.delete(sessionId)) return;
    void AsyncStorage.removeItem(KEY + sessionId).catch(() => undefined);
  } else {
    const stamped = { ...draft, at: Date.now() };
    drafts.set(sessionId, stamped);
    void AsyncStorage.setItem(KEY + sessionId, JSON.stringify(stamped)).catch(() => undefined);
  }
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  void load();
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Files to put back in a chat's open message box (a sent message taken back to edit). The box
 * reads its saved files only when it opens, so these are handed over separately.
 */
const putBack = new Map<string, DraftAttachment[]>();

export function putBackFiles(sessionId: string, files: DraftAttachment[]): void {
  if (!files.length) return;
  putBack.set(sessionId, [...(putBack.get(sessionId) ?? []), ...files]);
  emit();
}

/** The files waiting to go back in the box (taken: each is handed over once). */
export function takePutBack(sessionId: string): DraftAttachment[] {
  const files = putBack.get(sessionId) ?? [];
  putBack.delete(sessionId);
  return files;
}

/** Files waiting to go back in a chat's message box (live). */
export function usePutBack(sessionId: string): DraftAttachment[] | undefined {
  return useSyncExternalStore(subscribe, () => putBack.get(sessionId));
}

/** Every chat's draft (live): for the chat list. */
export function useDrafts(): ReadonlyMap<string, Draft> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** One chat's draft (live), and whether the saved drafts have been read yet. */
export function useDraft(sessionId: string): { draft: Draft | undefined; ready: boolean } {
  const all = useDrafts();
  return { draft: all.get(sessionId), ready: useSyncExternalStore(subscribe, () => ready) };
}
