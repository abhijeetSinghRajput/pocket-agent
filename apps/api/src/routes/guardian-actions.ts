import {
  createEvent,
  CreateGuardianActionRequest,
  GUARDIAN_ACTION_TTL_MS,
  GUARDIAN_ACTIONS_POLL_PATH,
  GUARDIAN_ACTIONS_RESULT_PATH,
  GUARDIAN_DIAGNOSTICS_MAX_BYTES,
  GUARDIAN_DIAGNOSTICS_PATH,
  GuardianActionResultPayload,
  GuardianActionType,
  GuardianActionView,
  GuardianPollPayload,
  type SignedGuardianAction,
} from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, redisKey, type AppContext } from '../context.js';
import { Prisma, type GuardianAction } from '../generated/prisma/client.js';
import { createActionSigner } from '../guardian/action-key.js';
import { verifyGuardianSigned } from '../guardian/signed.js';
import { audit } from '../lib/audit.js';
import { CHANNELS, notifyUser, type Bus } from '../realtime/bus.js';
import { guardianView } from './guardian.js';

/** Actions a PC accepts per hour, and how far apart its restarts and stops must be. */
export const GUARDIAN_ACTIONS_PER_HOUR = 10;
export const GUARDIAN_RESTART_STOP_GAP_MS = 60_000;
/** The app's history. */
const HISTORY_DAYS = 30;
const HISTORY_MAX = 50;
/** A held poll looks at the database this often too, in case a wake-up over Redis was missed. */
const POLL_RECHECK_MS = 5_000;
const ACTIONS_PER_POLL = 10;

/** The Guardian's diagnostics upload, signed like every Guardian request. */
const GuardianDiagnosticsPayload = z.object({
  deviceId: z.uuid(),
  actionId: z.uuid(),
  ts: z.iso.datetime(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  bundle: z.string(),
});
/** JSON escaping can make the payload text several times longer than the bundle it carries. */
const DIAGNOSTICS_PAYLOAD_MAX = 6 * GUARDIAN_DIAGNOSTICS_MAX_BYTES + 4096;
const DIAGNOSTICS_BODY_LIMIT = 8 * GUARDIAN_DIAGNOSTICS_MAX_BYTES;

/** Every field but the bundle (never loaded to list or deliver). */
const NO_BUNDLE = {
  id: true,
  deviceId: true,
  userId: true,
  type: true,
  params: true,
  status: true,
  idempotencyKey: true,
  issuedAt: true,
  expiresAt: true,
  deliveredAt: true,
  resultAt: true,
  detail: true,
  diagnosticsAt: true,
} as const satisfies Prisma.GuardianActionSelect;
type ActionRow = Omit<GuardianAction, 'diagnostics'>;

export function toGuardianActionView(a: ActionRow): GuardianActionView {
  return GuardianActionView.parse({
    id: a.id,
    type: a.type,
    status: a.status,
    requestedAt: a.issuedAt.toISOString(),
    resultAt: a.resultAt?.toISOString() ?? null,
    detail: a.detail ?? null,
    hasDiagnostics: !!a.diagnosticsAt,
  });
}

/**
 * Guardian G2: the owner asks a PC's Guardian, from the app, to run one of a fixed list of actions
 * (status, diagnostics, restart, start, stop, repair supervision) without the runtime. The Guardian
 * pulls them (a signed long-poll, like its heartbeats) and gets each one signed by the API's action
 * key, which it pins; it reports results and the diagnostics bundle, signed with its own key.
 * Behind GUARDIAN_ACTIONS_ENABLED: off, none of these routes exist (404).
 */
/** A delivered action with no result after this long is shown as failed. */
export const DELIVERED_NO_RESULT_MS = 10 * 60_000;

export async function guardianActionRoutes(
  app: FastifyInstance,
  ctx: AppContext & { bus: Bus },
): Promise<void> {
  if (!ctx.env.GUARDIAN_ACTIONS_ENABLED) return;
  // loadEnv already refused a missing or invalid key; this also stops an app built another way.
  if (!ctx.env.GUARDIAN_ACTION_SIGNING_KEY || !ctx.env.GUARDIAN_ACTION_KEY_ID)
    throw new Error('GUARDIAN_ACTIONS_ENABLED needs GUARDIAN_ACTION_SIGNING_KEY and GUARDIAN_ACTION_KEY_ID');
  const signer = createActionSigner(ctx.env.GUARDIAN_ACTION_SIGNING_KEY, ctx.env.GUARDIAN_ACTION_KEY_ID);
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  // Held polls on this instance, by device. An action created on any instance is announced over
  // Redis (CHANNELS.guardianActions) and wakes them here.
  const waiters = new Map<string, Set<() => void>>();
  let closing = false;
  ctx.bus.on(CHANNELS.guardianActions, (deviceId) => {
    for (const wake of waiters.get(deviceId) ?? []) wake();
  });
  app.addHook('preClose', async () => {
    closing = true;
    for (const set of waiters.values()) for (const wake of set) wake();
  });

  const changed = (a: ActionRow) =>
    notifyUser(
      ctx.bus,
      a.userId,
      createEvent(
        'guardian.action.changed',
        { deviceId: a.deviceId, action: toGuardianActionView(a) },
        { deviceId: a.deviceId },
      ),
    );

  /** Pending actions past their time: expired, never delivered late. */
  const expire = async (deviceId: string, now: Date) => {
    const r = await ctx.prisma.guardianAction.updateMany({
      where: { deviceId, status: 'pending', expiresAt: { lte: now } },
      data: { status: 'expired', resultAt: now, detail: 'The PC did not pick it up in time.' },
    });
    // Handed to the Guardian but no result for this long: the answer was lost on the way (it is
    // never handed out again, so it can't run twice). Shown as failed instead of "delivered" forever.
    await ctx.prisma.guardianAction.updateMany({
      where: {
        deviceId,
        status: 'delivered',
        deliveredAt: { lte: new Date(now.getTime() - DELIVERED_NO_RESULT_MS) },
      },
      data: {
        status: 'failed',
        resultAt: now,
        detail: 'No result came back from the PC (it may still have run; it was not sent again).',
      },
    });
    return r;
  };

  const owned = async (params: unknown, userId: string) => {
    const id = z.uuid().safeParse((params as { id?: unknown }).id);
    if (!id.success) return null;
    return ctx.prisma.device.findFirst({ where: { id: id.data, userId } });
  };

  // ───────────── The app (signed-in owner) ─────────────

  app.post(
    '/devices/:id/guardian/actions',
    { preHandler: [trusted, user], config: limit(ctx, 20) },
    async (req, reply) => {
      const body = CreateGuardianActionRequest.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      // Ends the running AI sessions too: only after the app asked and the user confirmed.
      if (body.data.type === 'stop-all' && body.data.confirmStopAll !== true)
        return reply.code(400).send({
          error: 'confirmation_required',
          message: 'Stop all ends the running AI sessions on the PC: confirm it first.',
        });
      const device = await owned(req.params, req.user!.id);
      if (!device) return reply.code(404).send({ error: 'not_found' });
      const userId = req.user!.id;
      const { type, idempotencyKey } = body.data;

      /** A retry of an earlier request gets that action, whatever has happened since. */
      const prior = async () => {
        const p = await ctx.prisma.guardianAction.findUnique({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
          select: NO_BUNDLE,
        });
        if (!p) return null;
        if (p.deviceId !== device.id || p.type !== type)
          return reply.code(409).send({
            error: 'idempotency_conflict',
            message: 'This request id was already used for another action.',
          });
        return reply.code(200).send({ action: toGuardianActionView(p) });
      };
      const again = await prior();
      if (again) return again;

      const now = ctx.now();
      // Never queue an action for a Guardian that isn't there (or isn't allowed to act).
      const refuse = (error: string, message: string) => reply.code(409).send({ error, message });
      switch (guardianView(device, now.getTime()).status) {
        case 'device-revoked':
          return refuse('device_revoked', 'This PC was removed from your account.');
        case 'revoked':
          return refuse('guardian_revoked', 'The Guardian on this PC was turned off in the app.');
        case 'off':
          return refuse('guardian_off', 'This PC has no Guardian.');
        case 'never-seen':
        case 'stale':
          return refuse('guardian_unreachable', 'The Guardian on this PC is not reachable right now.');
        case 'reachable':
          break;
      }

      // One request per PC at a time from here, on any instance, so the limits can't be raced.
      const lockKey = redisKey(ctx, 'guardian-action-lock', device.id);
      const token = randomUUID();
      let locked = false;
      for (let i = 0; i < 100 && !locked; i++) {
        locked = (await ctx.redis.set(lockKey, token, 'PX', 5_000, 'NX')) === 'OK';
        if (!locked) await new Promise((r) => setTimeout(r, 50));
      }
      if (!locked) return reply.code(429).send({ error: 'busy', message: 'Try again in a moment.' });
      let action: ActionRow;
      try {
        const raced = await prior();
        if (raced) return raced;
        const hourAgo = new Date(now.getTime() - 60 * 60_000);
        const lastHour = await ctx.prisma.guardianAction.count({
          where: { deviceId: device.id, issuedAt: { gte: hourAgo } },
        });
        if (lastHour >= GUARDIAN_ACTIONS_PER_HOUR)
          return reply.code(429).send({
            error: 'guardian_rate_limited',
            message: `At most ${GUARDIAN_ACTIONS_PER_HOUR} actions an hour on one PC. Try again later.`,
          });
        if (type === 'restart' || type === 'stop' || type === 'stop-all') {
          const recent = await ctx.prisma.guardianAction.count({
            where: {
              deviceId: device.id,
              type: { in: ['restart', 'stop', 'stop-all'] },
              issuedAt: { gt: new Date(now.getTime() - GUARDIAN_RESTART_STOP_GAP_MS) },
            },
          });
          if (recent > 0)
            return reply.code(429).send({
              error: 'guardian_restart_rate_limited',
              message: 'One restart or stop a minute. Try again shortly.',
            });
        }
        try {
          action = await ctx.prisma.guardianAction.create({
            data: {
              deviceId: device.id,
              userId,
              type,
              params: {},
              status: 'pending',
              idempotencyKey,
              issuedAt: now,
              expiresAt: new Date(now.getTime() + GUARDIAN_ACTION_TTL_MS),
            },
            select: NO_BUNDLE,
          });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            const p = await prior();
            if (p) return p;
          }
          throw err;
        }
      } finally {
        await ctx.redis
          .eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end",
            1,
            lockKey,
            token,
          )
          .catch(() => undefined);
      }
      await audit(ctx.prisma, {
        userId,
        actorType: 'user',
        actorId: userId,
        action: 'guardian.action_requested',
        targetType: 'device',
        targetId: device.id,
        metadata: { actionId: action.id, type },
        ip: req.ip,
      });
      // Wakes the Guardian's held poll, on whichever instance holds it.
      await ctx.bus.publish(CHANNELS.guardianActions, device.id).catch(() => undefined);
      await changed(action);
      return reply.code(201).send({ action: toGuardianActionView(action) });
    },
  );

  app.get(
    '/devices/:id/guardian/actions',
    { preHandler: user, config: limit(ctx, 60) },
    async (req, reply) => {
      const device = await owned(req.params, req.user!.id);
      if (!device) return reply.code(404).send({ error: 'not_found' });
      const now = ctx.now();
      await expire(device.id, now);
      const actions = await ctx.prisma.guardianAction.findMany({
        where: {
          deviceId: device.id,
          issuedAt: { gte: new Date(now.getTime() - HISTORY_DAYS * 86_400_000) },
        },
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_MAX,
        select: NO_BUNDLE,
      });
      return reply.send({ actions: actions.map(toGuardianActionView) });
    },
  );

  app.get(
    '/devices/:id/guardian/actions/:actionId/diagnostics',
    { preHandler: user, config: limit(ctx, 20) },
    async (req, reply) => {
      const device = await owned(req.params, req.user!.id);
      const actionId = z.uuid().safeParse((req.params as { actionId?: unknown }).actionId);
      if (!device || !actionId.success) return reply.code(404).send({ error: 'not_found' });
      const a = await ctx.prisma.guardianAction.findFirst({
        where: { id: actionId.data, deviceId: device.id },
        select: { diagnostics: true },
      });
      if (!a?.diagnostics) return reply.code(404).send({ error: 'not_found' });
      return reply
        .header('cache-control', 'no-store')
        .header('content-disposition', `attachment; filename="pocket-agent-diagnostics-${actionId.data}.txt"`)
        .type('text/plain; charset=utf-8')
        .send(a.diagnostics);
    },
  );

  // ───────────── The Guardian (signed with its own key; no cookie, no device secret) ─────────────

  /** Hands out the device's waiting actions, each claimed once (any instance) and signed. */
  const claim = async (deviceId: string, guardianKey: string | null): Promise<SignedGuardianAction[]> => {
    // Still this Guardian's to take (the PC or its Guardian may have been revoked while it waited).
    const d = await ctx.prisma.device.findUnique({
      where: { id: deviceId },
      select: { revokedAt: true, guardianPublicKey: true },
    });
    if (!d || d.revokedAt || !d.guardianPublicKey || d.guardianPublicKey !== guardianKey) return [];
    const now = ctx.now();
    await expire(deviceId, now);
    const waiting = await ctx.prisma.guardianAction.findMany({
      where: { deviceId, status: 'pending', expiresAt: { gt: now } },
      orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      take: ACTIONS_PER_POLL,
      select: NO_BUNDLE,
    });
    const out: SignedGuardianAction[] = [];
    for (const a of waiting) {
      const won = await ctx.prisma.guardianAction.updateMany({
        where: { id: a.id, status: 'pending', expiresAt: { gt: now } },
        data: { status: 'delivered', deliveredAt: now },
      });
      if (won.count === 0) continue; // another poll took it, or it just expired
      const delivered = { ...a, status: 'delivered', deliveredAt: now };
      out.push(
        signer.sign({
          v: 1,
          actionId: a.id,
          deviceId: a.deviceId,
          type: GuardianActionType.parse(a.type),
          params: (a.params ?? {}) as Record<string, unknown>,
          requestedBy: a.userId,
          issuedAt: a.issuedAt.toISOString(),
          expiresAt: a.expiresAt.toISOString(),
          keyId: signer.keyId,
        }),
      );
      await changed(delivered);
    }
    return out;
  };

  app.post(GUARDIAN_ACTIONS_POLL_PATH, { config: limit(ctx, 30), bodyLimit: 4096 }, async (req, reply) => {
    const r = await verifyGuardianSigned(ctx, req.body, GuardianPollPayload, {
      maxPayload: 1024,
      monotonic: 'guardianPollLastTs',
      // A poll is presence too; the health it last reported stays as it was.
      accept: (_poll, now) => ({ guardianSeenAt: now }),
    });
    if (!r.ok) return reply.code(r.status).send(r.body);
    const deviceId = r.device.id;
    const key = r.device.guardianPublicKey;
    const deadline = Date.now() + ctx.env.GUARDIAN_POLL_HOLD_MS;

    let woken = false;
    let resume: (() => void) | null = null;
    const wake = () => {
      woken = true;
      resume?.();
    };
    let gone = false;
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) {
        gone = true;
        wake();
      }
    });
    const set = waiters.get(deviceId) ?? new Set();
    waiters.set(deviceId, set.add(wake));
    try {
      for (;;) {
        woken = false;
        // Nothing is claimed for a Guardian that has gone away (it would never see it).
        if (gone) return reply.send({ actions: [] });
        const actions = await claim(deviceId, key);
        if (actions.length || closing || gone || Date.now() >= deadline) return reply.send({ actions });
        await new Promise<void>((res) => {
          const timer = setTimeout(res, Math.min(POLL_RECHECK_MS, Math.max(0, deadline - Date.now())));
          resume = () => {
            clearTimeout(timer);
            res();
          };
          if (woken) resume();
        });
        resume = null;
      }
    } finally {
      set.delete(wake);
      if (!set.size && waiters.get(deviceId) === set) waiters.delete(deviceId);
    }
  });

  const actionIdOf = (params: unknown) => z.uuid().safeParse((params as { actionId?: unknown }).actionId);

  app.post(
    GUARDIAN_ACTIONS_RESULT_PATH(':actionId'),
    { config: limit(ctx, 30), bodyLimit: 8192 },
    async (req, reply) => {
      const actionId = actionIdOf(req.params);
      if (!actionId.success) return reply.code(404).send({ error: 'not_found' });
      const r = await verifyGuardianSigned(ctx, req.body, GuardianActionResultPayload, { maxPayload: 4096 });
      if (!r.ok) return reply.code(r.status).send(r.body);
      if (r.data.actionId !== actionId.data) return reply.code(400).send({ error: 'action_mismatch' });
      const a = await ctx.prisma.guardianAction.findUnique({
        where: { id: actionId.data },
        select: NO_BUNDLE,
      });
      // Only its own device's actions: another PC's are as if they didn't exist.
      if (!a || a.deviceId !== r.device.id) return reply.code(404).send({ error: 'not_found' });
      // Once: the first result stands (a conditional write, so on every instance at once).
      const set = await ctx.prisma.guardianAction.updateMany({
        where: { id: a.id, deviceId: r.device.id, status: 'delivered' },
        data: { status: r.data.outcome, detail: r.data.detail, resultAt: r.now },
      });
      if (set.count === 0)
        return reply.code(409).send({
          error: a.status === 'pending' || a.status === 'expired' ? 'not_delivered' : 'already_reported',
        });
      const updated = { ...a, status: r.data.outcome, detail: r.data.detail, resultAt: r.now };
      await audit(ctx.prisma, {
        userId: a.userId,
        actorType: 'device',
        actorId: r.device.id,
        action: 'guardian.action_result',
        targetType: 'device',
        targetId: r.device.id,
        metadata: { actionId: a.id, type: a.type, outcome: r.data.outcome },
      });
      await changed(updated);
      return reply.code(204).send();
    },
  );

  app.post(
    GUARDIAN_DIAGNOSTICS_PATH(':actionId'),
    { config: limit(ctx, 10), bodyLimit: DIAGNOSTICS_BODY_LIMIT },
    async (req, reply) => {
      const actionId = actionIdOf(req.params);
      if (!actionId.success) return reply.code(404).send({ error: 'not_found' });
      const r = await verifyGuardianSigned(ctx, req.body, GuardianDiagnosticsPayload, {
        maxPayload: DIAGNOSTICS_PAYLOAD_MAX,
      });
      if (!r.ok) return reply.code(r.status === 400 ? tooLargeOr400(req.body) : r.status).send(r.body);
      if (r.data.actionId !== actionId.data) return reply.code(400).send({ error: 'action_mismatch' });
      if (Buffer.byteLength(r.data.bundle, 'utf8') > GUARDIAN_DIAGNOSTICS_MAX_BYTES)
        return reply.code(413).send({ error: 'too_large', maxBytes: GUARDIAN_DIAGNOSTICS_MAX_BYTES });
      const a = await ctx.prisma.guardianAction.findUnique({
        where: { id: actionId.data },
        select: NO_BUNDLE,
      });
      if (!a || a.deviceId !== r.device.id) return reply.code(404).send({ error: 'not_found' });
      if (a.type !== 'diagnostics') return reply.code(409).send({ error: 'not_diagnostics' });
      // Once, and only for a diagnostics action that was delivered to this Guardian.
      const set = await ctx.prisma.guardianAction.updateMany({
        where: {
          id: a.id,
          deviceId: r.device.id,
          type: 'diagnostics',
          status: { in: ['delivered', 'done'] },
          diagnosticsAt: null,
        },
        data: { diagnostics: r.data.bundle, diagnosticsAt: r.now },
      });
      if (set.count === 0)
        return reply.code(409).send({ error: a.diagnosticsAt ? 'already_uploaded' : 'not_delivered' });
      await audit(ctx.prisma, {
        userId: a.userId,
        actorType: 'device',
        actorId: r.device.id,
        action: 'guardian.diagnostics_received',
        targetType: 'device',
        targetId: r.device.id,
        metadata: { actionId: a.id, bytes: Buffer.byteLength(r.data.bundle, 'utf8') },
      });
      await changed({ ...a, diagnosticsAt: r.now });
      return reply.code(204).send();
    },
  );
}

/** An oversized payload is told so (413) rather than just "invalid". */
function tooLargeOr400(body: unknown): number {
  const payload = (body as { payload?: unknown } | null)?.payload;
  return typeof payload === 'string' && payload.length > DIAGNOSTICS_PAYLOAD_MAX ? 413 : 400;
}

/** Keeps 30 days of actions and 7 of diagnostics bundles. */
export async function pruneGuardianActions(ctx: AppContext): Promise<number> {
  const now = ctx.now().getTime();
  const bundles = await ctx.prisma.guardianAction.updateMany({
    where: { diagnosticsAt: { lt: new Date(now - 7 * 86_400_000) } },
    data: { diagnostics: null, diagnosticsAt: null },
  });
  const old = await ctx.prisma.guardianAction.deleteMany({
    where: { issuedAt: { lt: new Date(now - HISTORY_DAYS * 86_400_000) } },
  });
  return bundles.count + old.count;
}
