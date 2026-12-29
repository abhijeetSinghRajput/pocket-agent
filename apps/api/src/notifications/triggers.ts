import { agentName, pushIntegrationName, scrubEmails } from '@pocket-agent/core';
import { INTEGRATION_TOOL_PREFIX, ProviderId, type BackendToWeb } from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import { dueJob } from '../jobs/due.js';
import type { PushAction } from './push.js';
import { notify, type NotifyServices } from './service.js';

/**
 * Buttons on the notification, only for a plain yes/no: a permission request (Allow / Deny), or a
 * question from Claude with exactly two options and one choice. Anything with more choices (radio
 * or checkbox) opens the app instead.
 */
export function yesNoActions(a: { id: string; toolName: string; requestPayload: unknown }): {
  actions?: PushAction[];
} {
  if (a.toolName !== 'AskUserQuestion') {
    // "Allow for session" only when the PC offered it for this request (phone: a third button).
    const offered = typeof (a.requestPayload as { remember?: unknown } | null)?.remember === 'string';
    return {
      actions: [
        { id: 'allow', title: 'Allow', approvalId: a.id, decision: 'allow' },
        { id: 'deny', title: 'Deny', approvalId: a.id, decision: 'deny' },
        ...(offered
          ? [
              {
                id: 'allow-session',
                title: 'Allow for session',
                approvalId: a.id,
                decision: 'allow' as const,
                remember: true,
              },
            ]
          : []),
      ],
    };
  }
  try {
    const input = (a.requestPayload as { input?: unknown } | null)?.input;
    const q = (JSON.parse(typeof input === 'string' ? input : '{}') as { questions?: unknown }).questions;
    if (!Array.isArray(q) || q.length !== 1) return {};
    const only = q[0] as { question?: unknown; multiSelect?: unknown; options?: unknown };
    const options = Array.isArray(only.options) ? (only.options as Array<{ label?: unknown }>) : [];
    if (typeof only.question !== 'string' || only.multiSelect === true || options.length !== 2) return {};
    const labels = options.map((o) => (typeof o.label === 'string' ? o.label : ''));
    if (labels.some((l) => !l)) return {};
    return {
      actions: labels.map((label, i) => ({
        id: `answer-${i}`,
        title: label.slice(0, 40),
        approvalId: a.id,
        decision: 'allow' as const,
        answers: { [only.question as string]: label },
      })),
    };
  } catch {
    return {};
  }
}

/**
 * What Claude wants to do, in plain words, for a permission notification. Never the command or
 * the file itself: a push passes through Google's servers.
 */
export function wantsTo(
  toolName: string,
  deviceName: string,
  /** An integration approval's own words (never its email fields or message). */
  preview?: { action?: unknown; integrationName?: unknown; connection?: unknown },
): string {
  const on = `on ${deviceName}`;
  if (toolName.startsWith(INTEGRATION_TOOL_PREFIX)) {
    // Lock screen (Milestone 7, D9): the account's label at most, never its email or login.
    const connection =
      preview?.connection && typeof preview.connection === 'object'
        ? {
            label:
              typeof (preview.connection as { label?: unknown }).label === 'string'
                ? (preview.connection as { label: string }).label
                : null,
          }
        : undefined;
    const integration =
      typeof preview?.integrationName === 'string'
        ? pushIntegrationName({ integrationName: preview.integrationName, connection })
        : (toolName.slice(INTEGRATION_TOOL_PREFIX.length).split('__')[0] ?? 'an integration');
    const action =
      typeof preview?.action === 'string' ? scrubEmails(preview.action) || 'use a tool' : 'use a tool';
    return `Wants to ${action} with ${integration}`.slice(0, 160);
  }
  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
      return `Wants to run a command ${on}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return `Wants to change a file ${on}`;
    case 'Read':
      return `Wants to read a file ${on}`;
    case 'WebFetch':
    case 'WebSearch':
      return `Wants to look something up on the web`;
    default:
      return `Wants to use ${toolName} ${on}`;
  }
}

/** Turns what just happened (browser events from ingest) into notifications. Best effort. */
export async function notifyFromEvents(ctx: NotifyServices, events: BackendToWeb[]): Promise<void> {
  for (const e of events) {
    if (e.eventType === 'approval.created') {
      const a = await ctx.prisma.approval.findUnique({
        where: { id: e.payload.approvalId },
        include: { session: true, device: { select: { name: true } } },
      });
      if (!a) continue;
      const asking = a.toolName === 'AskUserQuestion';
      const agent = agentName(a.session.provider);
      await notify(ctx, {
        userId: a.userId,
        category: 'permission_required',
        // Plain words, the chat's name in the header; no command text in the push itself (it
        // passes through Google/Apple), the app shows it.
        title: asking ? `${agent} has a question` : `${agent} needs your OK`,
        // Integration approvals: the action and integration only, never email content.
        body: asking
          ? 'Tap to answer.'
          : wantsTo(
              a.toolName,
              a.device.name,
              (
                a.requestPayload as {
                  preview?: { action?: unknown; integrationName?: unknown; connection?: unknown };
                } | null
              )?.preview,
            ),
        subtitle: a.session.projectName,
        provider: ProviderId.catch('claude-code').parse(a.session.provider),
        group: a.sessionId,
        link: `/agents/${a.sessionId}`,
        dedupeKey: `approval:${a.id}`,
        ...yesNoActions(a),
      });
      continue;
    }

    if (e.eventType === 'agent.status.changed' && e.sessionId) {
      const s = await ctx.prisma.agentSession.findUnique({
        where: { id: e.sessionId },
        include: { device: { select: { userId: true, name: true, awayMode: true } } },
      });
      if (!s) continue;
      const agent = agentName(s.provider);
      // Each chat's notifications stack together, under its name.
      const base = {
        userId: s.device.userId,
        link: `/agents/${s.id}`,
        subtitle: s.projectName,
        provider: ProviderId.catch('claude-code').parse(s.provider),
        group: s.id,
      };
      const { status, previous } = e.payload;
      // Answered on the PC: its "Answer it on the PC" notification is done with.
      if (previous === 'WaitingForPermission' && status !== 'WaitingForPermission') {
        await ctx.prisma.notification.updateMany({
          where: { userId: base.userId, dedupeKey: { startsWith: `on-pc:${s.id}:` }, readAt: null },
          data: { readAt: ctx.now() },
        });
      }
      if (status === 'WaitingForPermission' && previous !== 'WaitingForPermission') {
        // Held for Pocket Agent: approval.created already notifies (with Allow / Deny).
        const held = await ctx.prisma.approval.count({ where: { sessionId: s.id, status: 'Pending' } });
        if (held) continue;
        // Asked on the PC only: the phone hears about it too, and is told where to answer.
        const asked = await ctx.prisma.agentEvent.findFirst({
          where: {
            sessionId: s.id,
            eventType: { in: ['agent.permission.requested', 'agent.connector.requested'] },
          },
          orderBy: { createdAt: 'desc' },
          select: { payload: true, eventType: true },
        });
        // The agent asks to connect a service: answered in the app (the card in the chat), not on the PC.
        if (asked?.eventType === 'agent.connector.requested') {
          const need = (asked.payload as { need?: unknown } | null)?.need;
          await notify(ctx, {
            ...base,
            category: 'permission_required',
            title: `${agent} wants to connect ${typeof need === 'string' ? need.slice(0, 60) : 'a service'}`,
            body: 'Tap to connect it.',
            dedupeKey: `connect:${s.id}:${e.eventId}`,
          });
          continue;
        }
        const tool = (asked?.payload as { toolName?: unknown } | undefined)?.toolName;
        await notify(ctx, {
          ...base,
          category: 'permission_required',
          title: tool === 'AskUserQuestion' ? `${agent} has a question` : `${agent} needs your OK`,
          body: `Answer it on ${s.device.name}.`,
          dedupeKey: `on-pc:${s.id}:${e.eventId}`,
        });
      } else if (status === 'Failed') {
        await notify(ctx, {
          ...base,
          category: 'agent_failed',
          title: 'Something went wrong',
          body: `${agent} stopped with an error on ${s.device.name}.`,
          dedupeKey: `failed:${s.id}:${e.eventId}`,
          // Only the latest one per chat stays on the phone.
          replaces: `failed:${s.id}`,
        });
      } else if (
        status === 'WaitingForInput' &&
        (previous === 'Running' || previous === 'WaitingForPermission') &&
        // When you're at the PC, a finished turn in your own VS Code session isn't news.
        (s.mode === 'managed' || s.device.awayMode)
      ) {
        // More messages wait in the chat's queue: the agent goes straight on to the next one, so
        // "done, waiting for you" would be wrong. It is said once the queue is empty.
        const queued = await ctx.prisma.command.count({
          where: {
            sessionId: s.id,
            commandType: 'instruction',
            status: { in: ['Pending', 'Delivered', 'Accepted'] },
          },
        });
        if (queued) continue;
        // Said at most once a minute per chat: a status that flaps (a stale report between tool
        // calls) must not page the phone every few seconds.
        const saidJustNow = await ctx.prisma.notification.findFirst({
          where: {
            userId: s.device.userId,
            dedupeKey: { startsWith: `done:${s.id}:` },
            createdAt: { gt: new Date(ctx.now().getTime() - DONE_COOLDOWN_MS) },
          },
          select: { id: true },
        });
        if (saidJustNow) continue;
        await notify(ctx, {
          ...base,
          category: 'task_completed',
          title: `${agent} is done`,
          body: 'Waiting for your next message.',
          dedupeKey: `done:${s.id}:${e.eventId}`,
          // Only the latest one per chat stays on the phone.
          replaces: `done:${s.id}`,
        });
      } else if (previous === null && status !== 'Stopped') {
        await notify(ctx, {
          ...base,
          category: 'agent_started',
          title: 'New chat started',
          body: `On ${s.device.name}.`,
          dedupeKey: `started:${s.id}`,
        });
      }
    }
  }
}

/** "Done" is said at most once per chat in this long. */
export const DONE_COOLDOWN_MS = 60_000;

/** Offline for this long before we notify (a quick restart doesn't page anyone). */
export const OFFLINE_NOTIFY_AFTER_MS = 2 * 60 * 1000;

export async function notifyOfflineDevices(ctx: NotifyServices): Promise<number> {
  const now = ctx.now().getTime();
  const devices = await ctx.prisma.device.findMany({
    where: {
      status: 'Offline',
      revokedAt: null,
      lastHeartbeatAt: { lt: new Date(now - OFFLINE_NOTIFY_AFTER_MS), gt: new Date(now - 24 * 3600_000) },
    },
    select: { id: true, userId: true, name: true, lastHeartbeatAt: true },
    take: 200,
  });
  // One notification per offline episode: skip the ones already sent, in one query.
  const keyOf = (d: (typeof devices)[number]) => `offline:${d.id}:${d.lastHeartbeatAt!.toISOString()}`;
  const sent = devices.length
    ? await ctx.prisma.notification.findMany({
        where: {
          userId: { in: [...new Set(devices.map((d) => d.userId))] },
          dedupeKey: { in: devices.map(keyOf) },
        },
        select: { userId: true, dedupeKey: true },
      })
    : [];
  const done = new Set(sent.map((x) => `${x.userId} ${x.dedupeKey}`));
  let n = 0;
  for (const d of devices) {
    if (done.has(`${d.userId} ${keyOf(d)}`)) continue;
    const r = await notify(ctx, {
      userId: d.userId,
      category: 'device_disconnected',
      title: 'Your PC went offline',
      body: 'Its chats can’t be reached until it’s back.',
      subtitle: d.name,
      group: `device:${d.id}`,
      link: '/devices',
      dedupeKey: keyOf(d),
    });
    if (r) n++;
  }
  return n;
}

export async function offlineNotifierJob(app: FastifyInstance, ctx: NotifyServices) {
  dueJob(app, ctx, {
    kind: 'offline-notice',
    next: async () => {
      const d = await ctx.prisma.device.findFirst({
        where: {
          status: 'Offline',
          revokedAt: null,
          lastHeartbeatAt: { gte: new Date(ctx.now().getTime() - OFFLINE_NOTIFY_AFTER_MS) },
        },
        orderBy: { lastHeartbeatAt: 'asc' },
        select: { lastHeartbeatAt: true },
      });
      return d?.lastHeartbeatAt && new Date(d.lastHeartbeatAt.getTime() + OFFLINE_NOTIFY_AFTER_MS);
    },
    run: () => notifyOfflineDevices(ctx),
    // Those that became due while no instance was running.
    tidy: () => notifyOfflineDevices(ctx),
  });
}
