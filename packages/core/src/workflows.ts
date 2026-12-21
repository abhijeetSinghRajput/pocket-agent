import {
  OPEN_DRAFT_STATUSES,
  sensitiveToolMode,
  TERMINAL_RUN_STATUSES,
  type DraftStatus,
  type IntegrationPreview,
  type RevisionStatus,
  type RunStatus,
  type WorkflowDefinition,
  type WorkflowDraftView,
} from '@pocket-agent/protocol';
import { clockTime, timeAgo } from './format.js';

/**
 * Workflow screens' shared logic (docs/workflow-scheduler-plan.md §3.1, §5.3, §5.6). Web and mobile
 * draw these; they never decide anything themselves: the PC does, and the cloud copy shows it.
 */

// ───────────── API shapes (apps/api/src/workflows/routes.ts) ─────────────

export interface WorkflowDevice {
  deviceId: string;
  name: string;
  online: boolean;
  removed: boolean;
  lastSeenAt: string | null;
  lastSyncedAt: string | null;
  supportsWorkflows: boolean;
}

export interface WorkflowListItem {
  workflowId: string;
  deviceId: string;
  name: string;
  enabled: boolean;
  activeRev: number | null;
  eligibleRev: number | null;
  headRev: number | null;
  /** Null: a workflow with no AI agent. */
  agentId: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  /** The newest run finished but some of its actions were refused (absent from older servers). */
  lastRunIssue?: string | null;
  updatedAt: string | null;
  syncedAt: string | null;
}

export interface WorkflowListResponse {
  devices: WorkflowDevice[];
  workflows: WorkflowListItem[];
  openDrafts: number;
  pendingAsks: number;
}

export interface RevisionView {
  rev: number;
  hash: string;
  policyHash: string;
  origin: { kind: 'draft'; draftId: string; draftVersion: number } | { kind: 'pc' };
  createdAt: string | null;
  definition: WorkflowDefinition;
  state: {
    status: RevisionStatus;
    changedAt: string | null;
    changedBy: { userId: string } | null;
    reason: string | null;
    supersededByRev: number | null;
    approval: { revHash: string; policyHash: string; approvedAt: string } | null;
  } | null;
}

export interface WorkflowDetailResponse {
  device: WorkflowDevice | undefined;
  workflow: WorkflowListItem;
  revisions: RevisionView[];
  drafts: WorkflowDraftView[];
}

export interface RunView {
  runId: string;
  rev: number;
  revHash: string;
  trigger: { kind: string; scheduledFor?: string; catchUp?: boolean };
  status: string;
  failureCode: string | null;
  failureDetail: string | null;
  startedAt: string | null;
  endedAt: string | null;
  agent: { id: string; model?: string; versionAtStart?: string; authMethod?: string } | null;
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number } | null;
  truncated: boolean;
  syncedAt: string | null;
}

export interface RunDetailResponse {
  device: WorkflowDevice | undefined;
  run: RunView & { workflowId: string; workflowName: string };
  steps: Array<{
    stepId: string;
    attempt: number;
    kind: string;
    status: string;
    startedAt: string | null;
    endedAt: string | null;
    output: unknown;
    finalText: string | null;
    failureCode: string | null;
    failureDetail: string | null;
    usage: { inputTokens?: number; outputTokens?: number; costUsd?: number } | null;
  }>;
  logs: Array<{ seq: number; at: string | null; kind: string; data: Record<string, unknown> }>;
}

export interface WorkflowAskView {
  askId: string;
  deviceId: string;
  runId: string;
  workflowId: string;
  workflowName: string;
  stepId: string | null;
  kind: 'step' | 'tool' | string;
  tool: string | null;
  message: string;
  /** A sensitive tool's preview; the server sends it only while the approval is waiting. */
  preview?: IntegrationPreview | null;
  status: string;
  decision: string | null;
  createdAt: string | null;
  expiresAt: string | null;
}

// ───────────── Freshness (plan §5.3) ─────────────

export const NEEDS_PC_ONLINE = 'Needs your PC online';

/** "PC online" / "PC offline since 14:02" and "Last synced 14:01" for every workflow screen. */
export function freshness(
  device: WorkflowDevice | undefined,
  now: number = Date.now(),
): { pc: string; synced: string; online: boolean } {
  if (!device) return { pc: 'PC unknown', synced: 'Never synced', online: false };
  const pc = device.removed
    ? 'PC removed'
    : device.online
      ? 'PC online'
      : device.lastSeenAt
        ? `PC offline since ${sinceText(device.lastSeenAt, now)}`
        : 'PC offline';
  const synced = device.lastSyncedAt ? `Last synced ${sinceText(device.lastSyncedAt, now)}` : 'Never synced';
  return { pc, synced, online: device.online && !device.removed };
}

function sinceText(iso: string, now: number): string {
  const ms = now - new Date(iso).getTime();
  return ms < 24 * 60 * 60 * 1000 ? clockTime(iso) : timeAgo(iso, now);
}

// ───────────── Runs ─────────────

const RUN_LABELS: Record<string, string> = {
  scheduled: 'Scheduled',
  preflight: 'Starting',
  running: 'Running',
  waiting_approval: 'Waiting for your approval',
  retry_wait: 'Waiting to retry',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  blocked: 'Blocked',
};

const FAILURE_TEXT: Record<string, string> = {
  auth_method_unsupported:
    'The agent’s sign-in can’t be used for scheduled runs (needs an API key or cloud provider).',
  auth_expired: 'Sign in to the agent again on your PC.',
  agent_not_installed: 'The agent is not installed on your PC.',
  isolation_unsupported: 'This agent can’t run unattended yet.',
  isolation_violation: 'The agent could see more than this workflow allows, so the run was stopped.',
  model_unavailable: 'The chosen model is not available.',
  quota_exhausted: 'The agent’s usage limit was reached.',
  workflows_disabled: 'Scheduled workflows are turned off on your PC.',
  path_not_allowed: 'A folder of this workflow is not allowed on your PC.',
  approval_mismatch: 'The approved revision changed on the PC; the workflow was turned off.',
  not_approved: 'No approved revision yet.',
  approval_timeout: 'Nobody approved in time.',
  policy_denied: 'Declined.',
  timeout: 'It took too long.',
  agent_crashed: 'The agent stopped before finishing.',
  no_result: 'The agent did not report a result.',
  interrupted: 'Your PC restarted during the run.',
  daily_cap: 'The daily run limit was reached.',
};

export function failureText(code: string | null | undefined): string | null {
  if (!code) return null;
  return FAILURE_TEXT[code] ?? code.replace(/_/g, ' ');
}

/**
 * What a run's status says on screen. A run that was still going when the PC went offline is
 * never shown as running now (plan §5.3).
 */
/** A run under way (starting, running, waiting for approval or to retry): not ended, not just planned. */
export function runInProgress(status: string | null | undefined): boolean {
  return !!status && status !== 'scheduled' && !TERMINAL_RUN_STATUSES.has(status as RunStatus);
}

/** Workflows with a run under way first; each group keeps its order. */
export function runningFirst<T extends { lastRunStatus: string | null }>(workflows: T[]): T[] {
  const going = workflows.filter((w) => runInProgress(w.lastRunStatus));
  return going.length ? [...going, ...workflows.filter((w) => !runInProgress(w.lastRunStatus))] : workflows;
}

/** A run that finished but was refused some actions: its label. */
export const RUN_ISSUE_TEXT = 'Done, with problems';

export function runStatusText(status: string, online: boolean): string {
  if (!TERMINAL_RUN_STATUSES.has(status as RunStatus) && !online)
    return `${RUN_LABELS[status] ?? status} when last synced`;
  return RUN_LABELS[status] ?? status;
}

// ───────────── Revisions (D6) ─────────────

export interface RevisionActions {
  approve: boolean;
  reject: boolean;
  discard: boolean;
  restore: boolean;
  /** Why the actions are off (offline), if they are. */
  disabledReason: string | null;
}

/** Which decisions a revision offers. Only the eligible revision can be approved (§3.1). */
export function revisionActions(
  rev: RevisionView,
  workflow: WorkflowListItem,
  online: boolean,
): RevisionActions {
  const status = rev.state?.status;
  const eligible = workflow.eligibleRev === rev.rev;
  const newer = workflow.activeRev === null || rev.rev > workflow.activeRev;
  const can = {
    approve: eligible && status === 'pending',
    reject: eligible && status === 'pending',
    discard: eligible && status === 'pending',
    restore: newer && (status === 'rejected' || status === 'discarded'),
  };
  if (!online)
    return {
      approve: false,
      reject: false,
      discard: false,
      restore: false,
      disabledReason: Object.values(can).some(Boolean) ? NEEDS_PC_ONLINE : null,
    };
  return { ...can, disabledReason: null };
}

export const REVISION_STATUS_TEXT: Record<RevisionStatus, string> = {
  pending: 'Waiting for approval',
  active: 'Active',
  previous: 'Previously active',
  rejected: 'Rejected',
  discarded: 'Discarded',
  superseded: 'Superseded',
};

/**
 * The approval screen's warning: the eligible revision may carry changes from revisions the user
 * rejected or discarded (a draft builds on the head). Plan §3.1 "Lineage note".
 */
export function rejectedLineageWarning(revisions: RevisionView[], workflow: WorkflowListItem): string | null {
  const eligible = workflow.eligibleRev;
  if (eligible === null) return null;
  const between = revisions
    .filter((r) => r.rev < eligible && (workflow.activeRev === null || r.rev > workflow.activeRev))
    .filter((r) => r.state?.status === 'rejected' || r.state?.status === 'discarded')
    .map((r) => r.rev)
    .sort((a, b) => a - b);
  if (!between.length) return null;
  const list = between.map((n) => `revision ${n}`).join(', ');
  return `May include changes from ${list}, which you rejected or discarded. Check the changes against the active revision.`;
}

/** Top-level differences between two definitions (for the approval screen's diff). */
export function definitionChanges(
  from: WorkflowDefinition | null,
  to: WorkflowDefinition,
): Array<{ field: string; before: string; after: string }> {
  const fields = Object.keys(to) as Array<keyof WorkflowDefinition>;
  const out: Array<{ field: string; before: string; after: string }> = [];
  for (const f of fields) {
    const before = from ? JSON.stringify(from[f], null, 2) : '';
    const after = JSON.stringify(to[f], null, 2);
    if (before !== after) out.push({ field: f, before, after });
  }
  return out;
}

// ───────────── Drafts (D4) ─────────────

export const DRAFT_STATUS_TEXT: Record<DraftStatus, string> = {
  pending: 'Pending: waiting for your PC',
  claimed: 'Being checked by your PC',
  accepted: 'Accepted: approve the new revision',
  rejected: 'Rejected: fix the errors',
  conflict: 'Conflict: a newer revision exists',
  withdrawn: 'Discarded',
  superseded: 'Replaced by a newer draft',
  orphaned: 'Workflow deleted on the PC',
};

export const isOpenDraft = (d: { status: DraftStatus }) => OPEN_DRAFT_STATUSES.has(d.status);

/**
 * A new draft for an edit (draft ids come from the app so saving is idempotent). `newId` defaults to
 * `crypto.randomUUID`; React Native passes its own (Hermes has no `crypto.randomUUID`).
 */
export function newDraftRequest(
  input: {
    deviceId: string;
    workflowId: string | null;
    base: { rev: number; hash: string } | null;
    definition: WorkflowDefinition;
  },
  newId: () => string = () => globalThis.crypto.randomUUID(),
) {
  return {
    draftId: newId(),
    deviceId: input.deviceId,
    workflowId: input.workflowId,
    baseRev: input.base?.rev ?? null,
    baseRevHash: input.base?.hash ?? null,
    body: { definition: input.definition },
  };
}

/** The revision edits must be based on: the newest active or pending one (plan §5.6). */
export function headRevision<T extends { rev: number; state: { status: RevisionStatus } | null }>(
  revisions: T[],
): T | undefined {
  return revisions
    .filter((r) => r.state?.status === 'active' || r.state?.status === 'pending')
    .sort((a, b) => b.rev - a.rev)[0];
}

/** The draft errors of one field (for showing them on the field). */
export function draftErrorsFor(draft: WorkflowDraftView, fieldPrefix: string): string[] {
  return (draft.result?.errors ?? [])
    .filter((e) => e.path === fieldPrefix || e.path.startsWith(`${fieldPrefix}.`))
    .map((e) => e.message);
}

/**
 * A default definition for "New workflow": deterministic steps only and no AI agent (scheduling
 * needs no provider). The user picks an agent only if they add AI steps.
 */
export function blankDefinition(
  agentId: NonNullable<WorkflowDefinition['agent']>['id'] | null = null,
): WorkflowDefinition {
  return {
    name: 'New workflow',
    agent: agentId ? { id: agentId, continuity: 'fresh' } : null,
    trigger: {
      kind: 'cron',
      expr: '0 9 * * *',
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    },
    catchUp: 'skip',
    overlap: 'skip',
    instructions: '',
    skills: [],
    steps: [{ kind: 'notify', id: 'hello', title: 'Workflow ran', body: 'It works.' }],
    policy: { paths: [], tools: [], commands: [], onAskTimeout: 'deny', askTimeoutMin: 10 },
    retry: { maxAttempts: 0, backoffMin: 5, retryOn: [] },
    limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 24 },
    notify: { onSuccess: false, onFailure: true },
    memory: { keepLastRuns: 20, passPreviousResult: false },
  };
}

/** Display name of a workflow's agent ("No AI" when it has none). */
export function workflowAgentLabel(
  agentId: string | null | undefined,
  name: (id: string) => string = (id) => id,
): string {
  return agentId ? name(agentId) : 'No AI';
}

/**
 * A draft's badge text. An accepted draft follows what happened to the revision it became:
 * "approve the new revision" only while that revision still waits for approval.
 */
export function draftStatusText(
  draft: Pick<WorkflowDraftView, 'status' | 'result'>,
  revisions: ReadonlyArray<Pick<RevisionView, 'rev' | 'state'>> = [],
): string {
  if (draft.status !== 'accepted') return DRAFT_STATUS_TEXT[draft.status];
  const rev = draft.result?.rev;
  const state = rev ? revisions.find((r) => r.rev === rev)?.state?.status : undefined;
  if (!rev || !state || state === 'pending') return DRAFT_STATUS_TEXT.accepted;
  const after: Record<Exclude<RevisionStatus, 'pending'>, string> = {
    active: 'approved and active',
    previous: 'approved, since replaced',
    rejected: 'rejected',
    discarded: 'discarded',
    superseded: 'replaced by a newer revision',
  };
  return `Accepted: revision ${rev} ${after[state]}`;
}

/**
 * What a revision's policy does with sensitive tools (send, delete, share), in plain words for the
 * approval screen (owner decision 2026-12-17). Turning previews on is an explicit opt-in, so the
 * approval says exactly what leaves the PC.
 */
export function sensitiveToolsText(policy: WorkflowDefinition['policy']): {
  title: string;
  detail: string;
  tone: 'muted' | 'warning';
} {
  switch (sensitiveToolMode(policy)) {
    case 'deny':
      return {
        title: 'Sensitive tools: refused',
        detail:
          "This workflow denies tools that send, delete or share, and tools Pocket Agent doesn't recognise as only reading. They are never run or asked about.",
        tone: 'muted',
      };
    case 'refused-no-preview':
      return {
        title: 'Sensitive tools: refused',
        detail:
          "Approval previews are off, so tools that send, delete or share, and tools Pocket Agent doesn't recognise as only reading, are refused instead of asked about blind.",
        tone: 'muted',
      };
    default:
      return {
        title: 'Sensitive tools: asked, with a preview',
        detail:
          "Approvals of sensitive tools will show the recipient, subject and the first 300 characters on your phone, stored in the cloud only while you decide. Tools with no preview, including tools Pocket Agent doesn't recognise as only reading, are refused.",
        tone: 'warning',
      };
  }
}
