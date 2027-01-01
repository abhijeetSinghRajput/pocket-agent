import {
  parseSyncData,
  RUN_LOG_CLOUD_MAX_BYTES,
  STEP_OUTPUT_CLOUD_MAX_BYTES,
  type DraftResult,
  type RevisionState,
  type SkillBlob,
  type SyncItem,
  type WorkflowLogEntry,
  type WorkflowRevision,
  type WorkflowRunRecord,
  type WorkflowStepRecord,
  type WorkflowSummary,
} from '@pocket-agent/protocol';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@pocket-agent/protocol';
import type { AppContext } from '../context.js';
import type { Prisma } from '../generated/prisma/client.js';
import { audit } from '../lib/audit.js';

/**
 * Applies the PC's numbered store changes to the cloud copy (plan §5.2). The PC is the only
 * writer: every item must belong to a workflow of the sending device, revisions are immutable (a
 * different hash for a stored revision is refused), and draft results count only with the claim
 * token the cloud handed out. Items at or below the device's acknowledged seq are skipped, so a
 * resend after reconnect is harmless.
 */

type Tx = Prisma.TransactionClient;
type DeviceRef = { id: string; userId: string };

export interface SyncOutcome {
  ackedSeq: number;
  rejected: Array<{ seq: number; error: string }>;
  workflowIds: string[];
  /** The batch started after a gap: the PC is asked to resync. */
  gap: boolean;
  draftsChanged: Array<{ draftId: string; status: string }>;
  /** New revisions the PC wrote itself (for example from a chat), pending the user's review. */
  toReview: Array<{ workflowId: string; rev: number; name: string }>;
  /** A chunk could not be applied (the database was slow or refused): what was applied before it stays. */
  failed?: string;
}

/**
 * Items applied per transaction. A whole batch (up to 400 items, ~10 writes each) in one
 * transaction outran the 30 s limit on a small database, was rolled back every time, and the PC
 * sent it again forever: nothing new reached the cloud (2026-12-25). Small chunks commit as they go.
 */
const SYNC_CHUNK = 20;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const json = (v: unknown) => v as Prisma.InputJsonValue;
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null), 'utf8');

class Reject extends Error {}

async function ownWorkflow(
  tx: Tx,
  device: DeviceRef,
  workflowId: string,
  createWith?: { name: string; agentId: string | null; at: string },
) {
  const wf = await tx.workflow.findUnique({ where: { id: workflowId }, select: { deviceId: true } });
  if (wf) {
    if (wf.deviceId !== device.id) throw new Reject('workflow belongs to another device');
    return;
  }
  if (!createWith) throw new Reject('unknown workflow');
  await tx.workflow.create({
    data: {
      id: workflowId,
      userId: device.userId,
      deviceId: device.id,
      name: createWith.name,
      agentId: createWith.agentId,
      pcUpdatedAt: new Date(createWith.at),
    },
  });
}

async function ownRun(tx: Tx, device: DeviceRef, runId: string) {
  const run = await tx.workflowRun.findUnique({
    where: { id: runId },
    select: { workflow: { select: { deviceId: true } }, logBytes: true },
  });
  if (!run) throw new Reject('unknown run');
  if (run.workflow.deviceId !== device.id) throw new Reject('run belongs to another device');
  return run;
}

/** Caps one step's output for the cloud (the PC keeps the full copy). */
function capStep(st: WorkflowStepRecord): { output: unknown; finalText?: string; truncated: boolean } {
  let truncated = false;
  let output: unknown = st.output;
  if (output !== undefined && bytes(output) > STEP_OUTPUT_CLOUD_MAX_BYTES) {
    output = { truncated: true, note: 'Too large for the cloud copy; the full output is on the PC.' };
    truncated = true;
  }
  let finalText = st.finalText;
  if (finalText && Buffer.byteLength(finalText, 'utf8') > STEP_OUTPUT_CLOUD_MAX_BYTES) {
    finalText =
      finalText.slice(0, STEP_OUTPUT_CLOUD_MAX_BYTES / 4) + '\n… (truncated; the full text is on the PC)';
    truncated = true;
  }
  return { output, ...(finalText !== undefined ? { finalText } : {}), truncated };
}

async function applyItem(
  tx: Tx,
  device: DeviceRef,
  item: SyncItem,
  data: unknown,
  out: SyncOutcome,
  touched: Set<string>,
) {
  switch (item.entity) {
    case 'workflow': {
      if (item.op === 'tombstone') {
        const wf = await tx.workflow.findUnique({ where: { id: item.key }, select: { deviceId: true } });
        if (!wf) return;
        if (wf.deviceId !== device.id) throw new Reject('workflow belongs to another device');
        await tx.workflow.delete({ where: { id: item.key } });
        // Open drafts of a deleted workflow are kept (plan §5.6): orphaned, never discarded.
        const drafts = await tx.workflowDraft.findMany({
          where: { workflowId: item.key, status: { in: ['pending', 'claimed', 'rejected', 'conflict'] } },
          select: { id: true },
        });
        await tx.workflowDraft.updateMany({
          where: { id: { in: drafts.map((d) => d.id) } },
          data: { status: 'orphaned', claimToken: null, leaseUntil: null },
        });
        for (const d of drafts) out.draftsChanged.push({ draftId: d.id, status: 'orphaned' });
        touched.add(item.key);
        return;
      }
      const s = data as WorkflowSummary;
      if (s.workflowId !== item.key) throw new Reject('key mismatch');
      await ownWorkflow(tx, device, s.workflowId, { name: s.name, agentId: s.agentId, at: s.updatedAt });
      await tx.workflow.update({
        where: { id: s.workflowId },
        data: {
          name: s.name,
          enabled: s.enabled,
          activeRev: s.activeRev,
          eligibleRev: s.eligibleRev,
          headRev: s.headRev,
          agentId: s.agentId,
          nextRunAt: s.nextRunAt ? new Date(s.nextRunAt) : null,
          lastRunAt: s.lastRunAt ? new Date(s.lastRunAt) : null,
          lastRunStatus: s.lastRunStatus,
          pcUpdatedAt: new Date(s.updatedAt),
          syncedAt: new Date(),
        },
      });
      touched.add(s.workflowId);
      return;
    }
    case 'revision': {
      const r = data as WorkflowRevision;
      if (item.key !== `${r.workflowId}:${r.rev}`) throw new Reject('key mismatch');
      // The cloud recomputes the hashes: a revision whose content doesn't match its hash is refused.
      const expected = sha(
        canonicalJson({ workflowId: r.workflowId, rev: r.rev, origin: r.origin, definition: r.definition }),
      );
      if (expected !== r.hash || sha(canonicalJson(r.definition.policy)) !== r.policyHash)
        throw new Reject('revision hash mismatch');
      await ownWorkflow(tx, device, r.workflowId, {
        name: r.definition.name,
        agentId: r.definition.agent?.id ?? null,
        at: r.createdAt,
      });
      const existing = await tx.workflowRevision.findUnique({
        where: { workflowId_rev: { workflowId: r.workflowId, rev: r.rev } },
        select: { hash: true },
      });
      if (existing) {
        if (existing.hash !== r.hash) throw new Reject('revisions are immutable');
        return;
      }
      await tx.workflowRevision.create({
        data: {
          workflowId: r.workflowId,
          rev: r.rev,
          hash: r.hash,
          policyHash: r.policyHash,
          origin: json(r.origin),
          definition: json(r.definition),
          createdAt: new Date(r.createdAt),
        },
      });
      if (r.origin.kind === 'pc')
        out.toReview.push({ workflowId: r.workflowId, rev: r.rev, name: r.definition.name });
      touched.add(r.workflowId);
      return;
    }
    case 'revisionState': {
      const s = data as RevisionState;
      if (item.key !== `${s.workflowId}:${s.rev}`) throw new Reject('key mismatch');
      await ownWorkflow(tx, device, s.workflowId);
      const row = {
        status: s.status,
        changedAt: new Date(s.changedAt),
        changedBy: s.changedBy ? json(s.changedBy) : null,
        reason: s.reason ?? null,
        supersededByRev: s.supersededByRev ?? null,
        approval: s.approval ? json(s.approval) : null,
      };
      await tx.revisionState.upsert({
        where: { workflowId_rev: { workflowId: s.workflowId, rev: s.rev } },
        create: { workflowId: s.workflowId, rev: s.rev, ...row },
        update: row,
      });
      touched.add(s.workflowId);
      return;
    }
    case 'skill': {
      const b = data as SkillBlob;
      if (item.key !== b.sha256) throw new Reject('key mismatch');
      if (sha(canonicalJson({ name: b.name, files: b.files })) !== b.sha256)
        throw new Reject('skill hash mismatch');
      await tx.skillBlob.upsert({
        where: { userId_sha256: { userId: device.userId, sha256: b.sha256 } },
        create: {
          userId: device.userId,
          sha256: b.sha256,
          name: b.name,
          files: json(b.files),
          size: bytes(b.files),
        },
        update: {},
      });
      return;
    }
    case 'run': {
      if (item.op === 'tombstone') {
        const run = await tx.workflowRun.findUnique({
          where: { id: item.key },
          select: { workflow: { select: { deviceId: true, id: true } } },
        });
        if (!run) return;
        if (run.workflow.deviceId !== device.id) throw new Reject('run belongs to another device');
        await tx.workflowRun.delete({ where: { id: item.key } });
        touched.add(run.workflow.id);
        return;
      }
      const r = data as WorkflowRunRecord;
      if (item.key !== r.runId) throw new Reject('key mismatch');
      await ownWorkflow(tx, device, r.workflowId);
      const existing = await tx.workflowRun.findUnique({
        where: { id: r.runId },
        select: { workflowId: true },
      });
      if (existing && existing.workflowId !== r.workflowId) throw new Reject('run moved workflow');
      const row = {
        rev: r.rev,
        revHash: r.revHash,
        trigger: json(r.trigger),
        status: r.status,
        failureCode: r.failureCode ?? null,
        failureDetail: r.failureDetail ?? null,
        startedAt: new Date(r.startedAt),
        endedAt: r.endedAt ? new Date(r.endedAt) : null,
        agent: r.agent ? json(r.agent) : null,
        usage: r.usage ? json(r.usage) : null,
        syncedAt: new Date(),
      };
      await tx.workflowRun.upsert({
        where: { id: r.runId },
        create: { id: r.runId, workflowId: r.workflowId, ...row },
        update: row,
      });
      touched.add(r.workflowId);
      return;
    }
    case 'step': {
      const st = data as WorkflowStepRecord;
      if (item.key !== `${st.runId}:${st.stepId}:${st.attempt}`) throw new Reject('key mismatch');
      await ownRun(tx, device, st.runId);
      const capped = capStep(st);
      const row = {
        kind: st.kind,
        status: st.status,
        startedAt: new Date(st.startedAt),
        endedAt: st.endedAt ? new Date(st.endedAt) : null,
        output: capped.output === undefined ? null : json(capped.output),
        finalText: capped.finalText ?? null,
        failureCode: st.failureCode ?? null,
        failureDetail: st.failureDetail ?? null,
        usage: st.usage ? json(st.usage) : null,
      };
      await tx.workflowRunStep.upsert({
        where: { runId_stepId_attempt: { runId: st.runId, stepId: st.stepId, attempt: st.attempt } },
        create: { runId: st.runId, stepId: st.stepId, attempt: st.attempt, ...row },
        update: row,
      });
      if (capped.truncated)
        await tx.workflowRun.update({ where: { id: st.runId }, data: { truncated: true } });
      return;
    }
    case 'log': {
      const e = data as WorkflowLogEntry;
      if (item.key !== `${e.runId}:${e.seq}`) throw new Reject('key mismatch');
      const run = await ownRun(tx, device, e.runId);
      const size = bytes(e.data);
      if (run.logBytes + size > RUN_LOG_CLOUD_MAX_BYTES) {
        await tx.workflowRun.update({ where: { id: e.runId }, data: { truncated: true } });
        return;
      }
      // A log entry already stored is kept as it is (and not counted twice).
      const stored = await tx.workflowRunLog.findUnique({
        where: { runId_seq: { runId: e.runId, seq: e.seq } },
        select: { id: true },
      });
      if (stored) return;
      await tx.workflowRunLog.create({
        data: { runId: e.runId, seq: e.seq, at: new Date(e.at), kind: e.kind, data: json(e.data) },
      });
      await tx.workflowRun.update({ where: { id: e.runId }, data: { logBytes: { increment: size } } });
      return;
    }
    case 'draftResult': {
      const r = data as DraftResult;
      if (item.key !== r.draftId) throw new Reject('key mismatch');
      const draft = await tx.workflowDraft.findUnique({ where: { id: r.draftId } });
      if (!draft || draft.deviceId !== device.id) throw new Reject('unknown draft');
      // Only the claim this PC was given counts; a stale result (draft edited, lease lost) is dropped.
      if (draft.claimToken !== r.claimToken || draft.version !== r.version || draft.status !== 'claimed')
        throw new Reject('stale draft result');
      const { claimToken: _t, ...result } = r;
      void _t;
      await tx.workflowDraft.update({
        where: { id: r.draftId },
        data: {
          status: r.outcome,
          result: json(result),
          claimToken: null,
          leaseUntil: null,
          resolvedAt: new Date(),
          ...(r.outcome === 'accepted' && r.workflowId ? { workflowId: r.workflowId } : {}),
        },
      });
      await audit(tx, {
        userId: device.userId,
        actorType: 'device',
        actorId: device.id,
        action: 'workflow.draft_resolved',
        targetType: 'workflow_draft',
        targetId: r.draftId,
        metadata: {
          outcome: r.outcome,
          ...(r.rev ? { rev: r.rev } : {}),
          ...(r.revHash ? { revHash: r.revHash } : {}),
        },
      });
      out.draftsChanged.push({ draftId: r.draftId, status: r.outcome });
      if (r.workflowId) touched.add(r.workflowId);
      return;
    }
  }
}

export async function applySync(
  ctx: Pick<AppContext, 'prisma'>,
  device: DeviceRef,
  payload: { fromSeq: number; items: SyncItem[] },
): Promise<SyncOutcome> {
  const items = [...payload.items].sort((a, b) => a.seq - b.seq);
  const out: SyncOutcome = {
    ackedSeq: 0,
    rejected: [],
    workflowIds: [],
    gap: false,
    draftsChanged: [],
    toReview: [],
  };
  const ids = new Set<string>();
  for (let i = 0; i < items.length; i += SYNC_CHUNK) {
    let part: SyncOutcome;
    try {
      part = await applyChunk(ctx, device, {
        fromSeq: payload.fromSeq,
        items: items.slice(i, i + SYNC_CHUNK),
      });
    } catch (err) {
      // What was committed so far is acknowledged; the PC sends the rest again.
      out.failed = err instanceof Error ? err.message.slice(0, 300) : 'error';
      break;
    }
    out.ackedSeq = part.ackedSeq;
    out.rejected.push(...part.rejected);
    out.draftsChanged.push(...part.draftsChanged);
    out.toReview.push(...part.toReview);
    for (const id of part.workflowIds) ids.add(id);
    if (part.gap) {
      out.gap = true;
      break;
    }
  }
  if (!items.length) {
    const row = await ctx.prisma.device.findUniqueOrThrow({
      where: { id: device.id },
      select: { workflowSyncSeq: true },
    });
    out.ackedSeq = row.workflowSyncSeq;
  }
  out.workflowIds = [...ids];
  return out;
}

async function applyChunk(
  ctx: Pick<AppContext, 'prisma'>,
  device: DeviceRef,
  payload: { fromSeq: number; items: SyncItem[] },
): Promise<SyncOutcome> {
  return ctx.prisma.$transaction(
    async (tx) => {
      // One batch per device at a time. Writing the device document first claims it for this
      // transaction: a concurrent batch for the same device hits a write conflict and is run again
      // (src/db/write-conflicts.ts) after this one commits, then skips what's applied.
      const row = await tx.device.update({
        where: { id: device.id },
        data: { workflowSyncLock: { increment: 1 } },
        select: { workflowSyncSeq: true },
      });
      const out: SyncOutcome = {
        ackedSeq: row.workflowSyncSeq,
        rejected: [],
        workflowIds: [],
        gap: false,
        draftsChanged: [],
        toReview: [],
      };
      const touched = new Set<string>();
      const items = [...payload.items].sort((a, b) => a.seq - b.seq);
      if (items.length && items[0]!.seq > row.workflowSyncSeq + 1) {
        // Something between what the cloud has and this batch is missing: ask for a full resync.
        out.gap = true;
        return out;
      }
      for (const item of items) {
        if (item.seq <= out.ackedSeq) continue;
        if (item.seq !== out.ackedSeq + 1) {
          out.gap = true;
          break;
        }
        const parsed = parseSyncData(item);
        if (!parsed.ok) out.rejected.push({ seq: item.seq, error: parsed.error.slice(0, 200) });
        else
          try {
            // MongoDB has no savepoints: applyItem refuses an item (Reject) before writing anything
            // for it, so a rejected item leaves nothing behind.
            await applyItem(tx, device, item, parsed.data, out, touched);
          } catch (err) {
            if (!(err instanceof Reject)) throw err;
            out.rejected.push({ seq: item.seq, error: err.message });
          }
        out.ackedSeq = item.seq;
      }
      await tx.device.update({
        where: { id: device.id },
        data: { workflowSyncSeq: out.ackedSeq, workflowsSyncedAt: new Date() },
      });
      out.workflowIds = [...touched];
      return out;
    },
    { timeout: 30_000 },
  );
}

/**
 * A full resync from the PC (plan §5.2): the cloud forgets this device's sync position, so the PC
 * sends everything again from seq 1. Existing rows are upserted; revisions must still match.
 */
export async function resetSync(ctx: Pick<AppContext, 'prisma'>, deviceId: string): Promise<void> {
  await ctx.prisma.device.update({ where: { id: deviceId }, data: { workflowSyncSeq: 0 } });
}
