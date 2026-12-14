import { sameText, type ChatItem } from '@pocket-agent/core';
import { CommandResponse, type AttachmentRef, type CommandDto } from '@pocket-agent/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError, apiRequest } from '@/lib/api';
import { failedOffline, holdMessage } from '@/features/chat/waiting';
import { uploadAttachment, type PickedFile } from '@/features/chat/upload';
import type { PendingUpload } from '@/features/chat/use-draft-files';

/** A file of the message still uploading (or whose upload failed, to try again). */
interface Uploading {
  key: string;
  file: PickedFile;
  progress: number;
  /** The upload running now (none after it failed: a retry uploads the file again). */
  done?: Promise<AttachmentRef>;
}

/** A message on its way: what was sent, where, and how far it got. */
interface Outgoing {
  /** The idempotency key: sending it again can never run it twice. */
  key: string;
  path: string;
  body: Record<string, unknown>;
  text: string;
  files: AttachmentRef[];
  at: string;
  state: 'sending' | 'failed';
  error?: string;
  /** The command the server made of it, once it answered. */
  commandId?: string;
  /** Files still uploading: the message is posted once they are all stored. */
  uploads?: Uploading[];
}

/** A message to send: where, what, and its idempotency key (and files still uploading). */
export type OutgoingMessage = Pick<Outgoing, 'key' | 'path' | 'body' | 'text' | 'files'> & {
  uploads?: PendingUpload[];
};

/**
 * Messages sent from this chat, shown the moment they are sent (before the server answers) and
 * kept when they could not be sent, to send again. Each leaves once the chat lists the command
 * the server made of it. `send` and `retry` never change (the chat list doesn't redraw for them).
 */
export function useOutbox(on: {
  /** Where its messages go: one that can't go yet waits on this phone for them. */
  chat: { sessionId: string; deviceId: string };
  /** The server took it and passed it on (the command may still fail on the PC). */
  accepted: (command: CommandDto) => void;
  /** It can't go yet (no connection, or the PC is offline): it waits and goes by itself. */
  held: () => void;
  /** The server refused it: it stays, to send again. */
  failed: () => void;
}) {
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const handlers = useRef(on);
  const latest = useRef(outgoing);
  useEffect(() => {
    handlers.current = on;
    latest.current = outgoing;
  });

  const post = useCallback(async (sent: Outgoing) => {
    let o = sent;
    const update = (change: Partial<Outgoing>) =>
      setOutgoing((list) => list.map((x) => (x.key === o.key ? { ...x, ...change } : x)));
    update({ state: 'sending', error: undefined });
    // Files still uploading: wait for them (one that failed uploads again), then send them along.
    if (o.uploads?.length) {
      const progress = (key: string, value: number) =>
        setOutgoing((list) =>
          list.map((x) =>
            x.key === o.key
              ? { ...x, uploads: x.uploads?.map((u) => (u.key === key ? { ...u, progress: value } : u)) }
              : x,
          ),
        );
      for (const u of o.uploads) if (!u.done) progress(u.key, 0);
      const results = await Promise.allSettled(
        o.uploads.map(
          (u) => u.done ?? uploadAttachment(u.file, undefined, (value) => progress(u.key, value)),
        ),
      );
      const stored = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      const left = o.uploads.filter((_, i) => results[i]!.status === 'rejected');
      const files = [...o.files, ...stored];
      o = {
        ...o,
        files,
        body: { ...o.body, attachmentIds: files.map((f) => f.id) },
        // -1: not uploaded (the bubble says so); sending again uploads it anew.
        uploads: left.map((u) => ({ key: u.key, file: u.file, progress: -1 })),
      };
      const next = o;
      setOutgoing((list) => list.map((x) => (x.key === next.key ? next : x)));
      if (left.length) {
        const reason = (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
        update({ state: 'failed', error: (reason as Error)?.message ?? 'The upload failed.' });
        handlers.current.failed();
        return;
      }
      delete o.uploads;
    }
    const { chat } = handlers.current;
    const hold = (extra: { key?: string; replaces?: string }) => {
      holdMessage({ ...chat, path: o.path, body: o.body, text: o.text, files: o.files, at: o.at, ...extra });
      setOutgoing((list) => list.filter((x) => x.key !== o.key));
      handlers.current.held();
    };
    try {
      const { command } = await apiRequest(o.path, CommandResponse, { method: 'POST', body: o.body });
      // Nothing reached the PC: it waits for it under a new key (this one is a failed command).
      if (failedOffline(command) && chat.deviceId) return hold({ replaces: command.id });
      update({ commandId: command.id });
      handlers.current.accepted(command);
    } catch (err) {
      // No answer: the same key, so if the server did get it, it can never run twice.
      if (err instanceof ApiClientError && err.status === 0 && chat.deviceId) return hold({ key: o.key });
      update({ state: 'failed', error: (err as Error).message });
      handlers.current.failed();
    }
  }, []);

  /** Sends a message: it shows in the chat at once. */
  const send = useCallback(
    (message: OutgoingMessage) => {
      const { uploads, ...rest } = message;
      const o: Outgoing = {
        ...rest,
        at: new Date().toISOString(),
        state: 'sending',
        ...(uploads?.length
          ? {
              uploads: uploads.map((u) => ({ key: u.key, file: u.file, progress: u.progress, done: u.done })),
            }
          : {}),
      };
      setOutgoing((list) => [...list, o]);
      // The bubble follows each upload's progress.
      for (const u of uploads ?? [])
        u.watch((value) =>
          setOutgoing((list) =>
            list.map((x) =>
              x.key === o.key
                ? { ...x, uploads: x.uploads?.map((f) => (f.key === u.key ? { ...f, progress: value } : f)) }
                : x,
            ),
          ),
        );
      void post(o);
    },
    [post],
  );

  /** Sends again a message that could not be sent (same key: it can never run twice). */
  const retry = useCallback(
    (key: string) => {
      const o = latest.current.find((x) => x.key === key);
      if (o && o.state === 'failed') void post(o);
    },
    [post],
  );

  /** Drops a message that could not be sent (it is being edited instead). */
  const discard = useCallback((key: string) => {
    setOutgoing((list) => list.filter((x) => !(x.key === key && x.state === 'failed')));
  }, []);

  /**
   * The messages still on their way, as chat items. `known` is the commands the chat lists: a
   * message they include has arrived and is drawn from them instead.
   */
  const items = (known: readonly CommandDto[], history: readonly ChatItem[] = []): Extract<ChatItem, { kind: 'user' }>[] => {
    const ids = new Set(known.map((c) => c.id));
    // The PC's echo of a message (Claude has started on it) that isn't tied to a command yet: the
    // server's answer is still on its way. The echo already shows it, in its place.
    const echoes = history.filter(
      (i): i is Extract<ChatItem, { kind: 'user' }> => i.kind === 'user' && !i.command && !i.local,
    );
    const claimed = new Set<ChatItem>();
    const echoed = (o: Outgoing) => {
      if (o.state !== 'sending' || o.uploads?.length) return false;
      const e = echoes.find(
        (u) => !claimed.has(u) && Date.parse(u.at) >= Date.parse(o.at) - 60_000 && sameText(u.text, o.text),
      );
      if (e) claimed.add(e);
      return !!e;
    };
    return outgoing
      .filter((o) => !o.commandId || !ids.has(o.commandId))
      .filter((o) => !echoed(o))
      .map((o) => ({
        kind: 'user',
        key: `out-${o.key}`,
        at: o.at,
        text: o.text,
        ...(o.files.length ? { attachments: o.files } : {}),
        ...(o.uploads?.length
          ? {
              uploading: o.uploads.map((u) => ({
                key: u.key,
                name: u.file.name,
                mime: u.file.mime,
                size: u.file.size,
                uri: u.file.uri,
                progress: u.progress,
              })),
            }
          : {}),
        local: o.state,
      }));
  };

  /**
   * Keeps a sent message's key once the chat draws it from its command (`cmd-<id>`): the bubble
   * shown while sending stays the same bubble, instead of being drawn anew (a flicker).
   */
  const rekey = (list: ChatItem[]): ChatItem[] => {
    const keys = new Map(outgoing.flatMap((o) => (o.commandId ? [[o.commandId, `out-${o.key}`]] : [])));
    if (!keys.size) return list;
    return list.map((i) =>
      i.kind === 'user' && i.command && keys.has(i.command.id) ? { ...i, key: keys.get(i.command.id)! } : i,
    );
  };

  return { outgoing, send, retry, discard, items, rekey };
}
