import {
  BackendToAgent,
  createEvent,
  FOLDERS_MIN_AGENT_VERSION,
  FOLDER_CREATE_MIN_AGENT_VERSION,
  FolderCreateRequest,
  folderNameProblem,
  isWithinFolder,
  PAIRING_CODE_TTL_MS,
  ClaudeUsage,
  DeviceHealth,
  ModelOption,
  AgentAccount,
  OtherAgent,
  PairDeviceRequest,
  RenameDeviceRequest,
  type DeviceDto,
  type PairingCodeResponse,
} from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateDevice } from '../auth/device-auth.js';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, type AppContext } from '../context.js';
import { NO_MIRROR, type DeviceNoMirror } from '../db/device-fields.js';
import { notifyUser, type Bus } from '../realtime/bus.js';
import { versionBelow } from '@pocket-agent/protocol';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import { publishRevocation } from '../gateway/agent-gateway.js';
import { audit } from '../lib/audit.js';
import { generatePairingCode, normalizePairingCode, randomToken, sha256 } from '../lib/crypto.js';

const MAX_ACTIVE_PAIRING_CODES = 5;
const DeviceIdParam = z.object({ id: z.uuid() });
const FolderQuery = z.object({ path: z.string().trim().min(1).max(1024) });

/** No answer from a PC that is connected: Pocket Agent there is stuck or was just stopped. */
export const PC_NO_ANSWER = 'Your PC did not answer. Check that Pocket Agent is running on it.';

const FOLDER_ERRORS: Record<string, string> = {
  project_not_allowed: 'That folder is not on this PC’s project list.',
  folder_not_found: 'That folder is no longer on your PC.',
  folder_unreadable: 'Your PC could not open that folder.',
  folder_exists: 'A folder with that name is already there.',
  invalid_name: 'That name can’t be used for a folder.',
  folder_not_created: 'Your PC could not make that folder.',
};

export function toDeviceDto(d: DeviceNoMirror): DeviceDto {
  return {
    id: d.id,
    name: d.name,
    platform: d.platform,
    agentVersion: d.agentVersion,
    status: d.revokedAt ? 'Revoked' : d.status,
    lastHeartbeatAt: d.lastHeartbeatAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    revokedAt: d.revokedAt?.toISOString() ?? null,
    remoteApprovalEnabled: d.remoteApprovalEnabled,
    projects: Array.isArray(d.projects)
      ? (d.projects as Array<{ name?: unknown; path?: unknown }>)
          .filter((p) => typeof p.name === 'string' && typeof p.path === 'string')
          .map((p) => ({ name: p.name as string, path: p.path as string }))
      : [],
    observedInstructions: d.observedInstructions,
    models: z.array(ModelOption).catch([]).parse(d.models),
    usage: ClaudeUsage.nullable()
      .catch(null)
      .parse(d.usage ?? null),
    awayMode: d.awayMode,
    health: DeviceHealth.nullable()
      .catch(null)
      .parse(d.health ?? null),
    agents: z
      .array(OtherAgent)
      .catch([])
      .parse(d.agents ?? []),
    claudeAccount: AgentAccount.nullable()
      .catch(null)
      .parse(d.claudeAccount ?? null),
  };
}

/** Browser-facing device management (session cookie). */
export async function deviceRoutes(app: FastifyInstance, ctx: AppContext & { bus: Bus }): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  app.post(
    '/devices/pairing-codes',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const userId = req.user!.id;
      const now = ctx.now();
      const active = await ctx.prisma.pairingCode.count({
        where: { userId, consumedAt: null, expiresAt: { gt: now } },
      });
      if (active >= MAX_ACTIVE_PAIRING_CODES) {
        return reply.code(429).send({
          error: 'too_many_pairing_codes',
          message: 'Too many unused pairing codes. Wait for one to expire or use it.',
        });
      }
      // Short codes repeat over time, so only a code that is live right now must be unique.
      let code = generatePairingCode();
      for (let i = 0; i < 8; i++) {
        const taken = await ctx.prisma.pairingCode.count({
          where: { codeHash: sha256(normalizePairingCode(code)!), consumedAt: null, expiresAt: { gt: now } },
        });
        if (!taken) break;
        code = generatePairingCode();
      }
      const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS);
      const row = await ctx.prisma.pairingCode.create({
        data: { userId, codeHash: sha256(normalizePairingCode(code)!), expiresAt },
      });
      await audit(ctx.prisma, {
        userId,
        actorType: 'user',
        actorId: userId,
        action: 'device.pairing_code_created',
        targetType: 'pairing_code',
        targetId: row.id,
        ip: req.ip,
      });
      const body: PairingCodeResponse = { code, expiresAt: expiresAt.toISOString() };
      return reply.code(201).send(body);
    },
  );

  app.get('/devices', { preHandler: user }, async (req) => {
    const devices = await ctx.prisma.device.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: 'desc' },
      omit: NO_MIRROR,
    });
    return { devices: devices.map(toDeviceDto) };
  });

  /** Renames a PC as the app shows it (the PC itself keeps its hostname). */
  app.patch('/devices/:id', { preHandler: [trusted, user], config: limit(ctx, 30) }, async (req, reply) => {
    const params = DeviceIdParam.safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const body = RenameDeviceRequest.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: 'invalid_request', message: 'Enter a name (up to 100 characters).' });
    const userId = req.user!.id;
    const device = await ctx.prisma.device.findFirst({
      where: { id: params.data.id, userId },
      omit: NO_MIRROR,
    });
    if (!device) return reply.code(404).send({ error: 'not_found' });
    if (device.revokedAt) return reply.code(409).send({ error: 'device_revoked' });
    if (device.name === body.data.name) return { device: toDeviceDto(device) };
    const renamed = await ctx.prisma.device.update({
      where: { id: device.id },
      data: { name: body.data.name },
      omit: NO_MIRROR,
    });
    await audit(ctx.prisma, {
      userId,
      actorType: 'user',
      actorId: userId,
      action: 'device.renamed',
      targetType: 'device',
      targetId: device.id,
      metadata: { from: device.name, to: renamed.name },
      ip: req.ip,
    });
    // The user's other screens refresh their device list.
    await notifyUser(
      ctx.bus,
      userId,
      createEvent(
        'device.status.changed',
        { status: renamed.status, lastHeartbeatAt: renamed.lastHeartbeatAt?.toISOString() ?? null },
        { deviceId: device.id },
      ),
    );
    return { device: toDeviceDto(renamed) };
  });

  app.post('/devices/:id/revoke', { preHandler: [trusted, user] }, async (req, reply) => {
    const params = DeviceIdParam.safeParse(req.params);
    // Unknown, malformed and other users' devices all look the same: 404.
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const userId = req.user!.id;
    const device = await ctx.prisma.device.findFirst({
      where: { id: params.data.id, userId },
      omit: NO_MIRROR,
    });
    if (!device) return reply.code(404).send({ error: 'not_found' });
    if (device.revokedAt) return { device: toDeviceDto(device) };
    const revoked = await revokeDevice(ctx, device, { type: 'user', id: userId }, req.ip);
    return { device: toDeviceDto(revoked) };
  });

  /**
   * The folders directly inside `path` (an allowed project, or a folder inside one) on this PC,
   * asked of the PC live. Only folder names travel; the PC checks the path against its own list.
   */
  app.get('/devices/:id/folders', { preHandler: user, config: limit(ctx, 60) }, async (req, reply) => {
    const params = DeviceIdParam.safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    const query = FolderQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_request', message: 'Which folder?' });
    const device = await ctx.prisma.device.findFirst({
      where: { id: params.data.id, userId: req.user!.id },
      omit: NO_MIRROR,
    });
    if (!device) return reply.code(404).send({ error: 'not_found' });
    const fail = (code: number, error: string, message: string) => reply.code(code).send({ error, message });
    if (device.revokedAt) return fail(409, 'device_revoked', 'This device was revoked.');
    const dto = toDeviceDto(device);
    if (!dto.projects.some((p) => isWithinFolder(query.data.path, p.path)))
      return fail(400, 'project_not_allowed', FOLDER_ERRORS.project_not_allowed!);
    if (versionBelow(device.agentVersion, FOLDERS_MIN_AGENT_VERSION))
      return fail(
        409,
        'agent_outdated',
        `Browsing folders needs Pocket Agent ${FOLDERS_MIN_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
      );
    if (!(await pcOnline(ctx, device)))
      return fail(409, 'device_offline', 'Your PC is offline. Start Pocket Agent on it.');

    const requestId = crypto.randomUUID();
    const frame = BackendToAgent.parse(
      createEvent('folder.list', { requestId, path: query.data.path }, { deviceId: device.id }),
    );
    const answer = await askPc<{
      folders: Array<{ name: string; path: string }>;
      truncated: boolean;
      error?: string;
    }>(ctx, device.id, requestId, frame);
    if (!answer) return fail(504, 'pc_no_answer', PC_NO_ANSWER);
    if (answer.error)
      return fail(
        answer.error === 'project_not_allowed' ? 400 : 404,
        answer.error,
        FOLDER_ERRORS[answer.error] ?? 'Your PC could not list that folder.',
      );
    return { path: query.data.path, folders: answer.folders, truncated: answer.truncated };
  });

  /**
   * Makes a new, empty folder `name` directly inside `path` (an allowed project, or a folder inside one)
   * on this PC, from the New chat drawer. The PC checks the place and the name again, whatever was asked.
   */
  app.post(
    '/devices/:id/folders',
    { preHandler: [trusted, user], config: limit(ctx, 20) },
    async (req, reply) => {
      const params = DeviceIdParam.safeParse(req.params);
      if (!params.success) return reply.code(404).send({ error: 'not_found' });
      const fail = (code: number, error: string, message: string) =>
        reply.code(code).send({ error, message });
      const body = FolderCreateRequest.safeParse(req.body);
      if (!body.success) return fail(400, 'invalid_request', 'Which folder, and what name?');
      const problem = folderNameProblem(body.data.name);
      if (problem) return fail(400, 'invalid_name', problem);
      const device = await ctx.prisma.device.findFirst({
        where: { id: params.data.id, userId: req.user!.id },
        omit: NO_MIRROR,
      });
      if (!device) return reply.code(404).send({ error: 'not_found' });
      if (device.revokedAt) return fail(409, 'device_revoked', 'This device was revoked.');
      if (!toDeviceDto(device).projects.some((p) => isWithinFolder(body.data.path, p.path)))
        return fail(400, 'project_not_allowed', FOLDER_ERRORS.project_not_allowed!);
      if (versionBelow(device.agentVersion, FOLDER_CREATE_MIN_AGENT_VERSION))
        return fail(
          409,
          'agent_outdated',
          `Making folders needs Pocket Agent ${FOLDER_CREATE_MIN_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
        );
      if (!(await pcOnline(ctx, device)))
        return fail(409, 'device_offline', 'Your PC is offline. Start Pocket Agent on it.');

      const requestId = crypto.randomUUID();
      const frame = BackendToAgent.parse(
        createEvent(
          'folder.create',
          { requestId, path: body.data.path, name: body.data.name.trim() },
          { deviceId: device.id },
        ),
      );
      const answer = await askPc<{ folder?: { name: string; path: string }; error?: string }>(
        ctx,
        device.id,
        requestId,
        frame,
      );
      if (!answer) return fail(504, 'pc_no_answer', PC_NO_ANSWER);
      if (answer.error || !answer.folder)
        return fail(
          answer.error === 'project_not_allowed' || answer.error === 'invalid_name' ? 400 : 409,
          answer.error ?? 'folder_not_created',
          FOLDER_ERRORS[answer.error ?? 'folder_not_created'] ?? FOLDER_ERRORS.folder_not_created!,
        );
      await audit(ctx.prisma, {
        userId: req.user!.id,
        actorType: 'user',
        actorId: req.user!.id,
        action: 'device.folder_created',
        targetType: 'device',
        targetId: device.id,
      });
      return { folder: answer.folder };
    },
  );
}

/** Endpoints called by the Local Agent (no browser cookies; device credentials or a pairing code). */
export async function agentRoutes(app: FastifyInstance, ctx: AppContext & { bus: Bus }): Promise<void> {
  app.post('/devices/pair', { config: limit(ctx, 10) }, async (req, reply) => {
    const parsed = PairDeviceRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const { code, name, platform, agentVersion } = parsed.data;
    const normalized = normalizePairingCode(code);
    const invalid = {
      error: 'invalid_or_expired_code',
      message: 'This pairing code is invalid or has expired.',
    };
    if (!normalized) return reply.code(400).send(invalid);

    const secret = randomToken();
    const result = await ctx.prisma.$transaction(async (tx) => {
      const now = ctx.now();
      const codeHash = sha256(normalized);
      // The same short code can exist from earlier (used or expired): take the live one.
      const live = await tx.pairingCode.findFirst({
        where: { codeHash, consumedAt: null, expiresAt: { gt: now } },
        select: { id: true, userId: true },
      });
      if (!live) return null;
      // Atomic single-use consumption: only one concurrent request can win.
      const consumed = await tx.pairingCode.updateMany({
        where: { id: live.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) return null;
      const { userId } = live;
      const device = await tx.device.create({
        data: { userId, name, platform, agentVersion, secretHash: sha256(secret) },
      });
      await audit(tx, {
        userId,
        actorType: 'device',
        actorId: device.id,
        action: 'device.paired',
        targetType: 'device',
        targetId: device.id,
        metadata: { name, platform, agentVersion },
        ip: req.ip,
      });
      return device;
    });
    if (!result) return reply.code(400).send(invalid);
    // The phone waiting on the pairing screen hears it at once (it only polls while not live).
    await notifyUser(
      ctx.bus,
      result.userId,
      createEvent(
        'device.status.changed',
        { status: result.status, lastHeartbeatAt: null },
        { deviceId: result.id },
      ),
    ).catch(() => undefined);
    return reply.code(201).send({ deviceId: result.id, deviceSecret: secret });
  });

  app.post('/agent/credentials/rotate', { config: limit(ctx, 5) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok)
      return reply.code(401).send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
    const secret = randomToken();
    await ctx.prisma.device.update({
      where: { id: auth.device.id },
      data: { pendingSecretHash: sha256(secret) },
      select: { id: true },
    });
    await audit(ctx.prisma, {
      userId: auth.device.userId,
      actorType: 'device',
      actorId: auth.device.id,
      action: 'device.secret_rotation_requested',
      targetType: 'device',
      targetId: auth.device.id,
      ip: req.ip,
    });
    return { deviceSecret: secret };
  });

  /**
   * The PC removes itself from its owner's account (`pocket-agent uninstall --revoke`, asked and
   * confirmed on the PC). Authenticated with the device's own credentials; does exactly what
   * revoking it in the app does. Idempotent: a device already revoked gets 401 device_revoked.
   */
  app.post('/agent/revoke', { config: limit(ctx, 5) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok)
      return reply.code(401).send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
    const device = await ctx.prisma.device.findUniqueOrThrow({ where: { id: auth.device.id }, omit: NO_MIRROR });
    await revokeDevice(ctx, device, { type: 'device', id: device.id }, req.ip);
    return reply.code(204).send();
  });

  /** Authenticating with the pending secret completes a rotation; this endpoint does only that. */
  app.post('/agent/credentials/confirm', { config: limit(ctx, 10) }, async (req, reply) => {
    const auth = await authenticateDevice(ctx, req.headers.authorization);
    if (!auth.ok)
      return reply.code(401).send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
    return reply.code(204).send();
  });
}

/**
 * Revokes a device: it can't connect or use its credentials any more, its open sessions end, the
 * live connection is dropped on every instance and the owner's apps are told. Used by the app
 * (the owner) and by the PC itself (uninstall --revoke); the audit entry says which.
 */
async function revokeDevice(
  ctx: AppContext & { bus: Bus },
  device: { id: string; userId: string },
  actor: { type: 'user' | 'device'; id: string },
  ip: string,
) {
  const revoked = await ctx.prisma.device.update({
    where: { id: device.id },
    data: { revokedAt: ctx.now(), status: 'Revoked', pendingSecretHash: null },
    omit: NO_MIRROR,
  });
  await audit(ctx.prisma, {
    userId: device.userId,
    actorType: actor.type,
    actorId: actor.id,
    action: 'device.revoked',
    targetType: 'device',
    targetId: device.id,
    ip,
  });
  // A revoked device can't report on its sessions any more: end them.
  await ctx.prisma.agentSession.updateMany({
    where: { deviceId: device.id, endedAt: null },
    data: { status: 'Stopped', endedAt: ctx.now() },
  });
  await publishRevocation(ctx, device.id);
  await notifyUser(
    ctx.bus,
    device.userId,
    createEvent('device.status.changed', { status: 'Revoked', lastHeartbeatAt: null }, { deviceId: device.id }),
  );
  return revoked;
}
