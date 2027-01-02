import type { ApprovalBroker, RemoteDecision } from './approvals.js';
import type { ApprovalJournal } from './approval-journal.js';

export type DecisionResult = 'applied' | 'stale';

export interface DecisionFrame {
  approvalId: string;
  requestId: string;
  sessionId?: string;
  decision: RemoteDecision;
}

const REMEMBERED = 1000;

/**
 * Approval decisions from the phone, each settled exactly once per approval.
 *
 * The server may send the same decision more than once: again after a reconnect
 * (resendDecisions), and again after its Redis bus recovers. On 1 Jan 2027 a copy that arrived
 * while the first was still held for its chat (session hosts: the chat asks again a moment after a
 * restart) replaced it: the first was reported "stale" (the server recorded the approval
 * Cancelled, first report wins) and the second was then applied: the tool ran while the phone
 * showed Cancelled. Now:
 *
 * - a copy of a decision that is still being held is ignored: the first one reports the outcome;
 * - a copy of a decision already settled gets the same outcome again, never a new one: an applied
 *   one is not applied twice, and one reported stale is never applied later;
 * - the outcome is on disk until the server confirms it (journal), so this holds across a restart.
 *
 * The server never sends two different decisions for one approval (it stores the first one). If a
 * second one came anyway, it is treated as a copy: the first one wins, as on the server.
 */
export class RemoteDecisions {
  /** Approvals whose decision is being held for their request (offered, not settled). */
  private readonly holding = new Set<string>();
  /** Outcomes reported by this run (the journal keeps them until the server has them). */
  private readonly settled = new Map<string, DecisionResult>();

  constructor(
    private readonly broker: ApprovalBroker,
    private readonly journal: ApprovalJournal,
    /** Sends the outcome to the server; returns the confirmation event's id. */
    private readonly report: (approvalId: string, result: DecisionResult) => string,
    /** Keep decisions on disk until confirmed (with session hosts: chats outlive the runtime). */
    private readonly persist: boolean,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** A decision arrived from the server: given to its request (now or within `holdMs`) once. */
  arrive(f: DecisionFrame, holdMs: number): void {
    const before = this.outcome(f.approvalId);
    if (before) {
      // Settled already (a copy re-sent after a reconnect or a bus recovery): the same answer.
      this.log(`approval ${f.approvalId}: decision received again; already ${before}`);
      this.settle(f.approvalId, before);
      return;
    }
    if (this.holding.has(f.approvalId)) {
      // Still held for its request: the first copy will report the outcome, once.
      this.log(`approval ${f.approvalId}: decision received again while held; ignored`);
      return;
    }
    if (this.persist)
      this.journal.received({
        approvalId: f.approvalId,
        requestId: f.requestId,
        ...(f.sessionId ? { sessionId: f.sessionId } : {}),
        decision: f.decision,
      });
    this.offer(f.approvalId, f.requestId, f.decision, holdMs);
  }

  /**
   * After a restart: decisions the last run received are settled. Outcomes already reported are
   * reported again (the confirmation may not have reached the server); ones whose answer a session
   * host had already passed to its agent count as applied; the others wait for their chat to ask
   * again.
   */
  reconcile(answeredByHost: ReadonlySet<string>, holdMs: number): void {
    for (const e of this.journal.all()) {
      if (e.state === 'applied' || e.state === 'stale') {
        this.log(`approval ${e.approvalId}: ${e.state} before the restart; confirming it`);
        this.settle(e.approvalId, e.state);
      } else if (answeredByHost.has(e.requestId)) {
        this.log(`approval ${e.approvalId}: applied before the restart; confirming it`);
        this.settle(e.approvalId, 'applied');
      } else if (!this.holding.has(e.approvalId)) {
        this.offer(e.approvalId, e.requestId, e.decision, holdMs);
      }
    }
  }

  /** The server acknowledged one of our events: an outcome it now has is off the journal. */
  confirmed(ackEventId: string): void {
    const e = this.journal.byAckEvent(ackEventId);
    if (e) this.journal.done(e.approvalId);
  }

  /** What this PC reported for the approval, if anything (this run, or on disk from the last). */
  outcome(approvalId: string): DecisionResult | undefined {
    const mine = this.settled.get(approvalId);
    if (mine) return mine;
    const e = this.journal.get(approvalId);
    return e && (e.state === 'applied' || e.state === 'stale') ? e.state : undefined;
  }

  private offer(approvalId: string, requestId: string, decision: RemoteDecision, holdMs: number): void {
    this.holding.add(approvalId);
    this.broker.offer(requestId, decision, holdMs, (applied) => {
      this.holding.delete(approvalId);
      // "stale": nothing waited any more (answered on the PC, timed out, cancelled): never applied.
      this.settle(approvalId, applied ? 'applied' : 'stale');
    });
  }

  private settle(approvalId: string, result: DecisionResult): void {
    this.settled.delete(approvalId); // re-inserted last: the oldest go first
    this.settled.set(approvalId, result);
    while (this.settled.size > REMEMBERED) this.settled.delete(this.settled.keys().next().value!);
    const eventId = this.report(approvalId, result);
    if (this.persist) this.journal.settled(approvalId, result, eventId);
  }
}
