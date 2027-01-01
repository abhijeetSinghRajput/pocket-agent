import {
  BackendToAgent,
  createEvent,
  WORKFLOWS_AGENT_VERSION,
  WorkflowRequestOp,
  versionBelow,
  type DraftStatus,
} from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit } from '../context.js';
import { NO_MIRROR } from '../db/device-fields.js';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import { audit } from '../lib/audit.js';
import type { NotifyServices } from '../notifications/service.js';
import { notifyUser } from '../realtime/bus.js';
import { PC_NO_ANSWER } from '../routes/devices.js';
import { workflowAnswerId } from './gateway.js';
import {
  createDraft,
  discardDraft,
  draftView,
  DraftError,
  rebaseDraft,
  sendToPc,
  updateDraft,
} from './service.js';

/**
 * Workflow routes (docs/workflow-scheduler-plan.md §5). Reads come from the cloud copy and work with
 * the PC offline; every response says whether the PC is online and when it last synced. Clients
 * write only drafts and decisions on run approvals. Approve/reject/discard/restore, enable, delete,
 * Run now and Cancel are relayed live to the PC (never stored or re-sent) and need it online.
 */

const Uuid = z.uuid();
const sha = z.string().regex(/^[a-f0-9]{64}$/);

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function workflowRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  async function devicesOf(userId: string) {
    const devices = await ctx.prisma.device.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        status: true,
        lastHeartbeatAt: true,
        revokedAt: true,
        workflowsSyncedAt: true,
        agentVersion: true,
      },
    });
    return Promise.all(
      devices.map(async (d) => ({
        deviceId: d.id,
        name: d.name,
        online: !d.revokedAt && (await pcOnline(ctx, d)),
        removed: !!d.revokedAt,
        lastSeenAt: iso(d.lastHeartbeatAt),
        lastSyncedAt: iso(d.workflowsSyncedAt),
        supportsWorkflows: !versionBelow(d.agentVersion, WORKFLOWS_AGENT_VERSION),
      })),
    );
  }

  const sendError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof DraftError)
      return reply
        .code(err.status)
        .send({ error: err.code, message: err.message, ...(err.current ? { current: err.current } : {}) });
    throw err;
  };

  // ───────────── Reads (cloud copy) ─────────────

  /**
   * What went wrong in a run that still finished (the PC sends it as a succeeded run with a failure
   * code: some actions were refused), per workflow, from each one's newest run. Absent when clean.
   */
  const lastRunIssues = async (ids: string[]): Promise<Map<string, string>> => {
    if (!ids.length) return new Map();
    const runs = await ctx.prisma.workflowRun.findMany({
      where: { workflowId: { in: ids } },
      orderBy: { startedAt: 'desc' },
      distinct: ['workflowId'],
      select: { workflowId: true, status: true, failureCode: true, failureDetail: true },
    });
    return new Map(
      runs
        .filter((r) => r.status === 'succeeded' && r.failureCode)
        .map((r) => [r.workflowId, r.failureDetail ?? 'Some actions were not allowed.']),
    );
  };

  app.get('/workflows', { preHandler: user, config: limit(ctx, 120) }, async (req) => {
    const userId = req.user!.id;
    const [devices, workflows, drafts, asks] = await Promise.all([
      devicesOf(userId),
      ctx.prisma.workflow.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
      ctx.prisma.workflowDraft.count({
        where: { userId, status: { in: ['pending', 'claimed', 'rejected', 'conflict', 'orphaned'] } },
      }),
      ctx.prisma.workflowAsk.count({ where: { userId, status: 'Pending' } }),
    ]);
    const issues = await lastRunIssues(workflows.map((w) => w.id));
    return {
      devices,
      workflows: workflows.map((w) => ({
        workflowId: w.id,
        deviceId: w.deviceId,
        name: w.name,
        enabled: w.enabled,
        activeRev: w.activeRev,
        eligibleRev: w.eligibleRev,
        headRev: w.headRev,
        agentId: w.agentId,
        nextRunAt: iso(w.nextRunAt),
        lastRunAt: iso(w.lastRunAt),
        lastRunStatus: w.lastRunStatus,
        lastRunIssue: issues.get(w.id) ?? null,
        updatedAt: iso(w.pcUpdatedAt),
        syncedAt: iso(w.syncedAt),
      })),
      openDrafts: drafts,
      pendingAsks: asks,
    };
  });

  app.get('/workflows/:id', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const id = Uuid.safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const userId = req.user!.id;
    const w = await ctx.prisma.workflow.findFirst({
      where: { id: id.data, userId },
      include: { revisions: { orderBy: { rev: 'desc' } }, states: true },
    });
    if (!w) return reply.code(404).send({ error: 'not_found' });
    const device = (await devicesOf(userId)).find((d) => d.deviceId === w.deviceId);
    const issues = await lastRunIssues([w.id]);
    const drafts = await ctx.prisma.workflowDraft.findMany({
      where: { userId, workflowId: w.id },
      orderBy: { submittedAt: 'desc' },
      take: 50,
    });
    return {
      device,
      workflow: {
        workflowId: w.id,
        deviceId: w.deviceId,
        name: w.name,
        enabled: w.enabled,
        activeRev: w.activeRev,
        eligibleRev: w.eligibleRev,
        headRev: w.headRev,
        agentId: w.agentId,
        nextRunAt: iso(w.nextRunAt),
        lastRunAt: iso(w.lastRunAt),
        lastRunStatus: w.lastRunStatus,
        lastRunIssue: issues.get(w.id) ?? null,
        updatedAt: iso(w.pcUpdatedAt),
        syncedAt: iso(w.syncedAt),
      },
      revisions: w.revisions.map((r) => {
        const state = w.states.find((s) => s.rev === r.rev);
        return {
          rev: r.rev,
          hash: r.hash,
          policyHash: r.policyHash,
          origin: r.origin,
          createdAt: iso(r.createdAt),
          definition: r.definition,
          state: state
            ? {
                status: state.status,
                changedAt: iso(state.changedAt),
                changedBy: state.changedBy,
                reason: state.reason,
                supersededByRev: state.supersededByRev,
                approval: state.approval,
              }
            : null,
        };
      }),
      drafts: drafts.map(draftView),
    };
  });

  app.get('/workflows/:id/runs', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const id = Uuid.safeParse((req.params as { id: string }).id);
    const q = z
      .object({
        before: z.iso.datetime({ offset: true }).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      })
      .safeParse(req.query);
    if (!id.success || !q.success) return reply.code(400).send({ error: 'invalid_request' });
    const w = await ctx.prisma.workflow.findFirst({
      where: { id: id.data, userId: req.user!.id },
      select: { id: true },
    });
    if (!w) return reply.code(404).send({ error: 'not_found' });
    const runs = await ctx.prisma.workflowRun.findMany({
      where: { workflowId: w.id, ...(q.data.before ? { startedAt: { lt: new Date(q.data.before) } } : {}) },
      orderBy: { startedAt: 'desc' },
      take: q.data.limit,
    });
    return {
      runs: runs.map((r) => ({
        runId: r.id,
        rev: r.rev,
        revHash: r.revHash,
        trigger: r.trigger,
        status: r.status,
        failureCode: r.failureCode,
        failureDetail: r.failureDetail,
        startedAt: iso(r.startedAt),
        endedAt: iso(r.endedAt),
        agent: r.agent,
        usage: r.usage,
        truncated: r.truncated,
        syncedAt: iso(r.syncedAt),
      })),
    };
  });

  app.get('/workflows/runs/:runId', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const id = Uuid.safeParse((req.params as { runId: string }).runId);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const run = await ctx.prisma.workflowRun.findUnique({
      where: { id: id.data },
      include: {
        steps: { orderBy: { startedAt: 'asc' } },
        logs: { orderBy: { seq: 'asc' }, take: 2000 },
        workflow: { select: { userId: true, deviceId: true, name: true } },
      },
    });
    if (run?.workflow.userId !== req.user!.id) return reply.code(404).send({ error: 'not_found' });
    const device = (await devicesOf(req.user!.id)).find((d) => d.deviceId === run.workflow.deviceId);
    return {
      device,
      run: {
        runId: run.id,
        workflowId: run.workflowId,
        workflowName: run.workflow.name,
        rev: run.rev,
        revHash: run.revHash,
        trigger: run.trigger,
        status: run.status,
        failureCode: run.failureCode,
        failureDetail: run.failureDetail,
        startedAt: iso(run.startedAt),
        endedAt: iso(run.endedAt),
        agent: run.agent,
        usage: run.usage,
        truncated: run.truncated,
        syncedAt: iso(run.syncedAt),
      },
      steps: run.steps.map((s) => ({
        stepId: s.stepId,
        attempt: s.attempt,
        kind: s.kind,
        status: s.status,
        startedAt: iso(s.startedAt),
        endedAt: iso(s.endedAt),
        output: s.output,
        finalText: s.finalText,
        failureCode: s.failureCode,
        failureDetail: s.failureDetail,
        usage: s.usage,
      })),
      logs: run.logs.map((l) => ({ seq: l.seq, at: iso(l.at), kind: l.kind, data: l.data })),
    };
  });

  app.get('/workflows/skills/:sha', { preHandler: user, config: limit(ctx, 60) }, async (req, reply) => {
    const s = sha.safeParse((req.params as { sha: string }).sha);
    if (!s.success) return reply.code(404).send({ error: 'not_found' });
    const blob = await ctx.prisma.skillBlob.findUnique({
      where: { userId_sha256: { userId: req.user!.id, sha256: s.data } },
    });
    if (!blob) return reply.code(404).send({ error: 'not_found' });
    return { name: blob.name, sha256: blob.sha256, files: blob.files };
  });

  // ───────────── Drafts (the only workflow content clients write) ─────────────

  app.get('/workflows/drafts', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const q = z
      .object({ deviceId: Uuid.optional(), workflowId: Uuid.optional(), open: z.enum(['1', '0']).optional() })
      .safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'invalid_request' });
    const drafts = await ctx.prisma.workflowDraft.findMany({
      where: {
        userId: req.user!.id,
        ...(q.data.deviceId ? { deviceId: q.data.deviceId } : {}),
        ...(q.data.workflowId ? { workflowId: q.data.workflowId } : {}),
        ...(q.data.open === '1'
          ? { status: { in: ['pending', 'claimed', 'rejected', 'conflict', 'orphaned'] } }
          : {}),
      },
      orderBy: { submittedAt: 'desc' },
      take: 200,
    });
    return { drafts: drafts.map(draftView) };
  });

  const CreateBody = z.object({
    draftId: Uuid,
    deviceId: Uuid,
    workflowId: Uuid.nullable().default(null),
    baseRev: z.number().int().min(1).nullable().default(null),
    baseRevHash: sha.nullable().default(null),
    body: z.unknown(),
  });
  app.post(
    '/workflows/drafts',
    { preHandler: [trusted, user], config: limit(ctx, 60), bodyLimit: 1_200_000 },
    async (req, reply) => {
      const b = CreateBody.safeParse(req.body);
      if (!b.success)
        return reply.code(400).send({ error: 'invalid_request', message: b.error.issues[0]?.message });
      try {
        const r = await createDraft(ctx, req.user!.id, { id: b.data.draftId, ...b.data });
        return reply.code(r.created ? 201 : 200).send({ draft: r.draft });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.put(
    '/workflows/drafts/:id',
    { preHandler: [trusted, user], config: limit(ctx, 60), bodyLimit: 1_200_000 },
    async (req, reply) => {
      const id = Uuid.safeParse((req.params as { id: string }).id);
      const header = req.headers['if-match'];
      const version = z.coerce
        .number()
        .int()
        .min(1)
        .safeParse(Array.isArray(header) ? header[0] : header);
      const b = z.object({ body: z.unknown() }).safeParse(req.body);
      if (!id.success) return reply.code(404).send({ error: 'not_found' });
      if (!version.success)
        return reply
          .code(428)
          .send({ error: 'if_match_required', message: 'Send If-Match: <draft version>.' });
      if (!b.success) return reply.code(400).send({ error: 'invalid_request' });
      try {
        return { draft: await updateDraft(ctx, req.user!.id, id.data, version.data, b.data.body) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/workflows/drafts/:id/discard',
    { preHandler: [trusted, user], config: limit(ctx, 60) },
    async (req, reply) => {
      const id = Uuid.safeParse((req.params as { id: string }).id);
      if (!id.success) return reply.code(404).send({ error: 'not_found' });
      try {
        return { draft: await discardDraft(ctx, req.user!.id, id.data) };
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/workflows/drafts/:id/rebase',
    { preHandler: [trusted, user], config: limit(ctx, 60) },
    async (req, reply) => {
      const id = Uuid.safeParse((req.params as { id: string }).id);
      const b = z
        .object({ newDraftId: Uuid, onRev: z.number().int().min(1), onRevHash: sha })
        .safeParse(req.body);
      if (!id.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return reply.code(400).send({ error: 'invalid_request' });
      try {
        return reply.code(201).send({
          draft: await rebaseDraft(ctx, req.user!.id, id.data, {
            newId: b.data.newDraftId,
            onRev: b.data.onRev,
            onRevHash: b.data.onRevHash,
          }),
        });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // ───────────── Requests relayed to the PC (PC online only) ─────────────

  app.post(
    '/workflows/:id/request',
    { preHandler: [trusted, user], config: limit(ctx, 30) },
    async (req, reply) => {
      const id = Uuid.safeParse((req.params as { id: string }).id);
      const op = WorkflowRequestOp.safeParse({
        ...(req.body as object),
        workflowId: (req.params as { id: string }).id,
      });
      if (!id.success) return reply.code(404).send({ error: 'not_found' });
      if (!op.success)
        return reply.code(400).send({ error: 'invalid_request', message: op.error.issues[0]?.message });
      const userId = req.user!.id;
      const w = await ctx.prisma.workflow.findFirst({
        where: { id: id.data, userId },
        include: { device: { omit: NO_MIRROR } },
      });
      if (!w) return reply.code(404).send({ error: 'not_found' });
      if (w.device.revokedAt)
        return reply.code(409).send({ error: 'device_revoked', message: 'This PC was removed.' });
      if (!(await pcOnline(ctx, w.device)))
        return reply
          .code(409)
          .send({ error: 'device_offline', message: 'Your PC is offline. This needs your PC online.' });
      const requestId = crypto.randomUUID();
      const frame = BackendToAgent.parse(
        createEvent(
          'workflow.request',
          { requestId, by: { userId }, request: op.data },
          { deviceId: w.deviceId },
        ),
      );
      await audit(ctx.prisma, {
        userId,
        actorType: 'user',
        actorId: userId,
        action: 'workflow.request',
        targetType: 'workflow',
        targetId: w.id,
        metadata: {
          op: op.data.op,
          ...('rev' in op.data ? { rev: op.data.rev, revHash: op.data.revHash } : {}),
        },
      });
      // Sent once, live; a lost answer is not retried by the cloud (it never runs later as a surprise).
      const answer = await askPc<{
        ok: boolean;
        error?: string;
        message?: string;
        eligibleRev?: number | null;
      }>(ctx, w.deviceId, workflowAnswerId(w.deviceId, requestId), frame);
      if (!answer) return reply.code(504).send({ error: 'pc_no_answer', message: PC_NO_ANSWER });
      if (!answer.ok)
        return reply.code(409).send({
          error: answer.error ?? 'refused',
          message: answer.message,
          eligibleRev: answer.eligibleRev ?? null,
        });
      return { ok: true, ...(answer.eligibleRev !== undefined ? { eligibleRev: answer.eligibleRev } : {}) };
    },
  );

  // ───────────── Run approvals ─────────────

  app.get('/workflows/asks', { preHandler: user, config: limit(ctx, 120) }, async (req) => {
    const status = z
      .enum(['Pending', 'all'])
      .catch('Pending')
      .parse((req.query as { status?: string }).status);
    const asks = await ctx.prisma.workflowAsk.findMany({
      where: {
        userId: req.user!.id,
        ...(status === 'Pending' ? { status: 'Pending', expiresAt: { gt: new Date() } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const now = new Date();
    return {
      asks: asks.map((a) => ({
        askId: a.id,
        deviceId: a.deviceId,
        runId: a.runId,
        workflowId: a.workflowId,
        workflowName: a.workflowName,
        stepId: a.stepId,
        kind: a.kind,
        tool: a.tool,
        message: a.message,
        // A sensitive tool's preview: only while the approval is still waiting for the user.
        preview: a.status === 'Pending' && !a.decision && a.expiresAt > now && a.preview ? a.preview : null,
        status: a.status,
        decision: a.decision,
        createdAt: iso(a.createdAt),
        expiresAt: iso(a.expiresAt),
      })),
    };
  });

  app.post(
    '/workflows/asks/:id/decide',
    { preHandler: [trusted, user], config: limit(ctx, 60) },
    async (req, reply) => {
      const id = Uuid.safeParse((req.params as { id: string }).id);
      const b = z.object({ decision: z.enum(['allow', 'deny']) }).safeParse(req.body);
      if (!id.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return reply.code(400).send({ error: 'invalid_request' });
      const userId = req.user!.id;
      const ask = await ctx.prisma.workflowAsk.findFirst({
        where: { id: id.data, userId },
        include: { device: { omit: NO_MIRROR } },
      });
      if (!ask) return reply.code(404).send({ error: 'not_found' });
      if (ask.status !== 'Pending' || ask.decision) return reply.code(409).send({ error: 'already_decided' });
      if (ask.expiresAt <= new Date()) return reply.code(409).send({ error: 'expired' });
      // Like session approvals: an offline PC can't consume the decision, so nothing is recorded.
      if (!(await pcOnline(ctx, ask.device)))
        return reply.code(409).send({ error: 'device_offline', message: 'Your PC is offline.' });
      const r = await ctx.prisma.workflowAsk.updateMany({
        where: { id: ask.id, status: 'Pending', decision: null, expiresAt: { gt: new Date() } },
        // The preview goes with the decision (it's only for deciding).
        data: { decision: b.data.decision, decidedBy: userId, decidedAt: new Date(), preview: null },
      });
      if (!r.count) return reply.code(409).send({ error: 'already_decided' });
      await audit(ctx.prisma, {
        userId,
        actorType: 'user',
        actorId: userId,
        action: 'workflow.ask_decided',
        targetType: 'workflow',
        targetId: ask.workflowId,
        metadata: { askId: ask.id, runId: ask.runId, decision: b.data.decision },
      });
      await sendToPc(
        ctx,
        ask.deviceId,
        BackendToAgent.parse(
          createEvent(
            'workflow.ask.decision',
            { requestId: ask.requestId, decision: b.data.decision, decidedBy: userId },
            { deviceId: ask.deviceId },
          ),
        ),
      );
      await notifyUser(ctx.bus, userId, createEvent('workflow.ask.changed', { askId: ask.id }));
      return { ok: true };
    },
  );

  // ───────────── Settings ─────────────

  app.get('/workflows/settings', { preHandler: user }, async (req) => {
    const u = await ctx.prisma.user.findUniqueOrThrow({
      where: { id: req.user!.id },
      select: { workflowHistoryRetentionDays: true },
    });
    return { historyRetentionDays: u.workflowHistoryRetentionDays };
  });
  app.put(
    '/workflows/settings',
    { preHandler: [trusted, user], config: limit(ctx, 20) },
    async (req, reply) => {
      const b = z.object({ historyRetentionDays: z.number().int().min(1).max(3650) }).safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'invalid_request' });
      await ctx.prisma.user.update({
        where: { id: req.user!.id },
        data: { workflowHistoryRetentionDays: b.data.historyRetentionDays },
      });
      return { historyRetentionDays: b.data.historyRetentionDays };
    },
  );
}

export type { DraftStatus };
