import type { FailureCode, JsonValue, ProviderId } from '@pocket-agent/protocol';

/**
 * Provider-independent agent adapter (plan §2). The scheduler runtime only knows this interface;
 * each adapter wraps code that already drives the agent for chats, started in an isolated mode
 * for one run (plan §2.2).
 */

export interface AgentProbe {
  installed: boolean;
  version?: string;
  signedIn: 'yes' | 'no' | 'unknown';
  models?: string[];
  /** How the agent is signed in, reported without reading secrets (e.g. `apiKey`, `subscription`). */
  authMethod?: string;
  /** False unless this agent passed the isolation contract and its sign-in is allowed (D1). */
  unattendedOk: boolean;
  reason?: FailureCode;
  detail?: string;
}

/** An MCP server spec the agent process is given (only Pocket Agent bridges, per run). */
export interface RunServerSpec {
  name: string;
  command: string;
  args: string[];
}

export interface AgentRunRequest {
  runId: string;
  stepId: string;
  projectPath: string;
  prompt: string;
  systemPrompt: string;
  model?: string;
  effort?: string;
  mcpServers: RunServerSpec[];
  /** Names the run's tools may have (server names), for the isolation probe. */
  allowedServers: string[];
  outputSchema?: Record<string, JsonValue>;
  /** Continue this earlier session (continuity `resume`, plan §4); a failed resume is session_lost. */
  resumeSessionId?: string;
  /** Keep the session on disk so a later run can resume it (only with continuity `resume`). */
  persistSession?: boolean;
}

/** What one turn produced: the evidence the outcome rules decide on (plan §4). */
export interface AgentTurnEvidence {
  turnEnd?: { ok: true } | { ok: false; detail: string };
  processDiedBeforeTurnEnd: boolean;
  finalText: string;
  sessionId?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  /** A run-blocking problem found before or during the turn (e.g. isolation_violation). */
  failure?: { code: FailureCode; detail?: string };
  model?: string;
}

export interface AgentRunHandle {
  /** The first turn's evidence. */
  done: Promise<AgentTurnEvidence>;
  /** Another turn in the same session (used once, for the "call report_result" repair). */
  followUp(text: string): Promise<AgentTurnEvidence>;
  cancel(): void;
  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly id: ProviderId;
  probe(): Promise<AgentProbe>;
  run(req: AgentRunRequest): AgentRunHandle;
  /**
   * Re-checks isolation without running a model (after the agent's version changed, plan S7):
   * an isolated session with no servers of ours must see nothing else. Absent = can't be checked,
   * which blocks runs after a version change (fail closed).
   */
  revalidate?(): Promise<{ ok: boolean; detail?: string }>;
}

/** For agents that can't be isolated yet (plan §2.2 tier B not passed, tier C). */
export function unsupportedAdapter(id: ProviderId, detail: string): AgentAdapter {
  return {
    id,
    probe: async () => ({
      installed: false,
      signedIn: 'unknown',
      unattendedOk: false,
      reason: 'isolation_unsupported',
      detail,
    }),
    run: () => {
      const failed: AgentTurnEvidence = {
        processDiedBeforeTurnEnd: false,
        finalText: '',
        failure: { code: 'isolation_unsupported', detail },
      };
      return {
        done: Promise.resolve(failed),
        followUp: () => Promise.resolve(failed),
        cancel: () => undefined,
        close: async () => undefined,
      };
    },
  };
}
