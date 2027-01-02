import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Every optional scalar field per model (checked against prisma/schema.prisma by
 * test/explicit-nulls.test.ts). The value is the relation a foreign-key field belongs to.
 *
 * Why: Prisma's MongoDB connector leaves an optional field out of the document when a create
 * doesn't set it, and `where: { field: null }` then does not match that document (it matches only
 * a stored null). The code was written for SQL, where an unset column is NULL and matches. So every
 * create stores an explicit null for each optional field it leaves unset.
 */
export const OPTIONAL_FIELDS: Record<string, Record<string, string | null>> = {
  User: { passwordHash: null, googleUid: null, avatarUrl: null },
  AuthSession: { userAgent: null, ip: null, revokedAt: null },
  PairingCode: { consumedAt: null },
  PairingRequest: { userId: 'user', approvedAt: null, declinedAt: null, consumedAt: null, deviceId: null },
  Device: {
    pendingSecretHash: null,
    usage: null,
    health: null,
    agents: null,
    claudeAccount: null,
    integrations: null,
    integrationsUpdatedAt: null,
    integrationKey: null,
    integrationKeyVerifiedAt: null,
    integrationKeyVerifiedBy: null,
    workflowsSyncedAt: null,
    lastHeartbeatAt: null,
    guardianPublicKey: null,
    guardianKeyAt: null,
    guardianSeenAt: null,
    guardianVersion: null,
    guardianHealth: null,
    guardianLastTs: null,
    guardianPollLastTs: null,
    guardianRevokedAt: null,
    guardianRevokedKey: null,
    revokedAt: null,
  },
  AgentSession: { metadata: null, currentTask: null, endedAt: null, pinnedAt: null, archivedAt: null },
  AgentEvent: { sessionId: 'session', chatSequence: null, chatQueuedAt: null },
  ChatMessage: { turnId: 'turn', attachments: null },
  ChatTurn: { endedAt: null, detailVersion: null },
  ChatTimelineEntry: { summary: null },
  Command: { sessionId: 'session', error: null, deliveredAt: null, completedAt: null },
  Approval: {
    decision: null,
    decisionMessage: null,
    decisionAnswers: null,
    decisionRemember: null,
    decidedByUserId: null,
    decidedAt: null,
  },
  Notification: { data: null, dedupeKey: null, readAt: null, pushSkipped: null },
  NotificationSettings: { quietStart: null, quietEnd: null },
  PushSubscription: { userAgent: null, lastError: null, lastUsedAt: null },
  Attachment: { deviceId: null, readyAt: null, thumb: null, removedAt: null, usedAt: null },
  GuardianAction: {
    stepUpAt: null,
    deliveredAt: null,
    resultAt: null,
    detail: null,
    diagnostics: null,
    diagnosticsAt: null,
  },
  ReleaseManifestEntry: { minFrom: null, withdrawnAt: null },
  RuntimeManifestEntry: { withdrawnAt: null },
  AuditLog: { actorId: null, targetId: null, metadata: null, ip: null },
  Workflow: {
    activeRev: null,
    eligibleRev: null,
    headRev: null,
    agentId: null,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: null,
  },
  RevisionState: { changedBy: null, reason: null, supersededByRev: null, approval: null },
  WorkflowRun: { failureCode: null, failureDetail: null, endedAt: null, agent: null, usage: null },
  WorkflowRunStep: {
    endedAt: null,
    output: null,
    finalText: null,
    failureCode: null,
    failureDetail: null,
    usage: null,
  },
  WorkflowDraft: {
    workflowId: null,
    baseRev: null,
    baseRevHash: null,
    claimToken: null,
    leaseUntil: null,
    result: null,
    supersededBy: null,
    authorSessionId: null,
    resolvedAt: null,
  },
  WorkflowAsk: { stepId: null, tool: null, preview: null, decision: null, decidedBy: null, decidedAt: null },
};

type Data = Record<string, unknown>;

/** The create data with null for every optional field it leaves unset. */
export function withNulls(model: string, data: unknown): unknown {
  const fields = OPTIONAL_FIELDS[model];
  if (!fields || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const row = data as Data;
  let out: Data | undefined;
  for (const [field, relation] of Object.entries(fields)) {
    if (row[field] !== undefined) continue;
    // A foreign key set through its relation (`session: { connect }`) must not also be given.
    if (relation && row[relation] !== undefined) continue;
    (out ??= { ...row })[field] = null;
  }
  return out ?? data;
}

type Query = (args: unknown) => Promise<unknown>;
type Call = { model: string; args: Record<string, unknown>; query: Query };

/** The client, storing explicit nulls on create, createMany and an upsert's create. */
export function storeExplicitNulls(client: PrismaClient): PrismaClient {
  const create = ({ model, args, query }: Call) => query({ ...args, data: withNulls(model, args['data']) });
  const createMany = ({ model, args, query }: Call) => {
    const data = args['data'];
    return query({
      ...args,
      data: Array.isArray(data) ? data.map((d) => withNulls(model, d)) : withNulls(model, data),
    });
  };
  const upsert = ({ model, args, query }: Call) =>
    query({ ...args, create: withNulls(model, args['create']) });
  // Prisma types the hooks per model; these work on any model's arguments.
  const $allModels = { create, createMany, upsert } as never;
  return client.$extends({ name: 'explicit-nulls', query: { $allModels } }) as unknown as PrismaClient;
}
