import { z } from 'zod';
import { IntegrationPreview } from './approvals.js';
import { ProviderId } from './enums.js';

/**
 * Workflow scheduler (docs/workflow-scheduler-plan.md, revision 5).
 *
 * The PC owns execution and is the only writer of workflows, revisions, revision states, runs and
 * logs. The cloud keeps a synchronized copy. Phones write only drafts (proposals), which the PC
 * validates and turns into immutable revisions. A revision runs only after the user approves that
 * exact revision ({rev, revHash, policyHash}).
 */

// ───────────────────────────── Limits ─────────────────────────────

export const WORKFLOW_NAME_MAX = 120;
export const WORKFLOW_INSTRUCTIONS_MAX = 20_000;
export const WORKFLOW_STEPS_MAX = 30;
export const WORKFLOW_PATHS_MAX = 20;
export const WORKFLOW_RULES_MAX = 100;
/** A draft (definition plus inline skill files) is at most this many bytes of JSON. */
export const DRAFT_BODY_MAX_BYTES = 1024 * 1024;
/** One skill's files together, as text. */
export const SKILL_FILES_MAX_BYTES = 1024 * 1024;
/** `run_command` output kept in the log, per call. */
export const RUN_COMMAND_OUTPUT_MAX = 4 * 1024;
/** Logs synced to the cloud per run (the PC keeps the full copy). */
export const RUN_LOG_CLOUD_MAX_BYTES = 2 * 1024 * 1024;
/** Output synced to the cloud per step. */
export const STEP_OUTPUT_CLOUD_MAX_BYTES = 256 * 1024;
/** Cloud history retention default (D5). */
export const WORKFLOW_HISTORY_RETENTION_DAYS_DEFAULT = 90;
/** Interval triggers can't fire more often than this. */
export const WORKFLOW_INTERVAL_MIN_MINUTES = 5;
/** Lease on a draft the PC is checking. */
export const DRAFT_CLAIM_LEASE_MS = 2 * 60 * 1000;
/** `workflow.run` (Run now) commands expire quickly, so they never run late as a surprise. */
export const WORKFLOW_RUN_TTL_MS = 2 * 60 * 1000;

const id = z.string().min(1).max(100);
const isoDate = z.iso.datetime({ offset: true });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const shortText = z.string().max(500);

// ───────────────────────────── Canonical JSON ─────────────────────────────

/**
 * Canonical JSON for hashing: object keys sorted, no whitespace, `undefined` dropped. The PC and the
 * API hash the result with SHA-256; the browser never hashes, it only shows hashes it was given.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value))
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

// ───────────────────────────── Policy ─────────────────────────────

/**
 * A tool reference: `<server>.<tool>`, where the server is a Pocket Agent gateway server. Native agent
 * tools (Bash, Edit, shell, apply_patch, …) can't be written here: scheduled agents only get Pocket
 * Agent MCP tools, and the gateway enforces this policy (plan §2.1).
 */
export const ToolRef = z
  .string()
  .max(200)
  .regex(
    /^pa_[a-z0-9_]{1,60}\.(\*|[A-Za-z0-9_-]{1,100})$/,
    'must be pa_<server>.<tool> (a Pocket Agent tool)',
  );

export const ToolRule = z
  .object({
    tool: ToolRef,
    /** For pa_workspace file tools: a glob relative to one of the policy's paths (e.g. `src/**`). */
    match: z.string().min(1).max(300).optional(),
    decision: z.enum(['allow', 'ask']),
  })
  .strict();
export type ToolRule = z.infer<typeof ToolRule>;

/**
 * A command `pa_workspace.run_command` may run: argv tokens matched one by one. `*` matches any
 * single argument; a final `...` matches any remaining arguments. No shell is ever involved.
 */
export const ArgvPattern = z
  .object({
    argv: z.array(z.string().min(1).max(200)).min(1).max(30),
    decision: z.enum(['allow', 'ask']),
  })
  .strict();
export type ArgvPattern = z.infer<typeof ArgvPattern>;

/**
 * What a run may do. Anything not listed is denied. There is no field for bypass, yolo, force or
 * full access, and none for native agent tools: the schema can't express them.
 */
export const RunPolicy = z
  .object({
    /** Folders the run may touch; each must be inside the PC's folderAccess (checked on every call). */
    paths: z.array(z.string().min(1).max(1024)).max(WORKFLOW_PATHS_MAX),
    tools: z.array(ToolRule).max(WORKFLOW_RULES_MAX),
    commands: z.array(ArgvPattern).max(WORKFLOW_RULES_MAX),
    onAskTimeout: z.enum(['deny', 'pause-run']),
    askTimeoutMin: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    /**
     * Sensitive tools (send, delete, share; owner decision 2026-12-17). `deny` refuses them
     * entirely. `ask` (the default) asks the phone, but only with a preview: see `sensitivePreview`.
     */
    sensitiveTools: z.enum(['ask', 'deny']).optional(),
    /**
     * Explicit opt-in: the approval of a sensitive tool shows its recipient, subject and the first
     * 300 characters, held in the cloud only while the approval is pending. Default `off`. With it
     * off, or when no preview can be built for the tool, sensitive tools are refused: there is no
     * blind approval of a sensitive tool.
     */
    sensitivePreview: z.enum(['off', 'on']).optional(),
  })
  .strict();
export type RunPolicy = z.infer<typeof RunPolicy>;

/** How a run treats sensitive tools under its policy (absent fields: ask with preview off = refused). */
export function sensitiveToolMode(policy: Pick<RunPolicy, 'sensitiveTools' | 'sensitivePreview'>) {
  if (policy.sensitiveTools === 'deny') return 'deny' as const;
  return policy.sensitivePreview === 'on' ? ('ask-with-preview' as const) : ('refused-no-preview' as const);
}

// ───────────────────────────── Steps ─────────────────────────────

const stepId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'lower-case letters, digits, _ or -');

/** JSON values (used for MCP arguments and condition values). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
export const JsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string().max(20_000),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValue).max(500),
    z.record(z.string().max(200), JsonValue),
  ]),
);

export const AgentStep = z
  .object({
    kind: z.literal('agent'),
    id: stepId,
    prompt: z.string().min(1).max(WORKFLOW_INSTRUCTIONS_MAX),
    /** JSON Schema the agent's `report_result` must match (validated on the PC). */
    outputSchema: z.record(z.string(), JsonValue).optional(),
    /** Narrows the policy's tools for this step (never widens). */
    tools: z.array(ToolRef).max(WORKFLOW_RULES_MAX).optional(),
  })
  .strict();
/** A direct MCP tool call through the gateway; no AI involved. Strings in args may use `{{…}}`. */
export const McpStep = z
  .object({
    kind: z.literal('mcp'),
    id: stepId,
    integration: z.string().min(1).max(100),
    tool: z.string().min(1).max(200),
    args: z.record(z.string().max(200), JsonValue),
  })
  .strict();
/**
 * A comparison over earlier results (no code is evaluated). `path` is `steps.<id>.output.<a.b.0>`.
 * `then`/`else` name a later step to jump to, or `end`.
 */
export const ConditionStep = z
  .object({
    kind: z.literal('condition'),
    id: stepId,
    path: z.string().min(1).max(300),
    op: z.enum(['exists', 'missing', 'eq', 'neq', 'gt', 'lt', 'contains', 'nonEmpty', 'empty']),
    value: JsonValue.optional(),
    then: z.union([stepId, z.literal('end')]),
    else: z.union([stepId, z.literal('end')]).optional(),
  })
  .strict();
/** Waits for the user to approve on the phone (a human gate). */
export const ApprovalStep = z
  .object({ kind: z.literal('approval'), id: stepId, message: z.string().min(1).max(500) })
  .strict();
/** Sends a notification to the phone. Title and body may use `{{…}}`. */
export const NotifyStep = z
  .object({
    kind: z.literal('notify'),
    id: stepId,
    title: z.string().min(1).max(120),
    body: z.string().max(1000),
  })
  .strict();
export const Step = z.discriminatedUnion('kind', [
  AgentStep,
  McpStep,
  ConditionStep,
  ApprovalStep,
  NotifyStep,
]);
export type Step = z.infer<typeof Step>;

// ───────────────────────────── Trigger ─────────────────────────────

export const Trigger = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('cron'),
      /** Five fields: minute hour day-of-month month day-of-week. */
      expr: z.string().min(9).max(120),
      tz: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal('interval'),
      everyMin: z
        .number()
        .int()
        .min(WORKFLOW_INTERVAL_MIN_MINUTES)
        .max(7 * 24 * 60),
    })
    .strict(),
  z.object({ kind: z.literal('manual') }).strict(),
]);
export type Trigger = z.infer<typeof Trigger>;

// ───────────────────────────── Definition / revision ─────────────────────────────

export const SkillRef = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), sha256 }).strict();
export type SkillRef = z.infer<typeof SkillRef>;

export const AgentBinding = z
  .object({
    id: ProviderId,
    model: z.string().min(1).max(100).optional(),
    effort: z.string().min(1).max(20).optional(),
    continuity: z.enum(['fresh', 'resume']),
  })
  .strict();
export type AgentBinding = z.infer<typeof AgentBinding>;

/** The content of a revision (everything the hash covers except identity). */
export const WorkflowDefinition = z
  .object({
    name: z.string().min(1).max(WORKFLOW_NAME_MAX),
    /**
     * The AI agent for this workflow's `agent` steps, or null for a workflow with no AI at all
     * (scheduling, triggers and deterministic steps never need an AI provider).
     */
    agent: AgentBinding.nullable(),
    trigger: Trigger,
    catchUp: z.enum(['skip', 'once']),
    overlap: z.enum(['skip', 'queue-one']),
    instructions: z.string().max(WORKFLOW_INSTRUCTIONS_MAX),
    skills: z.array(SkillRef).max(20),
    steps: z.array(Step).min(1).max(WORKFLOW_STEPS_MAX),
    policy: RunPolicy,
    retry: z
      .object({
        maxAttempts: z.number().int().min(0).max(3),
        backoffMin: z
          .number()
          .int()
          .min(1)
          .max(24 * 60),
        retryOn: z.array(z.string().max(60)).max(20),
      })
      .strict(),
    limits: z
      .object({
        runTimeoutMin: z
          .number()
          .int()
          .min(1)
          .max(24 * 60),
        stepTimeoutMin: z
          .number()
          .int()
          .min(1)
          .max(24 * 60),
        maxRunsPerDay: z.number().int().min(1).max(288),
      })
      .strict(),
    notify: z.object({ onSuccess: z.boolean(), onFailure: z.boolean() }).strict(),
    memory: z
      .object({ keepLastRuns: z.number().int().min(1).max(500), passPreviousResult: z.boolean() })
      .strict(),
  })
  .strict();
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

export const RevisionOrigin = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('draft'), draftId: z.uuid(), draftVersion: z.number().int().min(1) }).strict(),
  z.object({ kind: z.literal('pc') }).strict(),
]);
export type RevisionOrigin = z.infer<typeof RevisionOrigin>;

/** Immutable once written. `hash` = sha256(canonicalJson({workflowId, rev, origin, definition})). */
export const WorkflowRevision = z
  .object({
    workflowId: z.uuid(),
    rev: z.number().int().min(1),
    hash: sha256,
    /** sha256(canonicalJson(definition.policy)). */
    policyHash: sha256,
    createdAt: isoDate,
    origin: RevisionOrigin,
    definition: WorkflowDefinition,
  })
  .strict();
export type WorkflowRevision = z.infer<typeof WorkflowRevision>;

// ───────────────────────────── Revision states and eligibility (D6) ─────────────────────────────

export const RevisionStatus = z.enum([
  'pending',
  'active',
  'previous',
  'rejected',
  'discarded',
  'superseded',
]);
export type RevisionStatus = z.infer<typeof RevisionStatus>;

export const ApprovalRecord = z
  .object({
    revHash: sha256,
    policyHash: sha256,
    approvedAt: isoDate,
    approvedBy: z.object({ userId: id, sessionId: id.optional() }).strict(),
    agentVersion: z.string().max(50).optional(),
    authMethod: z.string().max(50).optional(),
  })
  .strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecord>;

/** Changeable metadata about a revision; never part of the revision's hash. */
export const RevisionState = z
  .object({
    workflowId: z.uuid(),
    rev: z.number().int().min(1),
    status: RevisionStatus,
    changedAt: isoDate,
    changedBy: z.object({ userId: id, sessionId: id.optional() }).strict().optional(),
    reason: shortText.optional(),
    supersededByRev: z.number().int().min(1).optional(),
    approval: ApprovalRecord.optional(),
  })
  .strict();
export type RevisionState = z.infer<typeof RevisionState>;

/**
 * The one revision that may be approved: the newest `pending` revision newer than the active one
 * (plan §3.1). Rejecting or discarding it makes the next older pending revision eligible again.
 */
export function eligibleRev(
  states: ReadonlyArray<{ rev: number; status: RevisionStatus }>,
  activeRev: number | null,
): number | null {
  let best: number | null = null;
  for (const s of states) {
    if (s.status !== 'pending') continue;
    if (activeRev !== null && s.rev <= activeRev) continue;
    if (best === null || s.rev > best) best = s.rev;
  }
  return best;
}

/** The revision new drafts must be based on: the newest active or pending revision. */
export function headRev(states: ReadonlyArray<{ rev: number; status: RevisionStatus }>): number | null {
  let best: number | null = null;
  for (const s of states)
    if ((s.status === 'active' || s.status === 'pending') && (best === null || s.rev > best)) best = s.rev;
  return best;
}

export const RevisionDecision = z.enum(['approve', 'reject', 'discard', 'restore']);
export type RevisionDecision = z.infer<typeof RevisionDecision>;

export type RevisionDecisionError = 'stale_approval' | 'stale_decision' | 'older_than_active' | 'not_found';

/**
 * Applies one decision to a workflow's revision states (pure; the PC calls it and persists the
 * result). Returns the changed states, or an error naming why the decision is stale.
 */
export function decideRevision(
  input: {
    states: ReadonlyArray<RevisionState>;
    activeRev: number | null;
    revisions: ReadonlyArray<{ rev: number; hash: string; policyHash: string }>;
  },
  decision: {
    kind: RevisionDecision;
    rev: number;
    revHash: string;
    policyHash?: string;
    by: { userId: string; sessionId?: string };
    reason?: string;
    at: string;
    agentVersion?: string;
    authMethod?: string;
  },
):
  | { ok: true; states: RevisionState[]; activeRev: number | null }
  | { ok: false; error: RevisionDecisionError; eligibleRev: number | null } {
  const eligible = eligibleRev(input.states, input.activeRev);
  const revision = input.revisions.find((r) => r.rev === decision.rev);
  const current = input.states.find((s) => s.rev === decision.rev);
  if (!revision || !current) return { ok: false, error: 'not_found', eligibleRev: eligible };
  const staleError: RevisionDecisionError = decision.kind === 'approve' ? 'stale_approval' : 'stale_decision';
  if (revision.hash !== decision.revHash) return { ok: false, error: staleError, eligibleRev: eligible };
  const states = input.states.map((s) => ({ ...s }));
  const at = decision.at;
  const set = (rev: number, patch: Partial<RevisionState>) => {
    const i = states.findIndex((s) => s.rev === rev);
    states[i] = { ...states[i]!, ...patch, changedAt: at };
  };
  switch (decision.kind) {
    case 'approve': {
      if (decision.rev !== eligible || decision.policyHash !== revision.policyHash)
        return { ok: false, error: 'stale_approval', eligibleRev: eligible };
      for (const s of input.states) {
        if (s.status === 'active') set(s.rev, { status: 'previous', supersededByRev: decision.rev });
        else if (s.status === 'pending' && s.rev < decision.rev)
          set(s.rev, { status: 'superseded', supersededByRev: decision.rev });
      }
      set(decision.rev, {
        status: 'active',
        changedBy: decision.by,
        approval: {
          revHash: revision.hash,
          policyHash: revision.policyHash,
          approvedAt: at,
          approvedBy: decision.by,
          ...(decision.agentVersion ? { agentVersion: decision.agentVersion } : {}),
          ...(decision.authMethod ? { authMethod: decision.authMethod } : {}),
        },
      });
      return { ok: true, states, activeRev: decision.rev };
    }
    case 'reject':
    case 'discard': {
      if (current.status !== 'pending') return { ok: false, error: 'stale_decision', eligibleRev: eligible };
      set(decision.rev, {
        status: decision.kind === 'reject' ? 'rejected' : 'discarded',
        changedBy: decision.by,
        ...(decision.reason ? { reason: decision.reason } : {}),
      });
      return { ok: true, states, activeRev: input.activeRev };
    }
    case 'restore': {
      if (current.status !== 'rejected' && current.status !== 'discarded')
        return { ok: false, error: 'stale_decision', eligibleRev: eligible };
      if (input.activeRev !== null && decision.rev <= input.activeRev)
        return { ok: false, error: 'older_than_active', eligibleRev: eligible };
      set(decision.rev, { status: 'pending', changedBy: decision.by, reason: undefined });
      return { ok: true, states, activeRev: input.activeRev };
    }
  }
}

// ───────────────────────────── Runs ─────────────────────────────

export const FailureCode = z.enum([
  'agent_not_installed',
  'agent_unavailable',
  'auth_expired',
  'auth_method_unsupported',
  'model_unavailable',
  'quota_exhausted',
  'agent_version_changed',
  'isolation_unsupported',
  'isolation_violation',
  'approval_timeout',
  'approval_mismatch',
  'policy_denied',
  'timeout',
  'cancelled',
  'session_lost',
  'agent_crashed',
  'agent_error',
  'no_result',
  'interrupted',
  'unsafe_retry',
  'step_failed',
  'workflows_disabled',
  'path_not_allowed',
  'daily_cap',
  'not_approved',
]);
export type FailureCode = z.infer<typeof FailureCode>;

export const RunStatus = z.enum([
  'scheduled',
  'preflight',
  'running',
  'waiting_approval',
  'retry_wait',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'blocked',
]);
export type RunStatus = z.infer<typeof RunStatus>;
export const TERMINAL_RUN_STATUSES = new Set<RunStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'blocked',
]);

export const StepStatus = z.enum(['running', 'succeeded', 'failed', 'skipped', 'timed_out', 'cancelled']);
export type StepStatus = z.infer<typeof StepStatus>;

export const RunTrigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('schedule'), scheduledFor: isoDate, catchUp: z.boolean() }).strict(),
  z.object({ kind: z.literal('manual'), commandId: z.uuid().optional(), userId: id.optional() }).strict(),
  z.object({ kind: z.literal('retry'), ofRunId: z.uuid(), attempt: z.number().int().min(1) }).strict(),
]);
export type RunTrigger = z.infer<typeof RunTrigger>;

/** Frozen at the start of a run; the run reads only this (plan §3). */
export const RunSnapshot = z
  .object({
    runId: z.uuid(),
    workflowId: z.uuid(),
    rev: z.number().int().min(1),
    revHash: sha256,
    policyHash: sha256,
    skillHashes: z.array(sha256).max(20),
    /** Null: a run of a workflow with no AI agent. */
    agent: z
      .object({
        id: ProviderId,
        model: z.string().max(100).optional(),
        versionAtStart: z.string().max(50).optional(),
        authMethod: z.string().max(50).optional(),
      })
      .strict()
      .nullable(),
    trigger: RunTrigger,
    createdAt: isoDate,
  })
  .strict();
export type RunSnapshot = z.infer<typeof RunSnapshot>;

export const UsageInfo = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();

export const WorkflowRunRecord = z
  .object({
    runId: z.uuid(),
    workflowId: z.uuid(),
    rev: z.number().int().min(1),
    revHash: sha256,
    trigger: RunTrigger,
    status: RunStatus,
    failureCode: FailureCode.optional(),
    failureDetail: shortText.optional(),
    startedAt: isoDate,
    endedAt: isoDate.optional(),
    agent: RunSnapshot.shape.agent.optional(),
    usage: UsageInfo.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type WorkflowRunRecord = z.infer<typeof WorkflowRunRecord>;

export const WorkflowStepRecord = z
  .object({
    runId: z.uuid(),
    stepId,
    attempt: z.number().int().min(1),
    kind: z.enum(['agent', 'mcp', 'condition', 'approval', 'notify']),
    status: StepStatus,
    startedAt: isoDate,
    endedAt: isoDate.optional(),
    output: JsonValue.optional(),
    finalText: z.string().max(STEP_OUTPUT_CLOUD_MAX_BYTES).optional(),
    failureCode: FailureCode.optional(),
    failureDetail: shortText.optional(),
    usage: UsageInfo.optional(),
  })
  .strict();
export type WorkflowStepRecord = z.infer<typeof WorkflowStepRecord>;

export const WorkflowLogEntry = z
  .object({
    runId: z.uuid(),
    seq: z.number().int().nonnegative(),
    at: isoDate,
    kind: z.enum([
      'run.started',
      'step.started',
      'gateway.call',
      'result.reported',
      'transport.end',
      'process.exit',
      'step.ended',
      'run.ended',
      'assistant',
      'note',
      'error',
    ]),
    data: z.record(z.string().max(100), JsonValue),
  })
  .strict();
export type WorkflowLogEntry = z.infer<typeof WorkflowLogEntry>;

/** The workflow as listed (summary fields the PC keeps up to date). */
export const WorkflowSummary = z
  .object({
    workflowId: z.uuid(),
    name: z.string().min(1).max(WORKFLOW_NAME_MAX),
    enabled: z.boolean(),
    activeRev: z.number().int().min(1).nullable(),
    eligibleRev: z.number().int().min(1).nullable(),
    headRev: z.number().int().min(1).nullable(),
    /** Null: a workflow with no AI agent. */
    agentId: ProviderId.nullable(),
    nextRunAt: isoDate.nullable(),
    lastRunAt: isoDate.nullable(),
    lastRunStatus: RunStatus.nullable(),
    updatedAt: isoDate,
  })
  .strict();
export type WorkflowSummary = z.infer<typeof WorkflowSummary>;

// ───────────────────────────── Skills ─────────────────────────────

export const SkillFiles = z.record(z.string().regex(/^[A-Za-z0-9._\-/]{1,200}$/), z.string());
export const SkillBlob = z.object({ name: SkillRef.shape.name, sha256, files: SkillFiles }).strict();
export type SkillBlob = z.infer<typeof SkillBlob>;

// ───────────────────────────── Drafts (D4) ─────────────────────────────

export const DraftStatus = z.enum([
  'pending',
  'claimed',
  'accepted',
  'rejected',
  'conflict',
  'withdrawn',
  'superseded',
  'orphaned',
]);
export type DraftStatus = z.infer<typeof DraftStatus>;
/** Drafts the user can still edit. */
export const EDITABLE_DRAFT_STATUSES = new Set<DraftStatus>(['pending', 'rejected', 'conflict']);
/** Drafts that are never removed automatically. */
export const OPEN_DRAFT_STATUSES = new Set<DraftStatus>([
  'pending',
  'claimed',
  'rejected',
  'conflict',
  'orphaned',
]);

export const DraftBody = z
  .object({
    /** The full proposed definition, not a diff. Validated strictly on the PC. */
    definition: z.unknown(),
    skillFiles: z
      .array(z.object({ name: SkillRef.shape.name, files: SkillFiles }).strict())
      .max(20)
      .optional(),
  })
  .strict();
export type DraftBody = z.infer<typeof DraftBody>;

export const DraftError = z
  .object({ path: z.string().max(300), code: z.string().max(60), message: z.string().max(500) })
  .strict();
export type DraftError = z.infer<typeof DraftError>;

export const DraftResult = z
  .object({
    draftId: z.uuid(),
    version: z.number().int().min(1),
    claimToken: z.string().min(16).max(100),
    outcome: z.enum(['accepted', 'rejected', 'conflict']),
    workflowId: z.uuid().optional(),
    rev: z.number().int().min(1).optional(),
    revHash: sha256.optional(),
    errors: z.array(DraftError).max(100).optional(),
    currentRev: z.number().int().min(1).nullable().optional(),
    currentRevHash: sha256.optional(),
    warnings: z.array(DraftError).max(20).optional(),
  })
  .strict();
export type DraftResult = z.infer<typeof DraftResult>;

export const WorkflowDraftView = z
  .object({
    draftId: z.uuid(),
    deviceId: z.uuid(),
    workflowId: z.uuid().nullable(),
    baseRev: z.number().int().min(1).nullable(),
    baseRevHash: sha256.nullable(),
    body: DraftBody,
    version: z.number().int().min(1),
    status: DraftStatus,
    result: DraftResult.omit({ claimToken: true }).nullable(),
    supersededBy: z.uuid().nullable(),
    createdAt: isoDate,
    updatedAt: isoDate,
    submittedAt: isoDate,
    resolvedAt: isoDate.nullable(),
  })
  .strict();
export type WorkflowDraftView = z.infer<typeof WorkflowDraftView>;

// ───────────────────────────── Sync (PC → cloud) ─────────────────────────────

export const SyncEntity = z.enum([
  'workflow',
  'revision',
  'revisionState',
  'skill',
  'run',
  'step',
  'log',
  'draftResult',
]);
export type SyncEntity = z.infer<typeof SyncEntity>;

export const SyncItem = z
  .object({
    seq: z.number().int().min(1),
    entity: SyncEntity,
    op: z.enum(['upsert', 'tombstone']),
    /** Entity key: workflowId, `${workflowId}:${rev}`, skill sha, runId, `${runId}:${stepId}:${attempt}`, `${runId}:${seq}`, draftId. */
    key: z.string().min(1).max(200),
    data: z.unknown().optional(),
  })
  .strict();
export type SyncItem = z.infer<typeof SyncItem>;

/** Validates one sync item's data for its entity (the API and the PC tests use it). */
export function parseSyncData(item: SyncItem): { ok: true; data: unknown } | { ok: false; error: string } {
  if (item.op === 'tombstone') return { ok: true, data: undefined };
  const schema = {
    workflow: WorkflowSummary,
    revision: WorkflowRevision,
    revisionState: RevisionState,
    skill: SkillBlob,
    run: WorkflowRunRecord,
    step: WorkflowStepRecord,
    log: WorkflowLogEntry,
    draftResult: DraftResult,
  }[item.entity];
  const r = schema.safeParse(item.data);
  return r.success
    ? { ok: true, data: r.data }
    : { ok: false, error: r.error.issues[0]?.message ?? 'invalid' };
}

export const WorkflowSyncPayload = z
  .object({ fromSeq: z.number().int().min(1), items: z.array(SyncItem).min(1).max(500) })
  .strict();
export const WorkflowSyncAckPayload = z
  .object({
    seq: z.number().int().nonnegative(),
    rejected: z
      .array(z.object({ seq: z.number().int(), error: z.string().max(200) }))
      .max(500)
      .optional(),
  })
  .strict();
export const WorkflowSyncResyncPayload = z
  .object({ reason: z.string().max(100), fromSeq: z.number().int().min(0) })
  .strict();
/** Sent to the PC after it connects: where the cloud copy stands. */
export const WorkflowSyncStatePayload = z.object({ ackedSeq: z.number().int().nonnegative() }).strict();

// ───────────────────────────── Drafts protocol ─────────────────────────────

export const DraftPendingItem = z
  .object({
    draftId: z.uuid(),
    version: z.number().int().min(1),
    workflowId: z.uuid().nullable(),
    baseRev: z.number().int().min(1).nullable(),
    submittedAt: isoDate,
  })
  .strict();
export const WorkflowDraftsPendingPayload = z.object({ items: z.array(DraftPendingItem).max(200) }).strict();
export const WorkflowDraftClaimPayload = z
  .object({ draftId: z.uuid(), version: z.number().int().min(1) })
  .strict();
export const WorkflowDraftContentPayload = z.union([
  z
    .object({
      draftId: z.uuid(),
      version: z.number().int().min(1),
      claimToken: z.string().min(16).max(100),
      leaseUntil: isoDate,
      workflowId: z.uuid().nullable(),
      baseRev: z.number().int().min(1).nullable(),
      baseRevHash: sha256.nullable(),
      body: DraftBody,
    })
    .strict(),
  z.object({ draftId: z.uuid(), error: z.enum(['gone', 'changed', 'claimed']) }).strict(),
]);

// ───────────────────────────── Requests (phone → PC through the API, relayed) ─────────────────────────────

export const WorkflowRequestOp = z.discriminatedUnion('op', [
  z
    .object({
      op: z.enum(['approveRevision', 'rejectRevision', 'discardRevision', 'restoreRevision']),
      workflowId: z.uuid(),
      rev: z.number().int().min(1),
      revHash: sha256,
      policyHash: sha256.optional(),
      reason: shortText.optional(),
    })
    .strict(),
  z.object({ op: z.literal('setEnabled'), workflowId: z.uuid(), enabled: z.boolean() }).strict(),
  z.object({ op: z.literal('delete'), workflowId: z.uuid() }).strict(),
  z.object({ op: z.literal('deleteHistory'), workflowId: z.uuid() }).strict(),
  /**
   * Run now / cancel: relayed live and never stored or re-sent, so a PC that was offline never runs
   * them later (stricter than a Command's bounded re-send; plan §7).
   */
  z.object({ op: z.literal('runNow'), workflowId: z.uuid() }).strict(),
  z.object({ op: z.literal('cancelRun'), workflowId: z.uuid(), runId: z.uuid() }).strict(),
]);
export type WorkflowRequestOp = z.infer<typeof WorkflowRequestOp>;

export const WorkflowRequestPayload = z
  .object({
    requestId: z.uuid(),
    by: z.object({ userId: id, sessionId: id.optional() }).strict(),
    request: WorkflowRequestOp,
  })
  .strict();
export const WorkflowResponsePayload = z
  .object({
    requestId: z.uuid(),
    ok: z.boolean(),
    error: z.string().max(60).optional(),
    message: shortText.optional(),
    eligibleRev: z.number().int().min(1).nullable().optional(),
  })
  .strict();

export const WorkflowRunProgressPayload = z
  .object({
    runId: z.uuid(),
    workflowId: z.uuid(),
    stepId: stepId.optional(),
    status: RunStatus,
    text: z.string().max(4000).optional(),
  })
  .strict();

// ───────────────────────────── Validation helpers ─────────────────────────────

/** Structural checks the schema can't express (step ids unique, jumps forward only). */
export function checkDefinition(def: WorkflowDefinition): DraftError[] {
  const errors: DraftError[] = [];
  const ids = def.steps.map((s) => s.id);
  const seen = new Set<string>();
  def.steps.forEach((s, i) => {
    if (seen.has(s.id))
      errors.push({
        path: `steps.${i}.id`,
        code: 'duplicate_step',
        message: `Step id "${s.id}" is used twice.`,
      });
    seen.add(s.id);
    if (s.kind === 'condition') {
      for (const key of ['then', 'else'] as const) {
        const target = s[key];
        if (target === undefined || target === 'end') continue;
        const j = ids.indexOf(target);
        if (j === -1)
          errors.push({ path: `steps.${i}.${key}`, code: 'unknown_step', message: `No step "${target}".` });
        else if (j <= i)
          errors.push({
            path: `steps.${i}.${key}`,
            code: 'backward_jump',
            message: 'A condition can only jump to a later step.',
          });
      }
      if (!/^steps\.[a-z][a-z0-9_-]*\.output(\.|$)/.test(s.path))
        errors.push({ path: `steps.${i}.path`, code: 'bad_path', message: 'Use steps.<id>.output.<field>.' });
    }
    if (s.kind === 'agent' && s.tools) {
      const allowed = new Set(def.policy.tools.map((t) => t.tool));
      for (const t of s.tools)
        if (!allowed.has(t) && !allowed.has(t.replace(/\.[^.]+$/, '.*')))
          errors.push({
            path: `steps.${i}.tools`,
            code: 'tool_not_in_policy',
            message: `${t} is not in the policy.`,
          });
    }
  });
  if (!def.agent && def.steps.some((s) => s.kind === 'agent'))
    errors.push({
      path: 'agent',
      code: 'agent_required',
      message: 'Choose an agent for the AI steps, or remove them.',
    });
  if (def.agent?.continuity === 'resume' && def.agent.id === 'copilot')
    errors.push({
      path: 'agent.continuity',
      code: 'resume_unsupported',
      message: 'Copilot runs always start fresh.',
    });
  return errors;
}

/** Placeholder `{{steps.<id>.output.<path>}}` lookup used by templates and conditions. */
export function readPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) cur = cur[Number(part)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

// ───────────────────────────── Run approvals and notifications (PC ↔ API) ─────────────────────────────

/**
 * A run needs the user's yes/no: an approval step, or an `ask` tool call (plan §5). Scheduled runs
 * have no chat, so these are workflow approvals, not session approvals. Arguments are never sent:
 * only the tool name and the step's own message, plus, for a sensitive tool under a policy with
 * `sensitivePreview: 'on'`, its preview (recipient, subject, start of the body). The cloud keeps
 * the preview on the pending approval only and deletes it when the approval ends; it never goes
 * into run history, logs, notifications or push.
 */
export const WorkflowAskPayload = z
  .object({
    requestId: z.uuid(),
    runId: z.uuid(),
    workflowId: z.uuid(),
    workflowName: z.string().min(1).max(WORKFLOW_NAME_MAX),
    stepId: stepId.optional(),
    kind: z.enum(['step', 'tool']),
    /** `pa_<server>.<tool>` for a tool ask. */
    tool: z.string().max(200).optional(),
    message: z.string().max(500),
    preview: IntegrationPreview.optional(),
    expiresAt: isoDate,
  })
  .strict();
export type WorkflowAskPayload = z.infer<typeof WorkflowAskPayload>;
export const WorkflowAskDecisionPayload = z
  .object({ requestId: z.uuid(), decision: z.enum(['allow', 'deny']), decidedBy: id })
  .strict();
export const WorkflowAskAckPayload = z
  .object({ requestId: z.uuid(), result: z.enum(['applied', 'stale']) })
  .strict();
/** The PC stopped waiting (timeout, run ended); the cloud closes the approval. */
/**
 * The run approvals the PC is still waiting on, sent on every connect (answer to
 * `workflow.sync.state`). The cloud cancels its other pending approvals of this PC and deletes
 * their previews: after a PC restart, nothing waits on them any more.
 */
export const WorkflowAsksLivePayload = z
  .object({ requestIds: z.array(z.uuid()).max(500) })
  .strict();
export const WorkflowAskClosedPayload = z
  .object({ requestId: z.uuid(), reason: z.enum(['timeout', 'cancelled', 'run_ended']) })
  .strict();

export const WorkflowNotifyPayload = z
  .object({
    runId: z.uuid(),
    workflowId: z.uuid(),
    kind: z.enum(['message', 'failed', 'succeeded']),
    title: z.string().min(1).max(120),
    body: z.string().max(1000),
  })
  .strict();

/** The cloud copy changed for these workflows (the app reloads them). Relayed, not stored. */
export const WorkflowSyncedPayload = z
  .object({ deviceId: z.uuid(), workflowIds: z.array(z.uuid()).max(500), lastSyncedAt: isoDate })
  .strict();
export const WorkflowDraftChangedPayload = z
  .object({ deviceId: z.uuid(), draftId: z.uuid(), status: DraftStatus })
  .strict();
export const WorkflowAskChangedPayload = z.object({ askId: z.uuid() }).strict();

/** Server feature a PC learns in server.features (PCs from WORKFLOWS_AGENT_VERSION). */
export const WORKFLOWS_FEATURE = 'workflows';
export const WORKFLOWS_AGENT_VERSION = '3.14.0';
