import type { AppContext } from '../context.js';
import type { ChatProjectionWork } from '../generated/prisma/client.js';
import type { Projection } from './chat-projection-store.js';
import { compare, correlationKeys, type Position, type SourceEvent } from './chat-replay-window.js';

/** All chats together, and one chat, by the size of their events' payloads. */
const MAX_BYTES = 24_000_000;
const MAX_CHAT_BYTES = 8_000_000;

/** The end of a chat as last written: its source events from `boundary` on, and the rows they gave. */
export type ProjectedTail = {
  appliedRevision: bigint;
  boundary: Position | undefined;
  events: SourceEvent[];
  rows: Projection;
};
type Entry = ProjectedTail & { bytes: number };

/**
 * The ends of the chats this instance projected last, so the next event of a running turn doesn't
 * read the whole turn, and its stored rows, again. Never trusted on its own: every write to the
 * projected rows commits together with a new `appliedRevision`, so an entry is what the database
 * holds exactly while the two are equal, whichever instance wrote last. Anything else (a restart,
 * retention, another instance) is read from the database.
 */
class ProjectedTails {
  private entries = new Map<string, Entry>();
  private bytes = 0;

  get(work: ChatProjectionWork): ProjectedTail | undefined {
    const entry = this.entries.get(work.sessionId);
    return entry && entry.appliedRevision === work.appliedRevision && !work.fullReplay ? entry : undefined;
  }

  drop(sessionId: string): void {
    this.bytes -= this.entries.get(sessionId)?.bytes ?? 0;
    this.entries.delete(sessionId);
  }

  set(sessionId: string, window: ProjectedTail): void {
    this.drop(sessionId);
    const tail = lastTurn(window);
    const bytes = tail.events.reduce((sum, e) => sum + sizeOf(e), 0);
    if (bytes > MAX_CHAT_BYTES) return;
    this.entries.set(sessionId, { ...tail, bytes });
    this.bytes += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= MAX_BYTES) break;
      this.drop(oldest);
    }
  }
}

const sizes = new WeakMap<object, number>();
function sizeOf(event: SourceEvent): number {
  let size = sizes.get(event);
  if (size === undefined) sizes.set(event, (size = 200 + JSON.stringify(event.payload ?? null).length));
  return size;
}

/**
 * Only from the newest prompt on, when nothing before it is related (the same rule that lets a
 * replay start at a prompt); otherwise the window as it is.
 */
function lastTurn(window: ProjectedTail): ProjectedTail {
  const { rows } = window;
  let prompt: Position | undefined;
  for (const m of rows.messages)
    if (m.role === 'user' && m.text !== '' && (!prompt || compare(m, prompt) > 0)) prompt = m;
  if (!prompt || (window.boundary && compare(prompt, window.boundary) <= 0)) return window;
  const from = prompt;
  const isIn = (p: Position) => compare(p, from) >= 0;
  const events = window.events.filter(isIn);
  const keys = correlationKeys(events);
  const before = correlationKeys(window.events.filter((e) => !isIn(e)));
  if (
    [...keys.tools].some((k) => before.tools.has(k)) ||
    [...keys.requests].some((k) => before.requests.has(k))
  )
    return window;
  const turns = rows.turns.filter((t) => isIn({ id: t.id, createdAt: t.startedAt as Date }));
  const kept = new Set(turns.map((t) => t.id));
  return {
    appliedRevision: window.appliedRevision,
    boundary: { id: from.id, createdAt: from.createdAt },
    events,
    rows: {
      turns,
      messages: rows.messages.filter(isIn),
      links: rows.links.filter((l) => kept.has(l.turnId)),
      timeline: rows.timeline.filter((e) => isIn(e as Position)),
    },
  };
}

const caches = new WeakMap<object, ProjectedTails>();
export function projectedTails(prisma: AppContext['prisma']): ProjectedTails {
  let tails = caches.get(prisma);
  if (!tails) caches.set(prisma, (tails = new ProjectedTails()));
  return tails;
}
