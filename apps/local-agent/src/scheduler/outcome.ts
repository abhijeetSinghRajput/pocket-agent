import type { FailureCode, StepStatus } from '@pocket-agent/protocol';

/**
 * Decides an agent step's outcome from independent evidence (plan §4). The agent can't claim
 * success on its own: a reported result without a successful turn end is never success, and a
 * process exit code 0 without a turn end is never success either.
 */
export interface StepEvidence {
  /** T: the transport's turn-end event, if one arrived. */
  turnEnd?: { ok: true } | { ok: false; detail: string };
  /** P: the agent process died (or its RPC channel closed) before T. */
  processDiedBeforeTurnEnd: boolean;
  /** W: the step or run watchdog fired. */
  watchdogFired: boolean;
  /** The user (or a newer decision) cancelled the step. */
  cancelled: boolean;
  /** Whether the step declared an outputSchema. */
  hasOutputSchema: boolean;
  /** R: a report_result that validated against the schema (last one wins). */
  validResult: boolean;
  /** Whether a repair turn was already used for a missing result. */
  repairUsed: boolean;
}

export type StepDecision =
  | { status: Extract<StepStatus, 'succeeded'>; output: 'result' | 'final_text' }
  | {
      status: Extract<StepStatus, 'failed' | 'timed_out' | 'cancelled'>;
      failure: FailureCode;
      detail?: string;
    }
  | { status: 'repair' };

export function decideStep(e: StepEvidence): StepDecision {
  if (e.watchdogFired) return { status: 'timed_out', failure: 'timeout' };
  if (e.cancelled) return { status: 'cancelled', failure: 'cancelled' };
  if (!e.turnEnd) {
    if (e.processDiedBeforeTurnEnd) return { status: 'failed', failure: 'agent_crashed' };
    return { status: 'failed', failure: 'agent_crashed', detail: 'the turn never ended' };
  }
  if (!e.turnEnd.ok) return { status: 'failed', failure: 'agent_error', detail: e.turnEnd.detail };
  if (e.hasOutputSchema && !e.validResult) {
    if (!e.repairUsed) return { status: 'repair' };
    return { status: 'failed', failure: 'no_result' };
  }
  return { status: 'succeeded', output: e.hasOutputSchema ? 'result' : 'final_text' };
}

/**
 * Whether a failed attempt may be retried automatically: only when the gateway journal shows no
 * mutating call in that attempt (a retry must not repeat side effects).
 */
export function retrySafe(gatewayCalls: ReadonlyArray<{ mutating: boolean; ran: boolean }>): boolean {
  return !gatewayCalls.some((c) => c.mutating && c.ran);
}
