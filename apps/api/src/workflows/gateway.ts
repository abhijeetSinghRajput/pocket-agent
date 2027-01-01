import {
  BackendToAgent,
  createEvent,
  WORKFLOWS_AGENT_VERSION,
  versionBelow,
  type AgentToBackend,
} from '@pocket-agent/protocol';
import type { AppContext } from '../context.js';
import { dueAt } from '../jobs/due.js';
import { pcAnswered } from '../devices/ask-pc.js';
import { notify, type NotifyServices } from '../notifications/service.js';
import { notifyUser } from '../realtime/bus.js';
import { announceDrafts, claimDraft } from './service.js';
import { applySync, resetSync } from './sync.js';

/**
 * The workflow side of the agent gateway: what the cloud does with each workflow event from a PC.
 * `send` writes to that PC's socket. Returns true when the event was a workflow event.
 */

type Msg = AgentToBackend;
type Services = NotifyServices;
type DeviceRef = { id: string; userId: string; name: string };

/** The relay key of a workflow.request answer (namespaced per PC: no other PC can answer it). */
export const workflowAnswerId = (deviceId: string, requestId: string) => `wf:${deviceId}:${requestId}`;

export async function onConnect(
  ctx: Services,
  device: { id: string; agentVersion: string },
  send: (frame: BackendToAgent) => void,
) {
  if (versionBelow(device.agentVersion, WORKFLOWS_AGENT_VERSION)) return;
  const row = await ctx.prisma.device.findUnique({
    where: { id: device.id },
    select: { workflowSyncSeq: true },
  });
  send(
    BackendToAgent.parse(
      createEvent('workflow.sync.state', { ackedSeq: row?.workflowSyncSeq ?? 0 }, { deviceId: device.id }),
    ),
  );
  await announceDrafts(ctx, device.id);
}

export async function handleWorkflowEvent(
  ctx: Services,
  device: DeviceRef,
  msg: Msg,
  send: (frame: BackendToAgent) => void,
  log: { warn: (o: object, m: string) => void },
): Promise<boolean> {
  switch (msg.eventType) {
    case 'workflow.sync': {
      const out = await applySync(ctx, device, msg.payload);
      if (out.gap) {
        await resetSync(ctx, device.id);
        send(
          BackendToAgent.parse(
            createEvent('workflow.sync.resync', { reason: 'gap', fromSeq: 0 }, { deviceId: device.id }),
          ),
        );
        return true;
      }
      if (out.rejected.length)
        log.warn({ rejected: out.rejected.slice(0, 5), deviceId: device.id }, 'workflow sync items rejected');
      if (out.failed)
        log.warn(
          { failed: out.failed, ackedSeq: out.ackedSeq, deviceId: device.id },
          'workflow sync batch stopped early',
        );
      send(
        BackendToAgent.parse(
          createEvent(
            'workflow.sync.ack',
            { seq: out.ackedSeq, ...(out.rejected.length ? { rejected: out.rejected.slice(0, 500) } : {}) },
            { deviceId: device.id },
          ),
        ),
      );
      await notifyUser(
        ctx.bus,
        device.userId,
        createEvent('workflow.synced', {
          deviceId: device.id,
          workflowIds: out.workflowIds.slice(0, 500),
          lastSyncedAt: new Date().toISOString(),
        }),
      );
      for (const d of out.draftsChanged)
        await notifyUser(
          ctx.bus,
          device.userId,
          createEvent('workflow.draft.changed', {
            deviceId: device.id,
            draftId: d.draftId,
            status: d.status as never,
          }),
        );
      // A draft was resolved: the next one may be waiting.
      if (out.draftsChanged.length) await announceDrafts(ctx, device.id);
      // The PC wrote a new revision itself (an AI created or changed a workflow in a chat): it does nothing until the
      // user approves it, so tell them there is something to review. Drafts from the app are not announced (the
      // user just made them). A resync never repeats this: only revisions new to the cloud are listed.
      for (const r of out.toReview.slice(0, 10))
        await notify(ctx, {
          userId: device.userId,
          category: 'workflow_update',
          title: `Review workflow: ${r.name}`.slice(0, 120),
          body: 'An AI set this up on your PC. Nothing runs until you approve it.',
          link: `/workflows/${r.workflowId}`,
          dedupeKey: `wf-review:${r.workflowId}:${r.rev}`,
          subtitle: device.name,
          group: `workflow:${r.workflowId}`,
        }).catch((err: unknown) => log.warn({ err }, 'workflow review notification failed'));
      return true;
    }
    case 'workflow.response': {
      await pcAnswered(ctx, workflowAnswerId(device.id, msg.payload.requestId), msg.payload);
      return true;
    }
    case 'workflow.run.progress': {
      const wf = await ctx.prisma.workflow.findUnique({
        where: { id: msg.payload.workflowId },
        select: { deviceId: true },
      });
      // Progress of a workflow the cloud doesn't know yet (its sync is on the way) is still relayed;
      // one owned by another PC never is.
      if (wf && wf.deviceId !== device.id) return true;
      await notifyUser(
        ctx.bus,
        device.userId,
        createEvent('workflow.run.progress', { ...msg.payload, deviceId: device.id }),
      );
      return true;
    }
    case 'workflow.draft.claim': {
      const content = await claimDraft(ctx, device.id, msg.payload.draftId, msg.payload.version);
      send(BackendToAgent.parse(createEvent('workflow.draft.content', content, { deviceId: device.id })));
      return true;
    }
    case 'workflow.ask': {
      const p = msg.payload;
      const wf = await ctx.prisma.workflow.findUnique({
        where: { id: p.workflowId },
        select: { deviceId: true },
      });
      if (wf && wf.deviceId !== device.id) return true;
      // Replayed after it already expired (the PC was offline): kept for the record, without its
      // preview and without notifying anyone.
      const late = new Date(p.expiresAt) <= new Date();
      const ask = await ctx.prisma.workflowAsk.upsert({
        where: { deviceId_requestId: { deviceId: device.id, requestId: p.requestId } },
        create: {
          userId: device.userId,
          deviceId: device.id,
          requestId: p.requestId,
          runId: p.runId,
          workflowId: p.workflowId,
          workflowName: p.workflowName,
          stepId: p.stepId ?? null,
          kind: p.kind,
          tool: p.tool ?? null,
          message: p.message,
          // Only while Pending (owner decision 2026-12-17); every way out clears it.
          preview: late ? null : (p.preview ?? null),
          ...(late ? { status: 'Expired' } : {}),
          expiresAt: new Date(p.expiresAt),
        },
        update: {},
      });
      if (late) return true;
      dueAt(ctx, 'workflow-ask', ask.expiresAt);
      await notifyUser(ctx.bus, device.userId, createEvent('workflow.ask.changed', { askId: ask.id }));
      await notify(ctx, {
        userId: device.userId,
        category: 'permission_required',
        title: `${p.workflowName} needs your approval`,
        body: p.kind === 'tool' && p.tool ? `Allow ${p.tool}?` : p.message,
        link: `/workflows/asks/${ask.id}`,
        dedupeKey: `wf-ask:${ask.id}`,
        subtitle: device.name,
      }).catch((err: unknown) => log.warn({ err }, 'workflow ask notification failed'));
      return true;
    }
    case 'workflow.ask.ack': {
      const ask = await ctx.prisma.workflowAsk.findUnique({
        where: { deviceId_requestId: { deviceId: device.id, requestId: msg.payload.requestId } },
      });
      if (!ask) return true;
      const status =
        msg.payload.result === 'applied' ? (ask.decision === 'allow' ? 'Approved' : 'Denied') : 'Cancelled';
      await ctx.prisma.workflowAsk.updateMany({
        where: { id: ask.id, status: 'Pending' },
        data: { status, preview: null },
      });
      await notifyUser(ctx.bus, device.userId, createEvent('workflow.ask.changed', { askId: ask.id }));
      return true;
    }
    case 'workflow.asks.live': {
      const stale = await ctx.prisma.workflowAsk.findMany({
        where: { deviceId: device.id, status: 'Pending', requestId: { notIn: msg.payload.requestIds } },
        select: { id: true },
      });
      if (!stale.length) return true;
      await ctx.prisma.workflowAsk.updateMany({
        where: { id: { in: stale.map((a) => a.id) }, status: 'Pending' },
        data: { status: 'Cancelled', preview: null },
      });
      for (const a of stale)
        await notifyUser(ctx.bus, device.userId, createEvent('workflow.ask.changed', { askId: a.id }));
      return true;
    }
    case 'workflow.ask.closed': {
      const ask = await ctx.prisma.workflowAsk.findUnique({
        where: { deviceId_requestId: { deviceId: device.id, requestId: msg.payload.requestId } },
      });
      if (!ask) return true;
      await ctx.prisma.workflowAsk.updateMany({
        where: { id: ask.id, status: 'Pending' },
        data: { status: msg.payload.reason === 'timeout' ? 'Expired' : 'Cancelled', preview: null },
      });
      await notifyUser(ctx.bus, device.userId, createEvent('workflow.ask.changed', { askId: ask.id }));
      return true;
    }
    case 'workflow.notify': {
      const p = msg.payload;
      const wf = await ctx.prisma.workflow.findUnique({
        where: { id: p.workflowId },
        select: { deviceId: true },
      });
      if (wf && wf.deviceId !== device.id) return true;
      await notify(ctx, {
        userId: device.userId,
        category: p.kind === 'failed' ? 'workflow_failed' : 'workflow_update',
        title: p.title,
        body: p.body,
        link: `/workflows/${p.workflowId}/runs/${p.runId}`,
        dedupeKey: `wf-notify:${p.runId}:${p.kind}:${p.title}`.slice(0, 190),
        subtitle: device.name,
        group: `workflow:${p.workflowId}`,
      }).catch((err: unknown) => log.warn({ err }, 'workflow notification failed'));
      return true;
    }
    default:
      return false;
  }
}

export type { AppContext };
