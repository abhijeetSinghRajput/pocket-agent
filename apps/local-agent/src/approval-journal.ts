import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RemoteDecision } from './approvals.js';

/**
 * Approval decisions from the phone, kept on disk from the moment they arrive until the server
 * has the PC's confirmation, so a restart at any point neither loses a decision (with Claude's
 * question answers and "allow for this session") nor applies one twice:
 *
 * - received: not applied yet (its chat may be asking again after a restart);
 * - applied: given to the agent; the confirmation ("applied") is sent until the server has it.
 */
export interface DecisionEntry {
  approvalId: string;
  requestId: string;
  sessionId?: string;
  decision: RemoteDecision;
  state: 'received' | 'applied';
  at: string;
  /** The confirmation event's id, once sent (the server acknowledges it). */
  ackEventId?: string;
}

const WEEK = 7 * 24 * 60 * 60_000;

export class ApprovalJournal {
  private readonly file: string;
  private entries: Record<string, DecisionEntry>;

  constructor(
    home: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(home, 'approval-decisions.json');
    try {
      this.entries = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, DecisionEntry>;
    } catch {
      this.entries = {};
    }
    // Nothing waits a week for a decision.
    for (const [id, e] of Object.entries(this.entries))
      if (this.now() - Date.parse(e.at) > WEEK) delete this.entries[id];
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.entries), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      /* best effort */
    }
  }

  get(approvalId: string): DecisionEntry | undefined {
    return this.entries[approvalId];
  }

  received(e: Omit<DecisionEntry, 'state' | 'at'>): void {
    if (this.entries[e.approvalId]) return;
    this.entries[e.approvalId] = { ...e, state: 'received', at: new Date(this.now()).toISOString() };
    this.save();
  }

  applied(approvalId: string, ackEventId: string): void {
    const e = this.entries[approvalId];
    if (!e) return;
    e.state = 'applied';
    e.ackEventId = ackEventId;
    this.save();
  }

  /** The server has the outcome (applied or stale): nothing more to do. */
  done(approvalId: string): void {
    if (!(approvalId in this.entries)) return;
    delete this.entries[approvalId];
    this.save();
  }

  /** The entry whose confirmation is this event. */
  byAckEvent(eventId: string): DecisionEntry | undefined {
    return Object.values(this.entries).find((e) => e.ackEventId === eventId);
  }

  all(): DecisionEntry[] {
    return Object.values(this.entries);
  }
}
