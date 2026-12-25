import { createHash } from 'node:crypto';

/**
 * Durable event ids and when to acknowledge a host's lines (session hosts, Phase 4).
 *
 * Every event the runtime makes from a host's line gets an id derived from (host, line number,
 * position), so the same line handled again (after a restart: the host replays what wasn't
 * acknowledged) produces the same ids, and the server's eventId de-duplication drops the repeats.
 *
 * A line is acknowledged to the host only once the server has stored every event made from it
 * (and the line was delivered a moment ago, so its handling has happened). Until then the host
 * keeps it: a runtime that dies, even during a network outage, loses nothing.
 */

/** A UUID (v5 layout) derived from a key: the same key always gives the same id. */
export function durableId(key: string): `${string}-${string}-${string}-${string}-${string}` {
  const h = createHash('sha256').update(key).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}` as const;
}

/** The key of a host line: stable for one host process (its pid) and line number. */
export const lineKey = (host: string, hostPid: number, seq: number) => `${host}#${hostPid}#${seq}`;

export function parseLineKey(key: string): { prefix: string; seq: number } | null {
  const i = key.lastIndexOf('#');
  if (i < 0) return null;
  const seq = Number(key.slice(i + 1));
  return Number.isInteger(seq) ? { prefix: key.slice(0, i), seq } : null;
}

/** Decides which of one host's lines may be acknowledged. */
export class HostAcker {
  /** Delivered line numbers, in order, with when they were delivered. */
  private readonly delivered: Array<{ seq: number; at: number }> = [];
  /** Events made from each line that the server hasn't confirmed yet. */
  private readonly pending = new Map<number, Set<string>>();
  private acked = 0;

  constructor(
    readonly prefix: string,
    private readonly send: (seq: number) => void,
    private readonly now: () => number = Date.now,
    /** How long a delivered line is given to be handled before it may be acknowledged. */
    private readonly settleMs = 1_500,
  ) {}

  deliveredLine(seq: number): void {
    if (seq > this.acked) this.delivered.push({ seq, at: this.now() });
  }

  eventMade(seq: number, eventId: string): void {
    if (seq <= this.acked) return;
    let set = this.pending.get(seq);
    if (!set) this.pending.set(seq, (set = new Set()));
    set.add(eventId);
  }

  /** The server stored this event; true if it was one of this host's. */
  serverAcked(eventId: string): boolean {
    for (const [seq, set] of this.pending) {
      if (set.delete(eventId)) {
        if (!set.size) this.pending.delete(seq);
        return true;
      }
    }
    return false;
  }

  /** Acknowledges every line that is handled and whose events are all stored. */
  flush(): void {
    const now = this.now();
    let upTo = this.acked;
    while (this.delivered.length) {
      const first = this.delivered[0]!;
      if (now - first.at < this.settleMs || this.pending.has(first.seq)) break;
      upTo = first.seq;
      this.delivered.shift();
    }
    if (upTo > this.acked) {
      this.acked = upTo;
      this.send(upTo);
    }
  }

  /** Acknowledges everything handled so far, ignoring the server (the runtime is letting go). */
  get pendingEvents(): number {
    let n = 0;
    for (const s of this.pending.values()) n += s.size;
    return n;
  }
}
