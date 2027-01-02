export type RemoteDecision =
  /**
   * `answers`: the user's answers to Claude's question (used for AskUserQuestion only).
   * `remember`: also allow what the request offered, for the rest of the session.
   */
  | { behavior: 'allow'; answers?: Record<string, string>; remember?: boolean }
  | { behavior: 'deny'; message: string };

/**
 * The input AskUserQuestion runs with when the user answered in Pocket Agent: Claude's own questions,
 * unchanged, plus the answers. Returns undefined unless every answer belongs to a question Claude
 * asked — then nothing is added and the request is treated as a plain allow.
 */
export function answeredQuestionInput(
  toolName: string,
  toolInput: unknown,
  answers: Record<string, string> | undefined,
): Record<string, unknown> | undefined {
  if (toolName !== 'AskUserQuestion' || !answers) return undefined;
  const input = (toolInput && typeof toolInput === 'object' ? toolInput : {}) as Record<string, unknown>;
  const questions = Array.isArray(input['questions']) ? input['questions'] : [];
  const asked = questions
    .map((q) => (q && typeof q === 'object' ? (q as { question?: unknown }).question : undefined))
    .filter((q): q is string => typeof q === 'string');
  const entries = Object.entries(answers);
  const valid =
    entries.length > 0 &&
    entries.every(([q, a]) => asked.includes(q) && typeof a === 'string' && a.length > 0 && a.length <= 500);
  return valid ? { ...input, answers: Object.fromEntries(entries) } : undefined;
}

interface Pending {
  resolve: (d: RemoteDecision | null) => void;
  timer: NodeJS.Timeout;
}

/**
 * Permission requests the PC is holding for a decision from Pocket Agent. Each request resolves
 * exactly once: with the remote decision, or with `null` (timed out / cancelled / answered on the
 * PC) — and `null` always means "not approved by Pocket Agent".
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();
  /**
   * Decisions that arrived before their request was asked here (after a restart, a chat in a
   * session host asks again a moment after the server re-sends the decision).
   */
  private readonly early = new Map<
    string,
    { decision: RemoteDecision; timer: NodeJS.Timeout; done: (applied: boolean) => void }
  >();
  /**
   * Requests that ended here without a decision from Pocket Agent (timed out, answered on the PC,
   * interrupted, the chat ended): the PC reported that outcome, and the server closed the approval.
   * A decision for one that arrives afterwards is never held for a later ask: it would run a tool
   * the phone shows as cancelled. (A runtime shutting down is not such an end: its chats ask again
   * in the next runtime, which starts with an empty list.)
   */
  private readonly ended = new Set<string>();

  /** Waits for a decision on `requestId`, at most `waitMs`. */
  wait(requestId: string, waitMs: number): Promise<RemoteDecision | null> {
    // Asked (again) now: a previous wait for it is replaced, and it is open again.
    this.settle(requestId, null);
    this.ended.delete(requestId);
    const early = this.early.get(requestId);
    if (early) {
      this.early.delete(requestId);
      clearTimeout(early.timer);
      early.done(true);
      return Promise.resolve(early.decision);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.settle(requestId, null)) this.markEnded(requestId);
      }, waitMs);
      this.pending.set(requestId, { resolve, timer });
    });
  }

  isWaiting(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /**
   * A decision arrived from Pocket Agent. Returns false when nothing was waiting any more (too late) —
   * the caller reports that as "stale" so the backend never records it as applied.
   */
  decide(requestId: string, decision: RemoteDecision): boolean {
    return this.settle(requestId, decision);
  }

  /**
   * A decision that may come before its request: applied at once if the request waits, else kept
   * for `holdMs` for the request to be asked (`done(true)`), then dropped (`done(false)`: stale).
   */
  offer(requestId: string, decision: RemoteDecision, holdMs: number, done: (applied: boolean) => void): void {
    if (this.settle(requestId, decision)) return done(true);
    if (holdMs <= 0 || this.ended.has(requestId)) return done(false);
    const prev = this.early.get(requestId);
    if (prev) {
      clearTimeout(prev.timer);
      prev.done(false);
    }
    const timer = setTimeout(() => {
      this.early.delete(requestId);
      done(false);
    }, holdMs);
    timer.unref?.();
    this.early.set(requestId, { decision, timer, done });
  }

  /** Stop waiting (answered on the PC, session ended, interrupted). */
  cancel(requestId: string): void {
    if (this.settle(requestId, null)) this.markEnded(requestId);
  }

  /** The runtime is stopping: every wait ends; the chats ask again in the next runtime. */
  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, null);
  }

  private markEnded(requestId: string): void {
    this.ended.add(requestId);
    if (this.ended.size > 1000) this.ended.delete(this.ended.values().next().value!);
  }

  private settle(requestId: string, decision: RemoteDecision | null): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    p.resolve(decision);
    return true;
  }
}
