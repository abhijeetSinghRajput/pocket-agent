import { randomBytes } from 'node:crypto';
import {
  BackendToAgent,
  createEvent,
  DRAFT_BODY_MAX_BYTES,
  DRAFT_CLAIM_LEASE_MS,
  DraftBody,
  EDITABLE_DRAFT_STATUSES,
  type DraftStatus,
  type WorkflowDraftView,
} from '@pocket-agent/protocol';
import type { AppContext } from '../context.js';
import { dueAt } from '../jobs/due.js';
import { NO_MIRROR } from '../db/device-fields.js';
import { pcOnline } from '../devices/ask-pc.js';
import type { WorkflowDraft } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';
import { CHANNELS, notifyUser, type Bus } from '../realtime/bus.js';

/**
 * Drafts (D4, plan §5.6): proposals written by the apps, never revisions. Only the PC validates a
 * draft and turns it into a revision; the cloud hands a draft to the PC under a claim token with a
 * short lease, and accepts the PC's result only with that token.
 */

export type Services = AppContext & { bus: Bus };

export function draftView(d: WorkflowDraft): WorkflowDraftView {
  const result = d.result as WorkflowDraftView['result'];
  return {
    draftId: d.id,
    deviceId: d.deviceId,
    workflowId: d.workflowId,
    baseRev: d.baseRev,
    baseRevHash: d.baseRevHash,
    body: d.body as WorkflowDraftView['body'],
    version: d.version,
    status: d.status as DraftStatus,
    result: result ?? null,
    supersededBy: d.supersededBy,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
    submittedAt: d.submittedAt.toISOString(),
    resolvedAt: d.resolvedAt?.toISOString() ?? null,
  };
}

export class DraftError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly current?: WorkflowDraftView,
  ) {
    super(message);
  }
}

/** Sends a frame to the PC through whichever instance holds its connection (best effort). */
export async function sendToPc(ctx: Services, deviceId: string, frame: BackendToAgent): Promise<void> {
  await ctx.bus.publish(CHANNELS.agentCommands, JSON.stringify({ deviceId, frame })).catch(() => undefined);
}

/** Tells an online PC about drafts waiting for it (oldest first). */
export async function announceDrafts(ctx: Services, deviceId: string): Promise<void> {
  const device = await ctx.prisma.device.findUnique({
    where: { id: deviceId },
    select: { id: true, status: true, revokedAt: true },
  });
  if (!device || device.revokedAt || !(await pcOnline(ctx, device))) return;
  const drafts = await ctx.prisma.workflowDraft.findMany({
    where: { deviceId, status: 'pending' },
    orderBy: { submittedAt: 'asc' },
    take: 200,
  });
  if (!drafts.length) return;
  await sendToPc(
    ctx,
    deviceId,
    BackendToAgent.parse(
      createEvent(
        'workflow.drafts.pending',
        {
          items: drafts.map((d) => ({
            draftId: d.id,
            version: d.version,
            workflowId: d.workflowId,
            baseRev: d.baseRev,
            submittedAt: d.submittedAt.toISOString(),
          })),
        },
        { deviceId },
      ),
    ),
  );
}

function checkBody(body: unknown): DraftBody {
  const parsed = DraftBody.safeParse(body);
  if (!parsed.success)
    throw new DraftError(400, 'invalid_draft', parsed.error.issues[0]?.message ?? 'Invalid draft.');
  if (Buffer.byteLength(JSON.stringify(parsed.data), 'utf8') > DRAFT_BODY_MAX_BYTES)
    throw new DraftError(413, 'draft_too_large', 'The draft is larger than 1 MB.');
  return parsed.data;
}

async function changed(ctx: Services, userId: string, d: WorkflowDraft) {
  await notifyUser(
    ctx.bus,
    userId,
    createEvent('workflow.draft.changed', {
      deviceId: d.deviceId,
      draftId: d.id,
      status: d.status as DraftStatus,
    }),
  );
}

export async function createDraft(
  ctx: Services,
  userId: string,
  input: {
    id: string;
    deviceId: string;
    workflowId: string | null;
    baseRev: number | null;
    baseRevHash: string | null;
    body: unknown;
  },
): Promise<{ draft: WorkflowDraftView; created: boolean }> {
  const existing = await ctx.prisma.workflowDraft.findUnique({ where: { id: input.id } });
  if (existing) {
    if (existing.userId !== userId) throw new DraftError(409, 'draft_id_taken', 'Use a new draft id.');
    return { draft: draftView(existing), created: false };
  }
  const body = checkBody(input.body);
  const device = await ctx.prisma.device.findFirst({
    where: { id: input.deviceId, userId },
    omit: NO_MIRROR,
  });
  if (!device) throw new DraftError(404, 'not_found', 'No such PC.');
  if (device.revokedAt) throw new DraftError(409, 'device_revoked', 'This PC was removed.');
  if (input.workflowId) {
    const wf = await ctx.prisma.workflow.findFirst({
      where: { id: input.workflowId, userId, deviceId: device.id },
    });
    if (!wf) throw new DraftError(404, 'not_found', 'No such workflow on this PC.');
    if (input.baseRev === null || !input.baseRevHash)
      throw new DraftError(400, 'base_required', 'An edit must name the revision it was made from.');
    const base = await ctx.prisma.workflowRevision.findUnique({
      where: { workflowId_rev: { workflowId: input.workflowId, rev: input.baseRev } },
      select: { hash: true },
    });
    if (!base || base.hash !== input.baseRevHash)
      throw new DraftError(409, 'unknown_base', 'That revision is not in the cloud copy.');
  } else if (input.baseRev !== null || input.baseRevHash) {
    throw new DraftError(400, 'invalid_draft', 'A new workflow has no base revision.');
  }
  const draft = await ctx.prisma.workflowDraft.create({
    data: {
      id: input.id,
      userId,
      deviceId: device.id,
      workflowId: input.workflowId,
      baseRev: input.baseRev,
      baseRevHash: input.baseRevHash,
      body: body as object,
    },
  });
  await audit(ctx.prisma, {
    userId,
    actorType: 'user',
    actorId: userId,
    action: 'workflow.draft_saved',
    targetType: 'workflow_draft',
    targetId: draft.id,
    metadata: { created: true, ...(input.workflowId ? { workflowId: input.workflowId } : {}) },
  });
  await changed(ctx, userId, draft);
  await announceDrafts(ctx, device.id);
  return { draft: draftView(draft), created: true };
}

async function mine(ctx: Services, userId: string, id: string): Promise<WorkflowDraft> {
  const d = await ctx.prisma.workflowDraft.findUnique({ where: { id } });
  if (!d || d.userId !== userId) throw new DraftError(404, 'not_found', 'No such draft.');
  return d;
}

/** Saves an edit with optimistic locking: a stale version is refused with the current copy. */
export async function updateDraft(
  ctx: Services,
  userId: string,
  id: string,
  version: number,
  body: unknown,
): Promise<WorkflowDraftView> {
  const d = await mine(ctx, userId, id);
  if (d.status === 'claimed')
    throw new DraftError(
      409,
      'being_checked',
      'Being checked by your PC. Try again in a moment.',
      draftView(d),
    );
  if (!EDITABLE_DRAFT_STATUSES.has(d.status as DraftStatus))
    throw new DraftError(409, 'not_editable', `A ${d.status} draft can't be edited.`, draftView(d));
  const parsed = checkBody(body);
  const r = await ctx.prisma.workflowDraft.updateMany({
    where: { id, version, status: { in: [...EDITABLE_DRAFT_STATUSES] } },
    data: {
      body: parsed as object,
      version: { increment: 1 },
      status: 'pending',
      result: null,
      resolvedAt: null,
      submittedAt: new Date(),
    },
  });
  const now = await mine(ctx, userId, id);
  if (!r.count)
    throw new DraftError(409, 'version_conflict', 'This draft was changed elsewhere.', draftView(now));
  await audit(ctx.prisma, {
    userId,
    actorType: 'user',
    actorId: userId,
    action: 'workflow.draft_saved',
    targetType: 'workflow_draft',
    targetId: id,
    metadata: { version: now.version },
  });
  await changed(ctx, userId, now);
  await announceDrafts(ctx, now.deviceId);
  return draftView(await mine(ctx, userId, id));
}

export async function discardDraft(ctx: Services, userId: string, id: string): Promise<WorkflowDraftView> {
  const d = await mine(ctx, userId, id);
  const r = await ctx.prisma.workflowDraft.updateMany({
    where: { id, status: { in: ['pending', 'rejected', 'conflict', 'orphaned'] } },
    data: { status: 'withdrawn', resolvedAt: new Date() },
  });
  if (!r.count)
    throw new DraftError(409, 'not_discardable', `A ${d.status} draft can't be discarded.`, draftView(d));
  await audit(ctx.prisma, {
    userId,
    actorType: 'user',
    actorId: userId,
    action: 'workflow.draft_discarded',
    targetType: 'workflow_draft',
    targetId: id,
  });
  const now = await mine(ctx, userId, id);
  await changed(ctx, userId, now);
  return draftView(now);
}

/**
 * Rebase (plan §5.6): a new draft with the old one's content on the current head; the old draft
 * becomes `superseded` and stays, linked to the new one.
 */
export async function rebaseDraft(
  ctx: Services,
  userId: string,
  id: string,
  input: { newId: string; onRev: number; onRevHash: string },
) {
  const old = await mine(ctx, userId, id);
  if (old.status === 'claimed')
    throw new DraftError(
      409,
      'being_checked',
      'Your PC is checking this draft. Try again in a moment.',
      draftView(old),
    );
  if (!['conflict', 'rejected', 'pending'].includes(old.status))
    throw new DraftError(409, 'not_rebasable', `A ${old.status} draft can't be rebased.`, draftView(old));
  if (!old.workflowId) throw new DraftError(400, 'not_rebasable', 'A new workflow has no base.');
  if (await ctx.prisma.workflowDraft.findUnique({ where: { id: input.newId }, select: { id: true } }))
    throw new DraftError(409, 'draft_id_taken', 'Use a new draft id for the rebased draft.');
  // Retire the old draft first, and only if nobody (the PC's claim) took it meanwhile.
  const retired = await ctx.prisma.workflowDraft.updateMany({
    where: { id, status: { in: ['conflict', 'rejected', 'pending'] } },
    data: { status: 'superseded', supersededBy: input.newId, resolvedAt: new Date() },
  });
  if (!retired.count) {
    const now = await mine(ctx, userId, id);
    throw new DraftError(
      409,
      'being_checked',
      'Your PC is checking this draft. Try again in a moment.',
      draftView(now),
    );
  }
  let created: Awaited<ReturnType<typeof createDraft>>;
  try {
    created = await createDraft(ctx, userId, {
      id: input.newId,
      deviceId: old.deviceId,
      workflowId: old.workflowId,
      baseRev: input.onRev,
      baseRevHash: input.onRevHash,
      body: old.body,
    });
  } catch (err) {
    // The new draft couldn't be made: the old one goes back to what it was (never lost).
    await ctx.prisma.workflowDraft.updateMany({
      where: { id, status: 'superseded', supersededBy: input.newId },
      data: { status: old.status, supersededBy: null, resolvedAt: old.resolvedAt },
    });
    throw err;
  }
  await changed(ctx, userId, await mine(ctx, userId, id));
  return created.draft;
}

/** The PC claims a draft to check it (plan §5.6 step 2). */
export async function claimDraft(ctx: Services, deviceId: string, draftId: string, version: number) {
  const d = await ctx.prisma.workflowDraft.findUnique({ where: { id: draftId } });
  if (!d || d.deviceId !== deviceId || !['pending', 'claimed'].includes(d.status))
    return { draftId, error: 'gone' as const };
  if (d.version !== version) return { draftId, error: 'changed' as const };
  if (d.status === 'claimed' && d.leaseUntil && d.leaseUntil > new Date())
    return { draftId, error: 'claimed' as const };
  const claimToken = randomBytes(24).toString('base64url');
  const leaseUntil = new Date(Date.now() + DRAFT_CLAIM_LEASE_MS);
  const r = await ctx.prisma.workflowDraft.updateMany({
    where: { id: draftId, version, status: d.status },
    data: { status: 'claimed', claimToken, leaseUntil },
  });
  if (!r.count) return { draftId, error: 'changed' as const };
  dueAt(ctx, 'draft-claim', leaseUntil);
  await changed(ctx, d.userId, { ...d, status: 'claimed' });
  return {
    draftId,
    version,
    claimToken,
    leaseUntil: leaseUntil.toISOString(),
    workflowId: d.workflowId,
    baseRev: d.baseRev,
    baseRevHash: d.baseRevHash,
    body: d.body as DraftBody,
  };
}

/** Returns expired claims to `pending` (the PC lost the lease; it will be offered again). */
export async function releaseExpiredClaims(ctx: Services): Promise<number> {
  const due = await ctx.prisma.workflowDraft.findMany({
    where: { status: 'claimed', leaseUntil: { lt: new Date() } },
    select: { id: true, userId: true, deviceId: true },
    take: 200,
  });
  for (const d of due) {
    const r = await ctx.prisma.workflowDraft.updateMany({
      where: { id: d.id, status: 'claimed', leaseUntil: { lt: new Date() } },
      data: { status: 'pending', claimToken: null, leaseUntil: null },
    });
    if (r.count)
      await notifyUser(
        ctx.bus,
        d.userId,
        createEvent('workflow.draft.changed', { deviceId: d.deviceId, draftId: d.id, status: 'pending' }),
      );
  }
  return due.length;
}
