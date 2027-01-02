import {
  createEvent,
  CreateGuardianActionRequest,
  CreateGuardianRepairRequest,
  GUARDIAN_ACTION_TTL_MS,
  GUARDIAN_ACTIONS_POLL_PATH,
  GUARDIAN_ACTIONS_RESULT_PATH,
  GUARDIAN_DIAGNOSTICS_MAX_BYTES,
  GUARDIAN_DEVICE_HEADER,
  GUARDIAN_DIAGNOSTICS_PATH,
  GUARDIAN_SIGNATURE_HEADER,
  GuardianDiagnosticsPayload,
  GuardianActionResultPayload,
  GuardianActionType,
  GuardianActionView,
  GuardianPollPayload,
  GuardianRepairParams,
  GuardianRepairType,
  type SignedGuardianAction,
} from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { verifyStepUp } from '../auth/step-up.js';
import { limit, redisKey, type AppContext } from '../context.js';
import { NO_MIRROR, type DeviceNoMirror } from '../db/device-fields.js';
import { Prisma, type GuardianAction } from '../generated/prisma/client.js';
import { createActionSigner } from '../guardian/action-key.js';
import { verifyGuardianSigned, verifyGuardianSignedRaw } from '../guardian/signed.js';
import { audit, type AuditAction } from '../lib/audit.js';
import { MACHINE_HEADERS } from '../lib/headers.js';
import { notify, type NotifyServices } from '../notifications/service.js';
import { CHANNELS, notifyUser } from '../realtime/bus.js';
import { guardianView } from './guardian.js';

/** Actions a PC accepts per hour, and how far apart its restarts and stops must be. */
export const GUARDIAN_ACTIONS_PER_HOUR = 10;
export const GUARDIAN_RESTART_STOP_GAP_MS = 60_000;
/** What counts as a restart for that gap: G2's restart and stops, and the G3 repairs that restart the agent. */
export const RESTART_CLASS: readonly string[] = [
  'restart',
  'stop',
  'stop-all',
  'rollback',
  'reinstall',
  'update',
  'provision-runtime',
];
/** The manifest's runtime platform for a device's platform. */
const RUNTIME_PLATFORM_OF = { windows: 'win32', linux: 'linux', macos: 'darwin' } as const;
/** The app's history. */
const HISTORY_DAYS = 30;
const HISTORY_MAX = 50;
/** A held poll looks for work this often too, in case a wake-up over Redis was missed. */
const POLL_RECHECK_MS = 5_000;
/**
 * It looks in Redis: a mark set before an action is stored, kept for as long as the action can be
 * picked up. Without a mark the database is still asked this often per PC (and always when Redis
 * can't answer).
 */
const WORK_MARK_MS = GUARDIAN_ACTION_TTL_MS + 30_000;
const DATABASE_CHECK_MS = 5 * 60_000;
const ACTIONS_PER_POLL = 10;

/**
 * The diagnostics upload: the raw payload text, its signature in a header (checked before it is
 * parsed). A 1 MiB bundle, about twice that once JSON-escaped (redacted logs are mostly plain
 * text), plus the other fields.
 */
const DIAGNOSTICS_BODY_LIMIT = Math.round(2.5 * GUARDIAN_DIAGNOSTICS_MAX_BYTES);
/** How long a diagnostics bundle is kept (the action itself stays HISTORY_DAYS). */
export const DIAGNOSTICS_KEEP_MS = 24 * 60 * 60_000;

/** Every field but the bundle (never loaded to list or deliver). */
const NO_BUNDLE = {
  id: true,
  deviceId: true,
  userId: true,
  type: true,
  params: true,
  stepUpAt: true,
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
    hasDiagnostics: !!a.diagnosticsAt && Date.now() - a.diagnosticsAt.getTime() < DIAGNOSTICS_KEEP_MS,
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

export async function guardianActionRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  if (!ctx.env.GUARDIAN_ACTIONS_ENABLED) return;
  // loadEnv already refused a missing or invalid key; this also stops an app built another way.
  if (!ctx.env.GUARDIAN_ACTION_KEYS.length)
    throw new Error('GUARDIAN_ACTIONS_ENABLED needs GUARDIAN_ACTION_SIGNING_KEYS (or the single-key pair)');
  const signer = createActionSigner(ctx.env.GUARDIAN_ACTION_KEYS);
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);
  // The count only, never the ids.
  app.log.info(
    { allowedDevices: ctx.env.GUARDIAN_ACTIONS_DEVICES?.size ?? 'all' },
    'guardian actions enabled',
  );

  // Held polls on this instance, by device. An action created on any instance is announced over
  // Redis (CHANNELS.guardianActions) and wakes them here.
  const waiters = new Map<string, Set<() => void>>();
  let closing = false;
  // The diagnostics upload's body is the exact signed bytes (this plugin's routes only).
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) =>
    done(null, body),
  );
  ctx.bus.on(CHANNELS.guardianActions, (deviceId) => {
    for (const wake of waiters.get(deviceId) ?? []) wake();
  });
  app.addHook('preClose', async () => {
    closing = true;
    for (const set of waiters.values()) for (const wake of set) wake();
  });

  const workKey = (deviceId: string) => redisKey(ctx, 'guardian-work', deviceId);
  /** Whether a poll should ask the database for this PC's actions. */
  const mayHaveWork = async (deviceId: string): Promise<boolean> => {
    try {
      if (await ctx.redis.exists(workKey(deviceId))) return true;
      const key = redisKey(ctx, 'guardian-checked', deviceId);
      return (await ctx.redis.set(key, '1', 'PX', DATABASE_CHECK_MS, 'NX')) === 'OK';
    } catch {
      return true;
    }
  };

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
    return ctx.prisma.device.findFirst({ where: { id: id.data, userId }, omit: NO_MIRROR });
  };

  /**
   * GUARDIAN_ACTIONS_DEVICES (a controlled beta): a PC not on the list gets the answer it would get
   * with the switch off, the not-found handler's 404, before anything else is checked. Read per
   * request from the environment object (the tests change it; production sets it once).
   */
  const notListed = (deviceId: unknown) => {
    const list = ctx.env.GUARDIAN_ACTIONS_DEVICES;
    return !!list && !(typeof deviceId === 'string' && list.has(deviceId.toLowerCase()));
  };
  const hidden = (reply: FastifyReply) => {
    reply.callNotFound();
    return reply;
  };
  /** The owner's routes: the PC is the one in the path. */
  const ownerGate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (notListed((req.params as { id?: unknown }).id)) return hidden(reply);
  };
  /**
   * The Guardian's poll and result: the PC its signed payload says it is, read before the signature
   * is checked. Only a gate: a listed id still has to be proven by that PC's Guardian key; anything
   * that doesn't name a listed PC is not found.
   */
  const guardianGate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!ctx.env.GUARDIAN_ACTIONS_DEVICES) return;
    let claimed: unknown = null;
    try {
      const payload = (req.body as { payload?: unknown } | null)?.payload;
      if (typeof payload === 'string') claimed = (JSON.parse(payload) as { deviceId?: unknown })?.deviceId;
    } catch {
      /* not found, below */
    }
    if (notListed(claimed)) return hidden(reply);
  };
  /** The diagnostics upload: the PC in its header, before the (large) body is read. */
  const uploadGate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (notListed(req.headers[GUARDIAN_DEVICE_HEADER])) return hidden(reply);
  };

  // ───────────── The app (signed-in owner) ─────────────

  /** One action to queue, from either route. */
  type Queued = {
    type: string;
    params: Record<string, unknown>;
    idempotencyKey: string;
    /** G3 repairs: when the owner signed in again. */
    stepUpAt: Date | null;
    /** G3 repairs: the login session whose step-up was used (audited with each use). */
    stepUpSessionId?: string;
    audit: AuditAction;
  };

  /**
   * Queues one action for the PC's Guardian and sends the answer: a retry (same request id) gets
   * the earlier action; nothing is queued for a Guardian that can't act (revoked, off, unreachable);
   * at most GUARDIAN_ACTIONS_PER_HOUR an hour per PC and one restart-class action a minute, held
   * under a per-PC lock so two requests at once can't both pass the limits.
   */
  const enqueue = async (req: FastifyRequest, reply: FastifyReply, device: DeviceNoMirror, q: Queued) => {
    const userId = req.user!.id;
    const { type, idempotencyKey } = q;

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
      if (RESTART_CLASS.includes(type)) {
        const recent = await ctx.prisma.guardianAction.count({
          where: {
            deviceId: device.id,
            type: { in: [...RESTART_CLASS] },
            issuedAt: { gt: new Date(now.getTime() - GUARDIAN_RESTART_STOP_GAP_MS) },
          },
        });
        if (recent > 0)
          return reply.code(429).send({
            error: 'guardian_restart_rate_limited',
            message: 'One restart or stop a minute. Try again shortly.',
          });
      }
      // Before it is stored, so no poll can miss it.
      await ctx.redis.set(workKey(device.id), '1', 'PX', WORK_MARK_MS);
      try {
        action = await ctx.prisma.guardianAction.create({
          data: {
            deviceId: device.id,
            userId,
            type,
            params: q.params as Prisma.InputJsonObject,
            stepUpAt: q.stepUpAt,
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
      action: q.audit,
      targetType: 'device',
      targetId: device.id,
      // A repair records the step-up it used (when, which session) and its params (a version or a
      // state file name); never a token.
      metadata: {
        actionId: action.id,
        type,
        ...(q.stepUpAt
          ? {
              params: q.params as Prisma.InputJsonObject,
              stepUpAt: q.stepUpAt.toISOString(),
              stepUpSessionId: q.stepUpSessionId ?? null,
            }
          : {}),
      },
      ip: req.ip,
    });
    // Wakes the Guardian's held poll, on whichever instance holds it.
    await ctx.bus.publish(CHANNELS.guardianActions, device.id).catch(() => undefined);
    await changed(action);
    // Every device of the account hears of it (a stolen session acting is seen at once).
    await notify(ctx, {
      userId,
      category: 'pc_guardian',
      title: q.stepUpAt ? 'A repair was requested on your PC' : 'A remote action was requested on your PC',
      body: `${actionLabel(type)} on ${device.name}, from your account. Not you? Turn the Guardian off in the app.`,
      subtitle: device.name,
      group: `device:${device.id}`,
      link: '/devices',
      dedupeKey: `guardian-action:${action.id}`,
    }).catch((err: unknown) => req.log.warn({ err }, 'guardian action notification failed'));
    return reply.code(201).send({ action: toGuardianActionView(action) });
  };

  app.post(
    '/devices/:id/guardian/actions',
    { onRequest: ownerGate, preHandler: [trusted, user], config: limit(ctx, 20) },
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
      return enqueue(req, reply, device, {
        type: body.data.type,
        params: {},
        idempotencyKey: body.data.idempotencyKey,
        stepUpAt: null,
        audit: 'guardian.action_requested',
      });
    },
  );

  /**
   * G3: a repair (rollback, reinstall, update, reset a state file, fix the API URL, provision a
   * pinned Node runtime). Only with a step-up token this user earned in this login session within
   * the last five minutes (POST /auth/step-up), else 401 fresh_sign_in_required; a reinstall or
   * update only to a version in the signed release manifest, a runtime only to a Node version it
   * lists for the PC's platform. Then queued exactly like a G2 action, with the step-up time in
   * the row and so in the signed envelope.
   */
  app.post(
    '/devices/:id/guardian/repairs',
    { onRequest: ownerGate, preHandler: [trusted, user], config: limit(ctx, 20) },
    async (req, reply) => {
      const body = CreateGuardianRepairRequest.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      const device = await owned(req.params, req.user!.id);
      if (!device) return reply.code(404).send({ error: 'not_found' });
      const stepUpAt = await verifyStepUp(ctx, req.user!.id, req.user!.sessionId, body.data.stepUpToken);
      if (!stepUpAt)
        return reply.code(401).send({
          error: 'fresh_sign_in_required',
          message: 'Sign in again to confirm this repair.',
        });
      const { type, idempotencyKey } = body.data;
      // Only the parameters the type takes are kept (and so signed).
      let params: z.infer<typeof GuardianRepairParams> = {};
      switch (type) {
        case 'reinstall':
        case 'update': {
          const version = body.data.params.version;
          if (!version)
            return reply
              .code(400)
              .send({ error: 'version_required', message: 'Say which version to install.' });
          const release = await ctx.prisma.releaseManifestEntry.findUnique({ where: { version } });
          if (!release)
            return reply.code(409).send({
              error: 'unknown_version',
              message: `Version ${version} is not in the release manifest.`,
            });
          if (release.withdrawn)
            return reply.code(409).send({
              error: 'withdrawn_version',
              message: `Version ${version} was withdrawn; choose another one.`,
            });
          params = { version };
          break;
        }
        case 'reset-state-file': {
          const file = body.data.params.file;
          if (!file)
            return reply
              .code(400)
              .send({ error: 'file_required', message: 'Say which state file to reset.' });
          params = { file };
          break;
        }
        case 'provision-runtime': {
          // A pinned Node runtime for this PC's platform (its Guardian picks the arch it runs on).
          const node = body.data.params.node;
          if (!node)
            return reply
              .code(400)
              .send({ error: 'node_required', message: 'Say which Node version to provision.' });
          const platform = RUNTIME_PLATFORM_OF[device.platform];
          const runtimes = await ctx.prisma.runtimeManifestEntry.findMany({ where: { node, platform } });
          if (!runtimes.length)
            return reply.code(409).send({
              error: 'unknown_runtime',
              message: `Node ${node} for this PC's system is not in the release manifest.`,
            });
          if (runtimes.every((r) => r.withdrawn))
            return reply.code(409).send({
              error: 'withdrawn_runtime',
              message: `Node ${node} was withdrawn; choose another one.`,
            });
          params = { node };
          break;
        }
        case 'rollback':
        case 'fix-api-url':
          break;
      }
      return enqueue(req, reply, device, {
        type,
        params,
        idempotencyKey,
        stepUpAt,
        stepUpSessionId: req.user!.sessionId,
        audit: 'guardian.repair_requested',
      });
    },
  );

  app.get(
    '/devices/:id/guardian/actions',
    { onRequest: ownerGate, preHandler: user, config: limit(ctx, 60) },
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
    { onRequest: ownerGate, preHandler: user, config: limit(ctx, 20) },
    async (req, reply) => {
      const device = await owned(req.params, req.user!.id);
      const actionId = z.uuid().safeParse((req.params as { actionId?: unknown }).actionId);
      if (!device || !actionId.success) return reply.code(404).send({ error: 'not_found' });
      // Never older than DIAGNOSTICS_KEEP_MS, even between two runs of the retention job.
      const a = await ctx.prisma.guardianAction.findFirst({
        where: {
          id: actionId.data,
          deviceId: device.id,
          diagnosticsAt: { gte: new Date(ctx.now().getTime() - DIAGNOSTICS_KEEP_MS) },
        },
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
      const base = {
        v: 1 as const,
        actionId: a.id,
        deviceId: a.deviceId,
        requestedBy: a.userId,
        issuedAt: a.issuedAt.toISOString(),
        expiresAt: a.expiresAt.toISOString(),
        keyId: signer.keyId,
      };
      const repair = GuardianRepairType.safeParse(a.type);
      if (repair.success) {
        // A repair without its step-up is never signed (the Guardian would refuse it anyway).
        if (!a.stepUpAt) {
          const detail = 'No fresh sign-in was recorded for this repair.';
          await ctx.prisma.guardianAction.updateMany({
            where: { id: a.id },
            data: { status: 'refused', resultAt: now, detail },
          });
          await changed({ ...delivered, status: 'refused', resultAt: now, detail });
          continue;
        }
        out.push(
          signer.sign({
            ...base,
            type: repair.data,
            params: GuardianRepairParams.parse(a.params ?? {}),
            stepUpAt: a.stepUpAt.toISOString(),
          }),
        );
      } else {
        out.push(
          signer.sign({
            ...base,
            type: GuardianActionType.parse(a.type),
            params: (a.params ?? {}) as Record<string, unknown>,
          }),
        );
      }
      await changed(delivered);
    }
    return out;
  };

  app.post(
    GUARDIAN_ACTIONS_POLL_PATH,
    { ...MACHINE_HEADERS, preValidation: guardianGate, config: limit(ctx, 30), bodyLimit: 4096 },
    async (req, reply) => {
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
          const told = woken;
          woken = false;
          // Nothing is claimed for a Guardian that has gone away (it would never see it).
          if (gone) return reply.send({ actions: [] });
          const look = told || (await mayHaveWork(deviceId));
          if (gone) return reply.send({ actions: [] });
          const actions = look ? await claim(deviceId, key) : [];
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
    },
  );

  const actionIdOf = (params: unknown) => z.uuid().safeParse((params as { actionId?: unknown }).actionId);

  app.post(
    GUARDIAN_ACTIONS_RESULT_PATH(':actionId'),
    { preValidation: guardianGate, config: limit(ctx, 30), bodyLimit: 8192 },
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
    { onRequest: uploadGate, config: limit(ctx, 10), bodyLimit: DIAGNOSTICS_BODY_LIMIT },
    async (req, reply) => {
      const actionId = actionIdOf(req.params);
      if (!actionId.success) return reply.code(404).send({ error: 'not_found' });
      const r = await verifyGuardianSignedRaw(
        ctx,
        { deviceId: req.headers[GUARDIAN_DEVICE_HEADER], signature: req.headers[GUARDIAN_SIGNATURE_HEADER] },
        req.body,
        GuardianDiagnosticsPayload,
        { maxPayload: DIAGNOSTICS_BODY_LIMIT },
      );
      if (!r.ok) return reply.code(r.status).send(r.body);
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

/** Plain words for a notification. */
function actionLabel(type: string): string {
  const labels: Record<string, string> = {
    status: 'A status check',
    diagnostics: 'Diagnostics',
    restart: 'A restart',
    start: 'A start',
    stop: 'A stop',
    'stop-all': 'Stop all (with its AI sessions)',
    'repair-supervision': 'A supervision repair',
    rollback: 'A rollback',
    reinstall: 'A reinstall',
    update: 'An update',
    'reset-state-file': 'A state file reset',
    'fix-api-url': 'An API address fix',
    'provision-runtime': 'A Node runtime repair',
  };
  return labels[type] ?? 'An action';
}

/** Keeps 30 days of actions and 24 hours of diagnostics bundles. */
export async function pruneGuardianActions(ctx: AppContext): Promise<number> {
  const now = ctx.now().getTime();
  const bundles = await ctx.prisma.guardianAction.updateMany({
    where: { diagnosticsAt: { lt: new Date(now - DIAGNOSTICS_KEEP_MS) } },
    data: { diagnostics: null, diagnosticsAt: null },
  });
  const old = await ctx.prisma.guardianAction.deleteMany({
    where: { issuedAt: { lt: new Date(now - HISTORY_DAYS * 86_400_000) } },
  });
  return bundles.count + old.count;
}
