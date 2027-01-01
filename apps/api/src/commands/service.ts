import {
  AttachmentRefs,
  BackendToAgent,
  COMMAND_TRANSITIONS,
  COMMAND_TTL_MS,
  createEvent,
  type AttachmentRef,
  type CommandDto,
  type TurnEffort,
  type TurnMode,
  type CommandKind,
  type CommandStatus,
  type ProviderId,
  versionBelow,
  WITHDRAW_AGENT_VERSION,
  WITHDRAWN,
} from '@pocket-agent/protocol';
import { redisKey, type AppContext } from '../context.js';
import { dueAt } from '../jobs/due.js';
import { NO_MIRROR } from '../db/device-fields.js';
import { Prisma, type Command } from '../generated/prisma/client.js';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import { audit } from '../lib/audit.js';
import { CHANNELS, notifyUser, type Bus } from '../realtime/bus.js';

export type Services = AppContext & { bus: Bus };

interface CommandPayload {
  text?: string;
  projectPath?: string;
  model?: string;
  permissionMode?: TurnMode;
  effort?: TurnEffort;
  attachments?: AttachmentRef[];
  /** session.start: continue the command's session instead of starting a new one. */
  resume?: boolean;
  /** session.start: the coding agent to start (absent: Claude Code); agent.install: the one to install. */
  provider?: ProviderId;
  /** grants.revoke: the one chat approval to end (absent: all of the chat's). */
  grantId?: string;
}

export function toCommandDto(c: Command): CommandDto {
  const p = (c.payload ?? {}) as CommandPayload;
  // One that never reached the PC is over at its time, even when the clean-up that records it is late.
  const expired = c.status === 'Pending' && c.expiresAt <= new Date();
  return {
    id: c.id,
    deviceId: c.deviceId,
    sessionId: c.sessionId,
    commandType: c.commandType as CommandKind,
    text: p.text ?? null,
    projectPath: p.projectPath ?? null,
    model: p.model ?? null,
    permissionMode: p.permissionMode ?? null,
    effort: p.effort ?? null,
    attachments: AttachmentRefs.catch([]).parse(p.attachments ?? []),
    provider: p.provider ?? null,
    status: expired ? 'Expired' : c.status,
    error: c.error ?? (expired ? 'expired' : null),
    createdAt: c.createdAt.toISOString(),
    deliveredAt: c.deliveredAt?.toISOString() ?? null,
    completedAt: c.completedAt?.toISOString() ?? null,
    expiresAt: c.expiresAt.toISOString(),
  };
}

/** True if `to` is reachable from `from` by moving forward through the command state machine. */
export function canAdvance(from: CommandStatus, to: CommandStatus): boolean {
  const seen = new Set<CommandStatus>([from]);
  const queue: CommandStatus[] = [from];
  while (queue.length) {
    const s = queue.shift()!;
    for (const n of COMMAND_TRANSITIONS[s]) {
      if (n === to) return true;
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return false;
}

const isTerminal = (s: CommandStatus) => COMMAND_TRANSITIONS[s].length === 0;

async function notifyCommand(ctx: Services, c: Command): Promise<void> {
  await notifyUser(
    ctx.bus,
    c.userId,
    createEvent(
      'command.status.changed',
      {
        commandId: c.id,
        status: c.status,
        // What changed with it, so apps update the command in place (never its text: they have it).
        error: c.error ? c.error.slice(0, 2000) : null,
        deliveredAt: c.deliveredAt?.toISOString() ?? null,
        completedAt: c.completedAt?.toISOString() ?? null,
      },
      { deviceId: c.deviceId, ...(c.sessionId ? { sessionId: c.sessionId } : {}) },
    ),
  );
}

/** Builds the frame the PC receives. Session-scoped commands name their session in the envelope. */
export function commandFrame(c: Command, externalSessionId: string | null) {
  const p = (c.payload ?? {}) as CommandPayload;
  const base = { commandId: c.id, expiresAt: c.expiresAt.toISOString() };
  const model = {
    ...(p.model ? { model: p.model } : {}),
    ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
    ...(p.effort ? { effort: p.effort } : {}),
  };
  const payload =
    c.commandType === 'instruction'
      ? {
          ...base,
          ...model,
          ...(p.attachments?.length ? { attachments: p.attachments } : {}),
          commandType: 'instruction' as const,
          text: p.text!,
        }
      : c.commandType === 'session.start'
        ? {
            ...base,
            ...model,
            commandType: 'session.start' as const,
            projectPath: p.projectPath!,
            text: p.text!,
            ...(p.resume ? { resume: true } : {}),
            ...(p.provider && p.provider !== 'claude-code' ? { provider: p.provider } : {}),
            ...(p.attachments?.length ? { attachments: p.attachments } : {}),
          }
        : c.commandType === 'session.configure'
          ? {
              ...base,
              commandType: 'session.configure' as const,
              ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
              ...(p.model ? { model: p.model } : {}),
            }
          : c.commandType === 'agent.install'
            ? { ...base, commandType: 'agent.install' as const, provider: p.provider! }
            : c.commandType === 'grants.revoke'
              ? {
                  ...base,
                  commandType: 'grants.revoke' as const,
                  ...(p.grantId ? { grantId: p.grantId } : {}),
                }
              : { ...base, commandType: c.commandType as 'interrupt' | 'session.stop' };
  return BackendToAgent.parse(
    createEvent('command.execute', payload, {
      deviceId: c.deviceId,
      ...(externalSessionId ? { sessionId: externalSessionId } : {}),
    }),
  );
}

/**
 * Hands the command to whichever API instance holds the device's connection. Resolves with how many
 * API instances received it: 0 means none is listening, so it certainly did not reach the PC.
 * (1 or more only means an instance is listening, not that it holds the PC's connection.)
 */
export async function dispatch(ctx: Services, c: Command, externalSessionId: string | null): Promise<number> {
  return ctx.bus.publish(
    CHANNELS.agentCommands,
    JSON.stringify({ deviceId: c.deviceId, frame: commandFrame(c, externalSessionId) }),
  );
}

/** The error of a command no API instance received (the bus was broken): it never ran. */
export const DELIVERY_UNAVAILABLE = 'delivery_unavailable';

export interface CreateCommandInput {
  userId: string;
  deviceId: string;
  session: { id: string; externalSessionId: string } | null;
  kind: CommandKind;
  idempotencyKey: string;
  text?: string;
  projectPath?: string;
  model?: string;
  permissionMode?: TurnMode;
  effort?: TurnEffort;
  attachments?: AttachmentRef[];
  /** session.start of an ended session (`session`) that the PC continues. */
  resume?: boolean;
  /** session.start: the coding agent to start (absent: Claude Code). */
  provider?: ProviderId;
  /** grants.revoke: one chat approval (absent: all of the chat's). */
  grantId?: string;
  ip?: string;
}

/**
 * Creates a command (idempotent per user + key) and sends it to the PC. If the PC is not
 * connected the command fails immediately with `device_offline` — it is never queued to run
 * later by surprise.
 */
export async function createCommand(
  ctx: Services,
  input: CreateCommandInput,
): Promise<{ command: Command; created: boolean }> {
  const existing = await ctx.prisma.command.findUnique({
    where: { userId_idempotencyKey: { userId: input.userId, idempotencyKey: input.idempotencyKey } },
  });
  if (existing) return { command: existing, created: false };

  const device = await ctx.prisma.device.findUniqueOrThrow({ where: { id: input.deviceId } });
  const online =
    !device.revokedAt &&
    device.status === 'Online' &&
    (await ctx.redis.exists(redisKey(ctx, 'presence', device.id)).catch(() => 0)) === 1;

  const now = ctx.now();
  let command: Command;
  try {
    command = await ctx.prisma.command.create({
      data: {
        userId: input.userId,
        deviceId: input.deviceId,
        sessionId: input.session?.id ?? null,
        commandType: input.kind,
        payload: {
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          ...(input.resume ? { resume: true } : {}),
          ...(input.provider && input.provider !== 'claude-code' ? { provider: input.provider } : {}),
          ...(input.grantId ? { grantId: input.grantId } : {}),
        },
        idempotencyKey: input.idempotencyKey,
        status: online ? 'Pending' : 'Failed',
        ...(online ? {} : { error: 'device_offline', completedAt: now }),
        expiresAt: new Date(now.getTime() + COMMAND_TTL_MS[input.kind]),
      },
    });
  } catch (err) {
    // Concurrent retry with the same key.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const again = await ctx.prisma.command.findUniqueOrThrow({
        where: { userId_idempotencyKey: { userId: input.userId, idempotencyKey: input.idempotencyKey } },
      });
      return { command: again, created: false };
    }
    throw err;
  }

  await audit(ctx.prisma, {
    userId: input.userId,
    actorType: 'user',
    actorId: input.userId,
    action: 'command.created',
    targetType: 'command',
    targetId: command.id,
    // Never the instruction text itself in the audit trail; its size and target are enough.
    metadata: {
      kind: input.kind,
      deviceId: input.deviceId,
      sessionId: input.session?.id ?? null,
      characters: input.text?.length ?? 0,
      // A mode chosen in the app changes how Claude Code asks for permission: always on record.
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      outcome: online ? 'sent' : 'device_offline',
    },
    ip: input.ip ?? null,
  });

  if (online) dueAt(ctx, 'command', command.expiresAt);
  if (online && (await dispatch(ctx, command, input.session?.externalSessionId ?? null)) === 0) {
    // No API instance received it (1 Jan 2027: a bus subscribed to nothing), so it can't have
    // reached the PC: it fails now, clearly, instead of waiting Pending until it expires. Nothing
    // can run it later: resends only take Pending commands, and a late report can't revive it.
    const r = await ctx.prisma.command.updateMany({
      where: { id: command.id, status: 'Pending' },
      data: { status: 'Failed', error: DELIVERY_UNAVAILABLE, completedAt: ctx.now() },
    });
    if (r.count) command = await ctx.prisma.command.findUniqueOrThrow({ where: { id: command.id } });
  }
  await notifyCommand(ctx, command);
  return { command, created: true };
}

/**
 * Applies a status report from the PC. Status only moves forward; terminal states are final.
 * A session.start that succeeded links the command to the session the PC created.
 */
export async function applyCommandAck(
  ctx: Services,
  device: { id: string },
  ack: { commandId: string; status: CommandStatus; error?: string; externalSessionId?: string },
): Promise<void> {
  const c = await ctx.prisma.command.findUnique({ where: { id: ack.commandId } });
  if (!c || c.deviceId !== device.id) return; // not this device's command: ignore
  if (c.status === ack.status || !canAdvance(c.status, ack.status)) return;

  const now = ctx.now();
  const data: Prisma.CommandUncheckedUpdateManyInput = { status: ack.status };
  // Any report from the PC proves delivery.
  if (!c.deliveredAt && ack.status !== 'Expired') data.deliveredAt = now;
  if (isTerminal(ack.status)) data.completedAt = now;
  if (ack.error) data.error = ack.error.slice(0, 500);
  if (ack.externalSessionId && !c.sessionId) {
    const s = await ctx.prisma.agentSession.findUnique({
      where: {
        deviceId_externalSessionId: { deviceId: device.id, externalSessionId: ack.externalSessionId },
      },
      select: { id: true },
    });
    if (s) data.sessionId = s.id;
  }
  // Conditional on the status we read: a concurrent ack can't move it backwards.
  const r = await ctx.prisma.command.updateMany({ where: { id: c.id, status: c.status }, data });
  if (!r.count) return;
  await notifyCommand(ctx, await ctx.prisma.command.findUniqueOrThrow({ where: { id: c.id } }));
}

/** Commands that expire when their time is up. */
export const UNSETTLED_COMMAND = {
  OR: [
    { status: 'Pending' },
    { status: { in: ['Delivered', 'Accepted'] }, commandType: { not: 'instruction' } },
  ],
} satisfies Prisma.CommandWhereInput;

/**
 * The first PC agent that records the turns it runs (executing-commands.json, 3.16.0) and so
 * reports, after a restart or update, each one it lost as `interrupted_by_restart`.
 */
export const EXECUTING_JOURNAL_AGENT_VERSION = '3.16.0';

/**
 * A runtime from before EXECUTING_JOURNAL_AGENT_VERSION can't say which of its turns a restart cut
 * short, and an Executing command is never expired here: its turns stayed Executing forever (found
 * upgrading 3.15.9 to 3.18.2, 27 Dec 2026). When such a PC connects again, every command it had
 * Executing before this connection opened is failed as `interrupted_by_restart`, exactly as a newer
 * runtime reports it, but only when it connects again on 3.16 or later (an update): the same old
 * version reconnecting may be the same process after a network drop. PCs that ran a newer runtime
 * last time report their own; nothing changes for them. Returns how many were closed.
 */
export async function failTurnsOfPreJournalRuntime(
  ctx: Services,
  device: { id: string },
  previousAgentVersion: string | null | undefined,
  openedAt: Date,
  agentVersion: string,
): Promise<number> {
  // Unknown (never connected before): it ran nothing we could have recorded as Executing.
  if (!previousAgentVersion || !versionBelow(previousAgentVersion, EXECUTING_JOURNAL_AGENT_VERSION)) return 0;
  // Only an update to a journaling runtime proves the old runtime and its turns are gone (runtimes
  // before 3.16 had no session hosts). The same old version connecting again may be the very same
  // process after a network drop, with its turn still running: never failed from here. (A 3.15.x
  // crash without an update stays as it was before; that version can't tell us either way.)
  if (versionBelow(agentVersion, EXECUTING_JOURNAL_AGENT_VERSION)) return 0;
  const stuck = await ctx.prisma.command.findMany({
    where: { deviceId: device.id, status: 'Executing', createdAt: { lt: openedAt } },
    select: { id: true },
    take: 500,
  });
  for (const c of stuck)
    await applyCommandAck(ctx, device, { commandId: c.id, status: 'Failed', error: 'interrupted_by_restart' });
  return stuck.length;
}

/**
 * Commands still waiting when their time is up never run. An instruction the PC already has
 * (Delivered / Accepted: queued behind Claude's current task) is the exception: it waits for as
 * long as that task takes, and the PC reports when it runs, or fails if the session ends first.
 */
export async function expireCommands(ctx: Services): Promise<number> {
  const due = await ctx.prisma.command.findMany({
    where: { ...UNSETTLED_COMMAND, expiresAt: { lt: ctx.now() } },
    take: 500,
  });
  let n = 0;
  for (const c of due) {
    const r = await ctx.prisma.command.updateMany({
      where: { id: c.id, status: c.status },
      data: { status: 'Expired', completedAt: ctx.now(), error: c.error ?? 'expired' },
    });
    if (r.count) {
      n++;
      await notifyCommand(ctx, { ...c, status: 'Expired' });
    }
  }
  return n;
}

/** Re-sends commands that never reached the PC (e.g. it reconnected right after they were created). */
export async function resendPending(ctx: Services, deviceId: string): Promise<void> {
  const pending = await ctx.prisma.command.findMany({
    where: { deviceId, status: 'Pending', expiresAt: { gt: ctx.now() } },
    include: { session: { select: { externalSessionId: true } } },
    orderBy: { createdAt: 'asc' },
  });
  for (const c of pending) {
    // Nobody received it: the bus is broken (logged there). It stays Pending for the next resend,
    // within its time (never executed late), and the PC ignores one it already took.
    if ((await dispatch(ctx, c, c.session?.externalSessionId ?? null)) === 0) return;
  }
}

export type WithdrawResult =
  { ok: true; command: Command } | { ok: false; status: number; error: string; message: string };

/**
 * Takes back a message Claude hasn't started on, so it can be edited in the app. Wherever it
 * waits: on the server (never reached the PC) or in the PC's queue (the PC is asked; it alone
 * knows whether Claude has picked it up). A taken-back message ends Failed with error "withdrawn",
 * and leaves the chat.
 */
export async function withdrawCommand(ctx: Services, userId: string, id: string): Promise<WithdrawResult> {
  const c = await ctx.prisma.command.findFirst({
    where: { id, userId },
    include: { device: { omit: NO_MIRROR } },
  });
  if (!c) return { ok: false, status: 404, error: 'not_found', message: 'Not found.' };
  const started = {
    ok: false as const,
    status: 409,
    error: 'already_started',
    message: 'Claude already started on it, so it can’t be edited.',
  };
  if (c.commandType !== 'instruction' || !['Pending', 'Delivered', 'Accepted'].includes(c.status))
    return started;

  const fail = async (from: CommandStatus) => {
    const r = await ctx.prisma.command.updateMany({
      where: { id: c.id, status: from },
      data: { status: 'Failed', error: WITHDRAWN, completedAt: ctx.now() },
    });
    if (!r.count) return null;
    const done = await ctx.prisma.command.findUniqueOrThrow({ where: { id: c.id } });
    await notifyCommand(ctx, done);
    return done;
  };

  const online = await pcOnline(ctx, c.device);
  if (!online) {
    // Still on the server: it never reached the PC, and won't now.
    if (c.status === 'Pending') {
      const done = await fail('Pending');
      if (done) return { ok: true, command: done };
    }
    return {
      ok: false,
      status: 409,
      error: 'device_offline',
      message: 'Your PC is offline, so this message can’t be taken back right now.',
    };
  }
  if (versionBelow(c.device.agentVersion, WITHDRAW_AGENT_VERSION)) {
    return {
      ok: false,
      status: 409,
      error: 'agent_outdated',
      message: `Editing a sent message needs Pocket Agent ${WITHDRAW_AGENT_VERSION} or newer on the PC.`,
    };
  }
  // The PC has every command sent before this question (one ordered connection): ask it.
  const requestId = crypto.randomUUID();
  const frame = BackendToAgent.parse(
    createEvent('command.withdraw', { requestId, commandId: c.id }, { deviceId: c.deviceId }),
  );
  const answer = await askPc<{ withdrawn: boolean }>(ctx, c.deviceId, requestId, frame);
  if (!answer)
    return {
      ok: false,
      status: 504,
      error: 'pc_no_answer',
      message: 'Your PC did not answer. Check that Pocket Agent is running on it.',
    };
  const now = await ctx.prisma.command.findUniqueOrThrow({ where: { id: c.id } });
  if (answer.withdrawn) {
    // The PC reports it too (in order, through its outbox); this makes the answer final now.
    if (now.status === 'Failed') return { ok: true, command: now };
    const done = await fail(now.status);
    return done ? { ok: true, command: done } : started;
  }
  // Not on the PC: it never got there, so it can still be stopped here.
  if (now.status === 'Pending') {
    const done = await fail('Pending');
    if (done) return { ok: true, command: done };
  }
  return started;
}
