import type { AppContext } from '../context.js';
import type { AgentSession } from '../generated/prisma/client.js';

type Description = Pick<AgentSession, 'provider' | 'mode' | 'projectName' | 'projectPath' | 'status'> & {
  capabilities: unknown;
  metadata?: unknown;
};

/** What a chat's metadata says of the process it runs in: only its title and its badge show them. */
const LABELS = ['name', 'entrypoint'];
const REMEMBER_MS = 30 * 60_000;
const MAX_CHATS = 500;
const MAX_LABELS = 8;

/** By database client, then chat: the labels announced lately, and when each was last. */
const caches = new WeakMap<object, Map<string, Map<string, number>>>();

const entries = (v: unknown, keep: (key: string) => boolean = () => true) =>
  JSON.stringify(
    Object.entries(v && typeof v === 'object' ? v : {})
      .filter(([k]) => keep(k))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
const labelsOf = (metadata: unknown) => entries(metadata, (k) => LABELS.includes(k));
const othersOf = (metadata: unknown) => entries(metadata, (k) => !LABELS.includes(k));

/** Call once an announcement of a chat (whose stored metadata was `before`) is saved. */
export function rememberLabels(
  prisma: AppContext['prisma'],
  chatId: string,
  before: unknown,
  next: unknown,
): void {
  let chats = caches.get(prisma);
  if (!chats) caches.set(prisma, (chats = new Map()));
  const known = chats.get(chatId) ?? new Map<string, number>();
  // Both, the newest used last, so that the oldest go first.
  for (const labels of [labelsOf(before), labelsOf(next)]) {
    known.delete(labels);
    known.set(labels, performance.now());
  }
  for (const oldest of known.keys()) if (known.size > MAX_LABELS) known.delete(oldest);
  chats.delete(chatId);
  chats.set(chatId, known);
  for (const oldest of chats.keys()) if (chats.size > MAX_CHATS) chats.delete(oldest);
}

/**
 * True when announcing a live chat again says nothing new. PCs do so all day: a chat open in two
 * processes (an editor and a terminal) is announced for each in turn, every 10 seconds, with labels
 * that were announced before. The caller still stores the labels, but adds no event to the chat and
 * tells no app, as each app would fetch the whole chat again. Labels not seen lately (a renamed
 * chat), a changed status and a chat coming back are never repeats.
 */
export function isRepeat(
  prisma: AppContext['prisma'],
  before: Description & Pick<AgentSession, 'id' | 'endedAt'>,
  next: Description,
): boolean {
  const labels = labelsOf(next.metadata);
  const at = caches.get(prisma)?.get(before.id)?.get(labels);
  return (
    (labels === labelsOf(before.metadata) || (at !== undefined && performance.now() - at < REMEMBER_MS)) &&
    !before.endedAt &&
    before.status === next.status &&
    before.provider === next.provider &&
    before.mode === next.mode &&
    before.projectName === next.projectName &&
    before.projectPath === next.projectPath &&
    entries(before.capabilities) === entries(next.capabilities) &&
    othersOf(before.metadata) === othersOf(next.metadata)
  );
}
