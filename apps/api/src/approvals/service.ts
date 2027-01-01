import {
  BackendToAgent,
  createEvent,
  IntegrationPreview,
  ProviderId,
  type ApprovalDto,
  type ApprovalStatus,
} from '@pocket-agent/protocol';
import { redisKey } from '../context.js';
import { NO_MIRROR } from '../db/device-fields.js';
import type { Approval, AgentSession, Device, Prisma } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';
import { CHANNELS, notifyUser } from '../realtime/bus.js';
import type { Services } from '../commands/service.js';

type Db = Prisma.TransactionClient | Services['prisma'];

/**
 * An MCP integration's preview (email To / Subject / first 300 characters) lives only while its
 * approval is open (owner decision 2026-12-06): removed as soon as the approval leaves Pending —
 * decided, expired, cancelled. Without ids: every closed approval that still has one (the
 * periodic sweep, in case a path was missed).
 */
export async function clearPreviews(db: Db, ids?: string[]): Promise<void> {
  if (ids && !ids.length) return;
  await db.$runCommandRaw({
    update: 'approvals',
    updates: [
      {
        q: {
          ...(ids ? { _id: { $in: ids } } : {}),
          status: { $ne: 'Pending' },
          'requestPayload.preview': { $exists: true },
        },
        u: { $unset: { 'requestPayload.preview': '' } },
        multi: true,
      },
    ],
  });
}
/**
 * Closes a pending approval and drops its preview in one transaction: a closed approval is never seen still holding
 * the preview (what an email would have said), not even for a moment. True when this call closed it.
 */
export async function closePending(
  ctx: Pick<Services, 'prisma'>,
  id: string,
  status: ApprovalStatus,
): Promise<boolean> {
  return ctx.prisma.$transaction(async (tx) => {
    const r = await tx.approval.updateMany({ where: { id, status: 'Pending' }, data: { status } });
    if (r.count) await clearPreviews(tx, [id]);
    return r.count > 0;
  });
}

export type ApprovalRow = Approval & {
  session: Pick<AgentSession, 'projectName' | 'mode' | 'provider'>;
  device: Pick<Device, 'name'>;
};
export const approvalInclude = {
  session: { select: { projectName: true, mode: true, provider: true } },
  device: { select: { name: true } },
} as const;

export function toApprovalDto(a: ApprovalRow): ApprovalDto {
  const payload = (a.requestPayload ?? {}) as { input?: unknown; remember?: unknown; preview?: unknown };
  // Over at its time, even when the clean-up that records it is late.
  const status = a.status === 'Pending' && !a.decision && a.expiresAt <= new Date() ? 'Expired' : a.status;
  // Shown only while it can still be decided (it is also deleted when the approval closes).
  const preview = status === 'Pending' ? IntegrationPreview.safeParse(payload.preview) : null;
  return {
    id: a.id,
    sessionId: a.sessionId,
    deviceId: a.deviceId,
    deviceName: a.device.name,
    projectName: a.session.projectName,
    sessionMode: a.session.mode,
    provider: ProviderId.catch('claude-code').parse(a.session.provider),
    requestId: a.requestId,
    toolName: a.toolName,
    input: typeof payload.input === 'string' ? payload.input : '{}',
    remember: typeof payload.remember === 'string' ? payload.remember : null,
    preview: preview?.success ? preview.data : null,
    status,
    decision: a.decision === 'allow' || a.decision === 'deny' ? a.decision : null,
    decisionMessage: a.decisionMessage,
    createdAt: a.createdAt.toISOString(),
    expiresAt: a.expiresAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null,
  };
}

/**
 * Answered (here or on the PC), expired or cancelled: its "Permission needed" / "Claude is asking
 * you" notification is done with, so it no longer counts as unread. Never inside a transaction (see
 * markApprovalNotificationsRead).
 */
async function markApprovalNotificationRead(db: Db, a: Pick<Approval, 'id' | 'userId'>, now: Date) {
  await markApprovalNotificationsRead(db, a.userId, [a.id], now);
}

/**
 * Best effort, so never inside a transaction: on MongoDB a write conflict aborts the whole transaction, and
 * swallowing the error here would only turn it into "Transaction … has been aborted" at commit. The
 * notification is written (created, then updated after the push) outside any transaction, right when an
 * approval opens, so a PC that resolves the request at once races it (1 Jan 2027: the PC's
 * "agent.permission.resolved" was rejected and never acknowledged; the approval stayed Pending on the phone).
 */
export async function markApprovalNotificationsRead(
  db: Db,
  userId: string,
  approvalIds: string[],
  now: Date,
): Promise<void> {
  if (!approvalIds.length) return;
  await db.notification
    .updateMany({
      where: { userId, dedupeKey: { in: approvalIds.map((id) => `approval:${id}`) }, readAt: null },
      data: { readAt: now },
    })
    .catch(() => undefined);
}

/** A new approval as the live event carries it: whole, unless it is big (a long tool input), then the app fetches. */
export const APPROVAL_EVENT_MAX = 16 * 1024;
export function approvalForEvent(a: ApprovalRow): { approval: ApprovalDto } | Record<string, never> {
  const dto = toApprovalDto(a);
  return JSON.stringify(dto).length <= APPROVAL_EVENT_MAX ? { approval: dto } : {};
}

async function notifyApproval(ctx: Services, a: Approval, kind: 'approval.created' | 'approval.updated') {
  const extra = { deviceId: a.deviceId, sessionId: a.sessionId };
  if (kind === 'approval.updated' && a.status !== 'Pending') {
    await markApprovalNotificationRead(ctx.prisma, a, ctx.now()).catch(() => undefined);
  }
  await notifyUser(
    ctx.bus,
    a.userId,
    kind === 'approval.created'
      ? createEvent('approval.created', { approvalId: a.id }, extra)
      : createEvent(
          'approval.updated',
          // Whole when the row came with its session and device (a decision): apps apply it without a fetch.
          {
            approvalId: a.id,
            status: a.status,
            ...('session' in a && 'device' in a ? approvalForEvent(a as ApprovalRow) : {}),
          },
          extra,
        ),
  );
}

/**
 * The PC holds a permission request for a decision from Pocket Agent. Called inside the event-ingest
 * transaction. Idempotent per (session, requestId).
 */
export async function openApproval(
  tx: Db,
  input: {
    userId: string;
    deviceId: string;
    sessionId: string;
    requestId: string;
    toolName: string;
    inputSummary: string;
    /** What "Allow for this session" would allow, when the PC offers it. */
    remember?: string;
    /** An MCP integration action: what it does (kept only while the approval is open). */
    preview?: IntegrationPreview;
    expiresAt: Date;
  },
): Promise<Approval | null> {
  const existing = await tx.approval.findUnique({
    where: { sessionId_requestId: { sessionId: input.sessionId, requestId: input.requestId } },
  });
  if (existing) return null;
  return tx.approval.create({
    data: {
      userId: input.userId,
      deviceId: input.deviceId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      toolName: input.toolName.slice(0, 200),
      requestPayload: {
        input: input.inputSummary,
        ...(input.remember ? { remember: input.remember } : {}),
        ...(input.preview ? { preview: input.preview } : {}),
      },
      expiresAt: input.expiresAt,
    },
  });
}

/**
 * The PC resolved the request itself (answered on the PC, timed out, cancelled). Runs in the ingest transaction:
 * the caller marks the approval's notification read after the commit (markApprovalNotificationsRead).
 */
export async function closeApprovalFromPc(
  tx: Db,
  sessionId: string,
  requestId: string,
  outcome: 'remote' | 'local' | 'auto_denied' | 'timeout' | 'cancelled',
): Promise<Approval | null> {
  if (outcome === 'remote') return null; // the decision ack settles it
  const status: ApprovalStatus = outcome === 'timeout' ? 'Expired' : 'Cancelled';
  const a = await tx.approval.findUnique({ where: { sessionId_requestId: { sessionId, requestId } } });
  if (!a || a.status !== 'Pending') return null;
  const r = await tx.approval.updateMany({ where: { id: a.id, status: 'Pending' }, data: { status } });
  if (!r.count) return null;
  await clearPreviews(tx, [a.id]);
  return { ...a, status };
}

/**
 * The session ended (its PC stopped it, or it crashed) with requests still open: nothing can
 * answer them any more, so they are cancelled now instead of waiting to expire. Runs in the ingest transaction:
 * the caller marks their notifications read after the commit (markApprovalNotificationsRead).
 */
export async function closeApprovalsOfEndedSession(tx: Db, sessionId: string): Promise<Approval[]> {
  const open = await tx.approval.findMany({ where: { sessionId, status: 'Pending' } });
  const closed: Approval[] = [];
  for (const a of open) {
    const r = await tx.approval.updateMany({
      where: { id: a.id, status: 'Pending' },
      data: { status: 'Cancelled' },
    });
    if (!r.count) continue;
    closed.push({ ...a, status: 'Cancelled' });
  }
  await clearPreviews(
    tx,
    closed.map((a) => a.id),
  );
  return closed;
}

export class DecisionError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'already_decided'
      | 'expired'
      | 'not_pending'
      | 'device_offline'
      | 'answers_not_supported'
      | 'invalid_answers'
      | 'remember_not_offered',
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

/**
 * Records a decision exactly once (compare-and-set on Pending + no decision + not expired), then
 * sends it to the PC. The approval only becomes Approved/Denied when the PC confirms it applied
 * the decision; a decision that arrives too late becomes Cancelled — never "Approved".
 */
/** The question texts in an AskUserQuestion request's stored input summary. */
function askedQuestions(inputSummary: string): string[] {
  try {
    const q = (JSON.parse(inputSummary) as { questions?: unknown }).questions;
    if (!Array.isArray(q)) return [];
    return q
      .map((x) => (x && typeof x === 'object' ? (x as { question?: unknown }).question : undefined))
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch {
    return [];
  }
}

export async function decideApproval(
  ctx: Services,
  input: {
    userId: string;
    approvalId: string;
    decision: 'allow' | 'deny';
    message?: string;
    /** Answers to Claude's question; only accepted for an AskUserQuestion request. */
    answers?: Record<string, string>;
    /** Allow what the request offered for the rest of the session (only when it offered it). */
    remember?: boolean;
    ip?: string;
  },
): Promise<ApprovalRow> {
  const a = await ctx.prisma.approval.findFirst({
    where: { id: input.approvalId, userId: input.userId },
    include: { ...approvalInclude, device: { omit: NO_MIRROR }, session: true },
  });
  if (!a) throw new DecisionError('not_found', 'Not found', 404);
  if (a.decision) throw new DecisionError('already_decided', 'This request was already answered.');
  if (a.status !== 'Pending')
    throw new DecisionError('not_pending', 'This request is no longer waiting for a decision.');

  // Answers exist for one tool only, and only for the questions Claude actually asked.
  const answers = input.decision === 'allow' ? input.answers : undefined;
  if (answers) {
    if (a.toolName !== 'AskUserQuestion')
      throw new DecisionError('answers_not_supported', 'Only a question from Claude can be answered.', 400);
    const stored = (a.requestPayload ?? {}) as { input?: unknown };
    const asked = askedQuestions(typeof stored.input === 'string' ? stored.input : '{}');
    const given = Object.keys(answers);
    if (!asked.length || given.length !== asked.length || !given.every((q) => asked.includes(q)))
      throw new DecisionError('invalid_answers', 'Answer every question Claude asked.', 400);
  }

  // "For this session": only with allow, and only what the PC offered for this very request.
  const offered = ((a.requestPayload ?? {}) as { remember?: unknown }).remember;
  const remember = input.decision === 'allow' && input.remember === true;
  if (remember && typeof offered !== 'string')
    throw new DecisionError('remember_not_offered', 'This request can only be allowed once.', 400);

  const now = ctx.now();
  if (a.expiresAt <= now) {
    await closePending(ctx, a.id, 'Expired');
    throw new DecisionError('expired', 'This request expired; Claude Code handled it on the PC.');
  }
  const online =
    !a.device.revokedAt &&
    a.device.status === 'Online' &&
    (await ctx.redis.exists(redisKey(ctx, 'presence', a.deviceId)).catch(() => 0)) === 1;
  // Don't consume the decision if it can't reach the PC; the request stays answerable.
  if (!online)
    throw new DecisionError('device_offline', 'Your PC is offline, so the decision cannot reach it.');

  const message = input.decision === 'deny' ? input.message?.trim() || 'Denied in Pocket Agent' : null;
  const r = await ctx.prisma.approval.updateMany({
    where: { id: a.id, status: 'Pending', decision: null, expiresAt: { gt: now } },
    data: {
      decision: input.decision,
      decisionMessage: message,
      ...(answers ? { decisionAnswers: answers } : {}),
      ...(remember ? { decisionRemember: true } : {}),
      decidedByUserId: input.userId,
      decidedAt: now,
    },
  });
  if (!r.count) throw new DecisionError('already_decided', 'This request was already answered.');

  await audit(ctx.prisma, {
    userId: input.userId,
    actorType: 'user',
    actorId: input.userId,
    action: 'approval.decided',
    targetType: 'approval',
    targetId: a.id,
    metadata: {
      decision: input.decision,
      toolName: a.toolName,
      // That the question was answered here, not what was answered.
      ...(answers ? { answered: Object.keys(answers).length } : {}),
      // Allowed for the rest of the session: what exactly, always on record.
      ...(remember ? { rememberedForSession: String(offered) } : {}),
      sessionId: a.sessionId,
      deviceId: a.deviceId,
    },
    ip: input.ip ?? null,
  });

  const frame = BackendToAgent.parse(
    createEvent(
      'approval.decision',
      {
        approvalId: a.id,
        requestId: a.requestId,
        decision: input.decision,
        ...(message ? { message } : {}),
        ...(answers ? { answers } : {}),
        ...(remember ? { remember: true } : {}),
      },
      { deviceId: a.deviceId, sessionId: a.session.externalSessionId },
    ),
  );
  await ctx.bus.publish(CHANNELS.agentCommands, JSON.stringify({ deviceId: a.deviceId, frame }));

  const updated = await ctx.prisma.approval.findUniqueOrThrow({
    where: { id: a.id },
    include: approvalInclude,
  });
  await notifyApproval(ctx, updated, 'approval.updated');
  return updated;
}

/**
 * Decisions made but not yet applied by the PC (it went away right after: a restart, a crash):
 * sent again when it connects. The PC applies each once (by approval id) and acknowledges it.
 */
export async function resendDecisions(ctx: Services, deviceId: string): Promise<number> {
  const due = await ctx.prisma.approval.findMany({
    where: { deviceId, status: 'Pending', decision: { not: null }, expiresAt: { gt: ctx.now() } },
    include: { session: true },
    take: 100,
  });
  for (const a of due) {
    const frame = BackendToAgent.parse(
      createEvent(
        'approval.decision',
        {
          approvalId: a.id,
          requestId: a.requestId,
          decision: a.decision as 'allow' | 'deny',
          ...(a.decisionMessage ? { message: a.decisionMessage } : {}),
          // The whole decision, as it was first sent.
          ...(a.decisionAnswers && typeof a.decisionAnswers === 'object'
            ? { answers: a.decisionAnswers as Record<string, string> }
            : {}),
          ...(a.decisionRemember ? { remember: true } : {}),
        },
        { deviceId: a.deviceId, sessionId: a.session.externalSessionId },
      ),
    );
    await ctx.bus.publish(CHANNELS.agentCommands, JSON.stringify({ deviceId: a.deviceId, frame }));
  }
  return due.length;
}

/** The PC reports whether it applied the decision. */
export async function applyDecisionAck(
  ctx: Services,
  device: { id: string },
  ack: { approvalId: string; result: 'applied' | 'stale' },
): Promise<void> {
  const a = await ctx.prisma.approval.findUnique({ where: { id: ack.approvalId } });
  if (!a || a.deviceId !== device.id || a.status !== 'Pending' || !a.decision) return;
  const status: ApprovalStatus =
    ack.result === 'stale' ? 'Cancelled' : a.decision === 'allow' ? 'Approved' : 'Denied';
  if (await closePending(ctx, a.id, status)) {
    await audit(ctx.prisma, {
      userId: a.userId,
      actorType: 'device',
      actorId: device.id,
      action: 'approval.applied',
      targetType: 'approval',
      targetId: a.id,
      metadata: { result: ack.result, status },
    });
    await notifyApproval(ctx, { ...a, status }, 'approval.updated');
  }
}

export async function expireApprovals(ctx: Services): Promise<number> {
  const due = await ctx.prisma.approval.findMany({
    where: { status: 'Pending', expiresAt: { lt: ctx.now() } },
    take: 500,
  });
  let n = 0;
  for (const a of due) {
    if (await closePending(ctx, a.id, 'Expired')) {
      n++;
      await notifyApproval(ctx, { ...a, status: 'Expired' }, 'approval.updated');
    }
  }
  // Any closed approval still holding a preview (belt and braces).
  await clearPreviews(ctx.prisma);
  return n;
}

export { notifyApproval };
