import { useEffect, useRef, useState } from 'react';
import {
  attachmentProblem,
  discardAttachment,
  newId,
  uploadAttachment,
  type DraftFile,
  type PickedFile,
} from '@/features/chat/upload';
import type { AttachmentRef } from '@pocket-agent/protocol';

/** An upload still running when its message was sent: the message follows it to the end. */
export interface PendingUpload {
  key: string;
  file: PickedFile;
  progress: number;
  /** Resolves with the stored file (rejects if the upload fails). */
  done: Promise<AttachmentRef>;
  /** Hears the upload's progress (0..1) from now on. */
  watch: (listener: (progress: number) => void) => void;
}

interface Task {
  done: Promise<AttachmentRef>;
  abort: AbortController;
  listeners: Set<(progress: number) => void>;
}

/**
 * The files picked for one message: each starts uploading at once and can be removed before
 * sending. `onError` hears about picking more than `maxFiles`. With `keepUploaded` (a chat's
 * draft keeps them), files already uploaded stay on the server when the screen closes.
 */
export function useDraftFiles(
  maxFiles: number,
  onError: (message: string | null) => void,
  { keepUploaded = false }: { keepUploaded?: boolean } = {},
) {
  const [drafts, setDrafts] = useState<DraftFile[]>([]);
  const uploads = useRef(new Map<string, Task>());

  // Leaving with files still in the box: stop their uploads, and delete what was stored unless a
  // draft keeps it. The latest drafts are mirrored for the clean-up.
  const latest = useRef(drafts);
  useEffect(() => {
    latest.current = drafts;
  }, [drafts]);
  useEffect(() => {
    const running = uploads.current;
    return () => {
      running.forEach((task) => task.abort.abort());
      running.clear();
      if (keepUploaded) return;
      for (const d of latest.current) if (d.ref) void discardAttachment(d.ref.id);
    };
  }, [keepUploaded]);

  function add(files: PickedFile[], freed = 0) {
    onError(null);
    const room = maxFiles - drafts.length + freed;
    if (files.length > room) onError(`At most ${maxFiles} files per message.`);
    for (const file of files.slice(0, Math.max(0, room))) {
      const key = newId();
      const problem = attachmentProblem(file);
      if (problem) {
        setDrafts((d) => [...d, { key, file, status: 'error', error: problem }]);
        continue;
      }
      setDrafts((d) => [...d, { key, file, status: 'uploading', progress: 0 }]);
      const abort = new AbortController();
      const listeners = new Set<(progress: number) => void>();
      const done = uploadAttachment(file, abort.signal, (progress) => {
        setDrafts((d) => d.map((x) => (x.key === key ? { ...x, progress } : x)));
        listeners.forEach((l) => l(progress));
      });
      uploads.current.set(key, { done, abort, listeners });
      done
        .then((ref) => {
          // Removed while the last step was in flight: don't keep the file.
          if (abort.signal.aborted) return void discardAttachment(ref.id);
          setDrafts((d) =>
            d.map((x) =>
              x.key === key ? { ...x, status: 'ready', ref, progress: 1, uploadedAt: Date.now() } : x,
            ),
          );
        })
        .catch((err: Error) => {
          if (abort.signal.aborted) return;
          setDrafts((d) => d.map((x) => (x.key === key ? { ...x, status: 'error', error: err.message } : x)));
        })
        .finally(() => uploads.current.delete(key));
    }
  }

  /** A picture drawn on: the new one takes the old one's place (the old upload is dropped). */
  function replace(key: string, file: PickedFile) {
    remove(key);
    add([file], 1);
  }

  /** Removed before sending: stop the upload, and delete what was already stored. */
  function remove(key: string) {
    uploads.current.get(key)?.abort.abort();
    uploads.current.delete(key);
    const ref = drafts.find((d) => d.key === key)?.ref;
    if (ref) void discardAttachment(ref.id);
    setDrafts((d) => d.filter((x) => x.key !== key));
  }

  const ready = drafts.filter((d) => d.status === 'ready' && d.ref);
  return {
    drafts,
    ready,
    /** The ids to send with the message. */
    ids: ready.map((d) => d.ref!.id),
    uploading: drafts.some((d) => d.status === 'uploading'),
    room: maxFiles - drafts.length,
    add,
    remove,
    replace,
    /** Sent: the box is empty again (the files now belong to the message). */
    clear: () => setDrafts([]),
    /**
     * Sent while files still upload: those leave the box with the message and keep uploading
     * (leaving the screen no longer stops them). The box is empty again.
     */
    handOff(): PendingUpload[] {
      const pending = drafts.flatMap((d): PendingUpload[] => {
        const task = d.status === 'uploading' ? uploads.current.get(d.key) : undefined;
        if (!task) return [];
        uploads.current.delete(d.key);
        return [
          {
            key: d.key,
            file: d.file,
            progress: d.progress ?? 0,
            done: task.done,
            watch: (l) => void task.listeners.add(l),
          },
        ];
      });
      setDrafts([]);
      return pending;
    },
    /**
     * Every file in the box once its upload has finished (rejects if one failed). The files stay
     * in the box meanwhile, with their progress.
     */
    settled(): Promise<AttachmentRef[]> {
      return Promise.all(
        drafts.flatMap((d) => {
          if (d.status === 'ready' && d.ref) return [Promise.resolve(d.ref)];
          const task = d.status === 'uploading' ? uploads.current.get(d.key) : undefined;
          if (task) return [task.done];
          return [Promise.reject(new Error(d.error ?? `${d.file.name} could not be uploaded.`))];
        }),
      );
    },
    /** Files uploaded earlier (a saved draft), back in the box. */
    restore: (files: DraftFile[]) => setDrafts((d) => [...files, ...d]),
  };
}
