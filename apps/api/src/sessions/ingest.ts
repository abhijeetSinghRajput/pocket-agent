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
import { rawDate } from '../db/raw.js';
import { uuid7 } from '../db/uuid7.js';
import { isUniqueViolation } from '../db/errors.js';
import type { AgentSession, Prisma } from '../generated/prisma/client.js';
import { dueAt } from '../jobs/due.js';
import { enqueueChatProjection, wakeChatProjection } from '../jobs/chat-projection.js';
import { isRepeat, rememberLabels } from './announcements.js';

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
  session: Pick<AgentSession, 'id' | 'deviceId'>,
  status: AgentStatus,
  previous: AgentStatus | null,
): BackendToWeb =>
  createEvent(
    'agent.status.changed',
    { status, previous },
    { sessionId: session.id, deviceId: session.deviceId },
  );

/** What saving an event needs of its chat. */
const INGEST_SESSION = {
  id: true,
  deviceId: true,
  status: true,
  projectName: true,
  mode: true,
  provider: true,
} as const satisfies Prisma.AgentSessionSelect;
type IngestSession = Pick<AgentSession, keyof typeof INGEST_SESSION>;

/** A shared Atlas cluster slows down under load (a backlog after an outage): wait, don't give up at 5 s. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

/** These do more than add to the chat (open an approval, end the chat...): each is saved on its own. */
const SAVED_ALONE = new Set([
  'agent.sessions.snapshot',
  'agent.session.started',
  'agent.session.ended',
  'agent.permission.requested',
  'agent.permission.resolved',
]);

/** True when `msg` can be saved together with other such events of the same chat. */
export function savesTogether(msg: SessionEvent): boolean {
  return (
    !SAVED_ALONE.has(msg.eventType) &&
    !!msg.sessionId &&
    !(msg.eventType === 'agent.output' && msg.payload.attachments?.length)
  );
}

/**
 * Applies one session event from a device. Idempotent: an eventId seen before is a no-op, so the
 * agent can safely replay unacknowledged events after a reconnect. Returns browser notifications.
 */
export async function ingestSessionEvent(
  ctx: AppContext,
  device: { id: string; userId: string },
  msg: SessionEvent,
): Promise<BackendToWeb[]> {
  return ingestSessionEvents(ctx, device, [msg]);
}

/**
 * Applies events of one chat in order, all or none of them. Several only when each `savesTogether`:
 * the chat's row, its queue and the commit are then written once for all of them.
 */
export async function ingestSessionEvents(
  ctx: AppContext,
  device: { id: string; userId: string },
  msgs: readonly SessionEvent[],
): Promise<BackendToWeb[]> {
  const out = await applyEvents(ctx, device, msgs);
  // Approvals these events closed (the PC answered, cancelled or timed out a request; a chat ended):
  // their notifications are done with. Only after the commit and never inside it: a write conflict
  // with the notification (written outside any transaction right when the approval opened) would abort
  // the save, and the event would never be acknowledged (1 Jan 2027). A save that failed or is retried
  // returned nothing here, so nothing is marked read for it.
  const closed = out.flatMap((e) =>
    e.eventType === 'approval.updated' && e.payload.status !== 'Pending' ? [e.payload.approvalId] : [],
  );
  await markApprovalNotificationsRead(ctx.prisma, device.userId, closed, ctx.now());
  return out;
}

async function applyEvents(
  ctx: AppContext,
  device: { id: string; userId: string },
  msgs: readonly SessionEvent[],
): Promise<BackendToWeb[]> {
  const msg = msgs[0];
  if (!msg) return [];
  if (msgs.length > 1 && !msgs.every((m) => savesTogether(m) && m.sessionId === msg.sessionId))
    throw new Error('these events cannot be saved together');
  if (msg.eventType === 'agent.sessions.snapshot') return applySnapshot(ctx, device, msg);

  const externalSessionId = msg.sessionId;
  if (!externalSessionId) throw new InvalidAgentEvent(`${msg.eventType} requires sessionId`);
  for (const m of msgs) {
    if ('externalSessionId' in m.payload && m.payload.externalSessionId !== externalSessionId) {
      throw new InvalidAgentEvent('payload.externalSessionId does not match envelope sessionId');
    }
  }

  /** For after the commit: a chat to build soon, and a chat's labels as just announced. */
  let toProject: string | undefined;
  let announced: { id: string; before: unknown; next: unknown } | undefined;
  const save = () =>
    ctx.prisma.$transaction(async (tx) => {
      toProject = announced = undefined;
      const now = ctx.now();
      const key = { deviceId_externalSessionId: { deviceId: device.id, externalSessionId } };

      let session: IngestSession;
      let before: AgentStatus | null;
      if (msg.eventType === 'agent.session.started') {
        // Looked up first, unlike below: this one may be applied without being stored.
        if (await tx.agentEvent.findUnique({ where: { eventId: msg.eventId }, select: { id: true } }))
          return [];
        const p = msg.payload;
        const existing = await tx.agentSession.findUnique({ where: key });
        before = existing?.status ?? null;
        // A re-announce (the PC's process scan) says "waiting" while this session's tools are still
        // reporting: the PC's coarse status is behind. It keeps working until a real turn end.
        let status = p.status;
        if (
          existing &&
          !existing.endedAt &&
          existing.status === 'Running' &&
          p.status === 'WaitingForInput'
        ) {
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
        if (existing) announced = { id: existing.id, before: existing.metadata, next: p.metadata };
        if (existing && isRepeat(ctx.prisma, existing, fields)) {
          await tx.agentSession.updateMany({
            where: { id: existing.id },
            data: { metadata: fields.metadata, lastActivityAt: now },
          });
          return [];
        }
        session = await tx.agentSession.upsert({
          where: key,
          create: { deviceId: device.id, externalSessionId, ...fields },
          // A resumed session (same id) is live again.
          update: { ...fields, endedAt: null },
          select: INGEST_SESSION,
        });
      } else {
        const set: Record<string, Prisma.InputJsonValue | null> = { lastActivityAt: rawDate(now) };
        // The chat's running total of tokens (the turn's own count stays in its event).
        const tokens = { inputTokens: 0, outputTokens: 0 };
        for (const m of msgs) {
          if (m.eventType === 'agent.session.updated' && m.payload.currentTask !== undefined)
            set['currentTask'] = m.payload.currentTask;
          if (m.eventType === 'agent.session.ended') set['endedAt'] = rawDate(now);
          if (m.eventType === 'agent.turn.usage') {
            tokens.inputTokens += m.payload.inputTokens;
            tokens.outputTokens += m.payload.outputTokens;
          }
        }
        // Raw, and the chat as it was in the same command: Prisma takes a find, then an update of
        // three commands (find, update, read back), and this runs per event.
        const { value } = (await tx.$runCommandRaw({
          findAndModify: 'agent_sessions',
          query: { deviceId: device.id, externalSessionId },
          update: { $set: set, ...(tokens.inputTokens || tokens.outputTokens ? { $inc: tokens } : {}) },
          fields: { _id: 1, deviceId: 1, status: 1, projectName: 1, mode: 1, provider: 1 },
        })) as { value?: (Omit<IngestSession, 'id'> & { _id: string }) | null };
        if (!value) return []; // unknown session: the agent always announces sessions first; drop
        const { _id: id, ...found } = value;
        session = { id, ...found };
        before = session.status;
      }

      // The chat's status after each event. An ended session stays ended until it is announced again (resume).
      const statuses = msgs.map((m) => {
        if (m.eventType !== 'agent.session.started' && session.status !== 'Stopped')
          session = { ...session, status: impliedStatus(m, session.status) ?? session.status };
        return session.status;
      });
      if (msg.eventType !== 'agent.session.started' && session.status !== before) {
        await tx.$runCommandRaw({
          update: 'agent_sessions',
          updates: [{ q: { _id: session.id }, u: { $set: { status: session.status } } }],
        });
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

      const queued = ctx.env.CHAT_PROJECTION_SHADOW_ENABLED
        ? await enqueueChatProjection(tx, session.id, false, msgs.length)
        : undefined;
      // A chat never built yet is built soon, so that it is there when it is first opened.
      if (queued && !queued.ready) toProject = session.id;
      const { id: sessionId } = session;
      const rows = msgs.map((m, i) => ({
        id: uuid7(),
        eventId: m.eventId,
        deviceId: device.id,
        sessionId,
        eventType: m.eventType,
        // An integration's preview (email To / Subject / body start) is never kept in the event
        // log: it goes on the approval only, and is cleared there when the approval closes.
        payload: withoutPreview(m) as Prisma.InputJsonValue,
        createdAt: new Date(m.timestamp),
        ...(queued ? { chatSequence: queued.revision - BigInt(msgs.length - 1 - i), chatQueuedAt: now } : {}),
      }));
      // createMany: create would read the whole row back. The unique eventId refuses one stored before.
      await tx.agentEvent.createMany({ data: rows });

      const out: BackendToWeb[] = [];
      let previous = before;
      rows.forEach((row, i) => {
        out.push(
          createEvent(
            'agent.event.created',
            { agentEventId: row.id, eventType: msgs[i]!.eventType },
            { sessionId, deviceId: device.id },
          ),
        );
        const status = statuses[i]!;
        if (previous !== status)
          out.push(statusChanged({ id: sessionId, deviceId: device.id }, status, previous));
        previous = status;
      });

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
          dueAt(ctx, 'approval', opened.expiresAt);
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
                  session: {
                    projectName: session.projectName,
                    mode: session.mode,
                    provider: session.provider,
                  },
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
  let out: BackendToWeb[];
  try {
    out = await save();
  } catch (err) {
    // The agent sent an event we already stored: nothing of this was saved, and nothing is needed.
    if (
      msgs.length === 1 &&
      isUniqueViolation(err) &&
      (await ctx.prisma.agentEvent.findUnique({ where: { eventId: msg.eventId }, select: { id: true } }))
    )
      return [];
    throw err;
  }
  if (announced) rememberLabels(ctx.prisma, announced.id, announced.before, announced.next);
  // Only once the event is committed, so the job finds it.
  wakeChatProjection(ctx.prisma, toProject);
  return out;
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
