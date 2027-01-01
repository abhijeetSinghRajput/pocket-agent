import {
  APPROVAL_WAIT_MS,
  createEvent,
  SESSION_SCOPED_EVENTS,
  type AgentStatus,
  type AgentToBackend,
  type BackendToWeb,
} from '@pocket-agent/protocol';
import {
  approvalForEvent,
  closeApprovalFromPc,
  closeApprovalsOfEndedSession,
  markApprovalNotificationsRead,
  openApproval,
} from '../approvals/service.js';
import type { AppContext } from '../context.js';
import type { AgentSession, Prisma } from '../generated/prisma/client.js';
import { enqueueChatProjection } from '../jobs/chat-projection.js';

export class InvalidAgentEvent extends Error {}

type SessionEvent = Exclude<
  AgentToBackend,
  {
    eventType:
      | 'device.connected'
      | 'device.heartbeat'
      | 'device.settings'
      | 'command.ack'
      | 'approval.decision.ack'
      | 'folder.listed'
      | 'folder.created'
      | 'agents.read.result'
      | 'command.withdrawn'
      | 'integrations.snapshot'
      | 'integration.result'
      | 'integration.icon'
      | 'shell.updated'
      | 'shell.output'
      | 'shell.read.result'
      | 'shell.stopped'
      | 'agent.output.draft';
  }
>;

export function isSessionEvent(msg: AgentToBackend): msg is SessionEvent {
  return SESSION_SCOPED_EVENTS.has(msg.eventType) || msg.eventType === 'agent.sessions.snapshot';
}

/** A re-announce saying "waiting" within this long of a tool event is stale (the session works on). */
export const STALE_ANNOUNCE_MS = 20_000;

/** Status implied by an event, or null if it doesn't change status. */
function impliedStatus(msg: SessionEvent, current: AgentStatus): AgentStatus | null {
  switch (msg.eventType) {
    case 'agent.session.started':
    case 'agent.session.updated':
      return msg.payload.status;
    case 'agent.tool.started':
    case 'agent.tool.completed':
    case 'agent.tool.failed':
    case 'agent.permission.resolved':
      return 'Running';
    // The agent waits for a permission, or for the user to connect something (a card in the chat).
    case 'agent.permission.requested':
    case 'agent.connector.requested':
      return 'WaitingForPermission';
    // Back to work only if the chat was waiting on the card: agents not kept waiting (Codex, Cursor, Copilot) may have
    // ended their turn by then, and a late answer must not show an idle chat as working.
    case 'agent.connector.resolved':
      return current === 'WaitingForPermission' ? 'Running' : null;
    case 'agent.session.ended':
      return 'Stopped';
    default:
      return null;
  }
}

const statusChanged = (
  session: AgentSession,
  status: AgentStatus,
  previous: AgentStatus | null,
): BackendToWeb =>
  createEvent(
    'agent.status.changed',
    { status, previous },
    { sessionId: session.id, deviceId: session.deviceId },
  );

/** A shared Atlas cluster slows down under load (a backlog after an outage): wait, don't give up at 5 s. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

/**
 * Applies one session event from a device. Idempotent: an eventId seen before is a no-op, so the
 * agent can safely replay unacknowledged events after a reconnect. Returns browser notifications.
 */
export async function ingestSessionEvent(
  ctx: AppContext,
  device: { id: string; userId: string },
  msg: SessionEvent,
): Promise<BackendToWeb[]> {
  const out =
    msg.eventType === 'agent.sessions.snapshot' ? await applySnapshot(ctx, device, msg) : await applyEvent(ctx, device, msg);
  // Approvals this event closed: their notifications are done with. After the commit, never inside it (see
  // markApprovalNotificationsRead).
  const closed = out.flatMap((e) =>
    e.eventType === 'approval.updated' && e.payload.status !== 'Pending' ? [e.payload.approvalId] : [],
  );
  await markApprovalNotificationsRead(ctx.prisma, device.userId, closed, ctx.now());
  return out;
}

async function applyEvent(
  ctx: AppContext,
  device: { id: string; userId: string },
  msg: Exclude<SessionEvent, { eventType: 'agent.sessions.snapshot' }>,
): Promise<BackendToWeb[]> {

  const externalSessionId = msg.sessionId;
  if (!externalSessionId) throw new InvalidAgentEvent(`${msg.eventType} requires sessionId`);
  if ('externalSessionId' in msg.payload && msg.payload.externalSessionId !== externalSessionId) {
    throw new InvalidAgentEvent('payload.externalSessionId does not match envelope sessionId');
  }

  return ctx.prisma.$transaction(async (tx) => {
    if (await tx.agentEvent.findUnique({ where: { eventId: msg.eventId }, select: { id: true } })) {
      return []; // replay of an event we already stored
    }
    const now = ctx.now();
    const key = { deviceId_externalSessionId: { deviceId: device.id, externalSessionId } };

    let session: AgentSession | null;
    let before: AgentStatus | null;
    if (msg.eventType === 'agent.session.started') {
      const p = msg.payload;
      const existing = await tx.agentSession.findUnique({ where: key });
      before = existing?.status ?? null;
      // A re-announce (the PC's process scan) says "waiting" while this session's tools are still
      // reporting: the PC's coarse status is behind. It keeps working until a real turn end.
      let status = p.status;
      if (existing && !existing.endedAt && existing.status === 'Running' && p.status === 'WaitingForInput') {
        const busy = await tx.agentEvent.findFirst({
          where: {
            sessionId: existing.id,
            eventType: { in: ['agent.tool.started', 'agent.tool.completed', 'agent.tool.failed'] },
            createdAt: { gt: new Date(now.getTime() - STALE_ANNOUNCE_MS) },
          },
          select: { id: true },
        });
        if (busy) status = 'Running';
      }
      const fields = {
        provider: p.provider,
        mode: p.mode,
        projectName: p.projectName,
        projectPath: p.projectPath,
        status,
        capabilities: p.capabilities,
        metadata: p.metadata ?? undefined,
        lastActivityAt: now,
      };
      session = await tx.agentSession.upsert({
        where: key,
        create: { deviceId: device.id, externalSessionId, ...fields },
        // A resumed session (same id) is live again.
        update: { ...fields, endedAt: null },
      });
    } else {
      session = await tx.agentSession.findUnique({ where: key });
      if (!session) return []; // unknown session: the agent always announces sessions first; drop
      before = session.status;
      const next = impliedStatus(msg, session.status);
      // An ended session stays ended until it is announced again (resume).
      const status = session.status === 'Stopped' ? session.status : (next ?? session.status);
      const data: Prisma.AgentSessionUpdateInput = { lastActivityAt: now, status };
      if (msg.eventType === 'agent.session.updated' && msg.payload.currentTask !== undefined) {
        data.currentTask = msg.payload.currentTask;
      }
      if (msg.eventType === 'agent.session.ended') data.endedAt = now;
      // The chat's running total of tokens (the turn's own count stays in its event).
      if (msg.eventType === 'agent.turn.usage') {
        data.inputTokens = { increment: msg.payload.inputTokens };
        data.outputTokens = { increment: msg.payload.outputTokens };
      }
      session = await tx.agentSession.update({ where: { id: session.id }, data });
    }

    // A message from the PC may only reference files this user uploaded and that are fully stored.
    if (msg.eventType === 'agent.output' && msg.payload.attachments?.length) {
      const owned = await tx.attachment.findMany({
        where: {
          id: { in: msg.payload.attachments.map((x) => x.id) },
          userId: device.userId,
          readyAt: { not: null },
        },
        select: { id: true, name: true, mime: true, size: true },
      });
      msg.payload.attachments = owned as typeof msg.payload.attachments;
      await tx.attachment.updateMany({
        where: { id: { in: owned.map((o) => o.id) }, usedAt: null },
        data: { usedAt: now },
      });
    }

    const chatSequence = ctx.env.CHAT_PROJECTION_SHADOW_ENABLED
      ? await enqueueChatProjection(tx, session.id, false)
      : undefined;
    const row = await tx.agentEvent.create({
      data: {
        eventId: msg.eventId,
        deviceId: device.id,
        sessionId: session.id,
        eventType: msg.eventType,
        // An integration's preview (email To / Subject / body start) is never kept in the event
        // log: it goes on the approval only, and is cleared there when the approval closes.
        payload: withoutPreview(msg) as Prisma.InputJsonValue,
        createdAt: new Date(msg.timestamp),
        ...(chatSequence !== undefined ? { chatSequence, chatQueuedAt: now } : {}),
      },
    });

    const out: BackendToWeb[] = [
      createEvent(
        'agent.event.created',
        { agentEventId: row.id, eventType: msg.eventType },
        { sessionId: session.id, deviceId: device.id },
      ),
    ];
    if (before !== session.status) out.push(statusChanged(session, session.status, before));

    // Remote approval: the PC is holding this request for a decision from Pocket Agent.
    if (msg.eventType === 'agent.permission.requested' && msg.payload.awaitingRemote) {
      const opened = await openApproval(tx, {
        userId: device.userId,
        deviceId: device.id,
        sessionId: session.id,
        requestId: msg.payload.requestId,
        toolName: msg.payload.toolName,
        inputSummary: msg.payload.input,
        ...(msg.payload.remember ? { remember: msg.payload.remember } : {}),
        ...(msg.payload.preview ? { preview: msg.payload.preview } : {}),
        expiresAt: msg.payload.expiresAt
          ? new Date(msg.payload.expiresAt)
          : new Date(now.getTime() + APPROVAL_WAIT_MS.observed),
      });
      if (opened) {
        // The PC's name for the request card (rare: only when a request opens).
        const named = await tx.device.findUnique({ where: { id: device.id }, select: { name: true } });
        out.push(
          createEvent(
            'approval.created',
            {
              approvalId: opened.id,
              // The whole request, so apps show it without fetching (left out when it is large).
              ...approvalForEvent({
                ...opened,
                session: { projectName: session.projectName, mode: session.mode, provider: session.provider },
                device: { name: named?.name ?? '' },
              }),
            },
            { deviceId: device.id, sessionId: session.id },
          ),
        );
      }
    }
    if (msg.eventType === 'agent.session.ended') {
      for (const closed of await closeApprovalsOfEndedSession(tx, session.id)) {
        out.push(
          createEvent(
            'approval.updated',
            { approvalId: closed.id, status: closed.status },
            { deviceId: device.id, sessionId: session.id },
          ),
        );
      }
    }
    if (msg.eventType === 'agent.permission.resolved') {
      const closed = await closeApprovalFromPc(tx, session.id, msg.payload.requestId, msg.payload.outcome);
      if (closed) {
        out.push(
          createEvent(
            'approval.updated',
            { approvalId: closed.id, status: closed.status },
            { deviceId: device.id, sessionId: session.id },
          ),
        );
      }
    }
    return out;
  }, TX_OPTIONS);
}

async function applySnapshot(
  ctx: AppContext,
  device: { id: string },
  msg: Extract<SessionEvent, { eventType: 'agent.sessions.snapshot' }>,
): Promise<BackendToWeb[]> {
  const live = new Map(msg.payload.sessions.map((s) => [s.externalSessionId, s.status]));
  return ctx.prisma.$transaction(async (tx) => {
    const open = await tx.agentSession.findMany({ where: { deviceId: device.id, endedAt: null } });
    const now = ctx.now();
    const out: BackendToWeb[] = [];
    for (const s of open) {
      const status = live.get(s.externalSessionId);
      if (status === undefined) {
        // The PC no longer knows this session: it ended while we weren't connected.
        const ended = await tx.agentSession.update({
          where: { id: s.id },
          data: { status: 'Stopped', endedAt: now },
        });
        out.push(statusChanged(ended, 'Stopped', s.status));
        for (const closed of await closeApprovalsOfEndedSession(tx, s.id)) {
          out.push(
            createEvent(
              'approval.updated',
              { approvalId: closed.id, status: closed.status },
              { deviceId: device.id, sessionId: s.id },
            ),
          );
        }
      } else if (status !== s.status) {
        const updated = await tx.agentSession.update({ where: { id: s.id }, data: { status } });
        out.push(statusChanged(updated, status, s.status));
      }
    }
    return out;
  }, TX_OPTIONS);
}

/** Device link lost: its live sessions can't be observed any more. */
export async function markDeviceSessionsDisconnected(ctx: AppContext, deviceId: string): Promise<number> {
  const r = await ctx.prisma.agentSession.updateMany({
    where: { deviceId, endedAt: null, status: { not: 'Stopped' } },
    data: { status: 'Disconnected' },
  });
  return r.count;
}

/** The event as stored: a permission request's integration preview removed. */
function withoutPreview(msg: { eventType: string; payload: unknown }): unknown {
  if (msg.eventType !== 'agent.permission.requested') return msg.payload;
  const { preview: _preview, ...rest } = msg.payload as Record<string, unknown>;
  return rest;
}
