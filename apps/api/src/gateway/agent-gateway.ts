import {
  INTEGRATIONS_AGENT_VERSION,
  INTEGRATIONS_FEATURE,
  INTEGRATIONS_V2_AGENT_VERSION,
  INTEGRATIONS_V2_FEATURE,
  INTEGRATIONS_V3_AGENT_VERSION,
  INTEGRATIONS_V3_FEATURE,
  INTEGRATIONS_V4_AGENT_VERSION,
  INTEGRATIONS_V4_FEATURE,
  CHAT_GRANTS_FEATURE,
  CONNECT_REQUESTS_AGENT_VERSION,
  CONNECT_REQUESTS_FEATURE,
  DRAFTS_AGENT_VERSION,
  REPLY_DRAFTS_FEATURE,
  GRANTS_AGENT_VERSION,
  WORKFLOWS_AGENT_VERSION,
  WORKFLOWS_FEATURE,
  versionBelow,
  AgentToBackend,
  BackendToAgent,
  BackendToWeb,
  createEvent,
  OFFLINE_AFTER_MS,
  WS_CLOSE,
} from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { authenticateDevice } from '../auth/device-auth.js';
import { redisKey, type AppContext } from '../context.js';
import type { DeviceNoReports } from '../db/device-fields.js';
import { Prisma, type Device } from '../generated/prisma/client.js';
import { applyDecisionAck, resendDecisions } from '../approvals/service.js';
import { applyCommandAck, failTurnsOfPreJournalRuntime, resendPending } from '../commands/service.js';
import { pcAnswered } from '../devices/ask-pc.js';
import {
  beat,
  forgetBeat,
  known,
  OWNER_TTL_MS,
  ownerKey,
  presenceKey,
  releaseOwner,
  takeStale,
} from '../devices/presence.js';
import { integrationAnswerId, storeIcon, storeSnapshot } from '../integrations/service.js';
import type { PushSender } from '../notifications/push.js';
import { dueAt } from '../jobs/due.js';
import { notifyFromEvents, OFFLINE_NOTIFY_AFTER_MS } from '../notifications/triggers.js';
import { CHANNELS, notifyUser, type Bus } from '../realtime/bus.js';
import {
  ingestSessionEvents,
  InvalidAgentEvent,
  isSessionEvent,
  markDeviceSessionsDisconnected,
  savesTogether,
} from '../sessions/ingest.js';
import { scrubPreview } from '../lib/privacy.js';
import { handleWorkflowEvent, onConnect as workflowsOnConnect } from '../workflows/gateway.js';

/** Invalid frames tolerated per connection before it is closed. */
const MAX_INVALID_FRAMES = 10;
const PING_INTERVAL_MS = 15_000;
const SWEEP_INTERVAL_MS = 15_000;
/** Every this many sweeps the database is checked too, for PCs Redis knows nothing about. */
const DATABASE_SWEEP_EVERY = 8;
/** A PC Redis knows nothing about is offline after this many sweeps in a row. */
const SUSPECT_SWEEPS = 4;
/** A connected PC's heartbeats reach the database this often (Redis has every one). */
const BEAT_PERSIST_MS = 2 * 60_000;
/**
 * A new connection's heartbeats all reach the database for this long: during a deploy the instance
 * being replaced may still be sweeping by what the database says.
 */
const BEAT_SETTLE_MS = 2 * 60_000;
/**
 * Events a PC sends in one go (a reply and the status after it, tool calls made together) arrive
 * within a few milliseconds: this wait lets them be saved as one.
 */
const GATHER_MS = 10;
/** Saved as one, at most. */
const TOGETHER_MAX = 50;
/** On shutdown, how long a PC gets to answer the close frame before its socket is cut. */
const CLOSE_WAIT_MS = 2_000;
/** Reply drafts closer together than this (per chat) are dropped; the PC sends a few a second. */
const DRAFT_MIN_GAP_MS = 100;

/** Tells every API instance to drop the device's live connection. */
export async function publishRevocation(ctx: AppContext, deviceId: string): Promise<void> {
  await ctx.redis.publish(redisKey(ctx, CHANNELS.deviceRevoked), deviceId);
  // Should the message be missed, its next heartbeat asks the database and finds it revoked.
  await forgetBeat(ctx, deviceId);
}

/** JSON with object keys sorted (Postgres stores jsonb with its own key order), to compare a value with what is stored. */
export function canonical(v: unknown): string {
  return (
    JSON.stringify(v, (_k, x: unknown) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
          )
        : x,
    ) ?? 'undefined'
  );
}

export interface GatewayOptions {
  pingIntervalMs?: number;
  sweepIntervalMs?: number;
  beatSettleMs?: number;
}

export type GatewayServices = AppContext & GatewayOptions & { bus: Bus; push: PushSender };

/**
 * `/ws/agent`: the only way a Local Agent talks to the backend in real time.
 * The PC always dials out; credentials are checked before the WebSocket upgrade.
 */
/** A heartbeat frame, recognised without a full parse (it is validated in full when handled). */
function isHeartbeat(raw: Buffer): boolean {
  if (raw.length > 2048 || !raw.includes('"device.heartbeat"')) return false;
  try {
    return (JSON.parse(raw.toString('utf8')) as { eventType?: unknown }).eventType === 'device.heartbeat';
  } catch {
    return false;
  }
}

export async function agentGateway(app: FastifyInstance, ctx: GatewayServices): Promise<void> {
  const instanceId = randomUUID();
  const sockets = new Map<string, WebSocket>();
  const authed = new WeakMap<FastifyRequest, DeviceNoReports>();
  // Writes started by closing sockets; shutdown waits for them before the DB and Redis go away.
  const pending = new Set<Promise<void>>();
  const track = (work: Promise<unknown>) => {
    const p: Promise<void> = work
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  };

  const send = (socket: WebSocket, msg: unknown) => {
    // Outgoing messages are validated too, so a server bug can't emit an off-contract frame.
    const parsed = BackendToAgent.parse(msg);
    const frame = JSON.stringify(parsed);
    socket.send(frame);
    ctx.traffic?.add(`ws pc ${parsed.eventType}`, Buffer.byteLength(frame));
  };

  const closeRevoked = (socket: WebSocket) => {
    try {
      send(socket, createEvent('device.revoke', { reason: 'Device was revoked by its owner' }));
    } finally {
      socket.close(WS_CLOSE.REVOKED, 'device revoked');
    }
  };

  const deviceChanged = async (deviceId: string) => {
    const d = await ctx.prisma.device.findUnique({
      where: { id: deviceId },
      select: { userId: true, status: true, lastHeartbeatAt: true, revokedAt: true },
    });
    if (!d) return;
    await notifyUser(
      ctx.bus,
      d.userId,
      createEvent(
        'device.status.changed',
        {
          status: d.revokedAt ? 'Revoked' : d.status,
          lastHeartbeatAt: d.lastHeartbeatAt?.toISOString() ?? null,
        },
        { deviceId },
      ),
    );
  };

  const goOffline = async (deviceId: string) => {
    dueAt(ctx, 'offline-notice', new Date(ctx.now().getTime() + OFFLINE_NOTIFY_AFTER_MS));
    await markDeviceSessionsDisconnected(ctx, deviceId);
    await deviceChanged(deviceId);
  };

  // Commands are created on any instance; the one holding the device's socket delivers them.
  ctx.bus.on(CHANNELS.agentCommands, (raw) => {
    const { deviceId, frame } = JSON.parse(raw) as { deviceId: string; frame: unknown };
    const socket = sockets.get(deviceId);
    if (socket) send(socket, frame);
  });

  ctx.bus.on(CHANNELS.deviceRevoked, (deviceId) => {
    const socket = sockets.get(deviceId);
    if (socket) closeRevoked(socket);
  });

  // The bus was lost and is back: frames published meanwhile never reached this instance's PCs.
  // Send them what a reconnect would: their unexpired Pending commands and unconfirmed decisions.
  // A PC ignores a command id it already took, so nothing runs twice.
  ctx.bus.onRecovered?.(() => {
    for (const deviceId of sockets.keys()) {
      void resendPending(ctx, deviceId).catch((err: unknown) => app.log.warn({ err }, 'resend failed'));
      void resendDecisions(ctx, deviceId).catch((err: unknown) => app.log.warn({ err }, 'decision resend failed'));
    }
  });

  /** Offline, unless it was heard from after `lastBeat`. */
  const sweepOne = async (id: string, lastBeat: Date) => {
    const r = await ctx.prisma.device.updateMany({
      where: { id, status: 'Online', lastHeartbeatAt: { lte: lastBeat } },
      data: { status: 'Offline', lastHeartbeatAt: lastBeat },
    });
    if (r.count) await goOffline(id);
  };

  // Marks devices Offline when their heartbeats stop (covers crashed API instances too).
  let sweeps = 0;
  /** Stale in the database and unknown to Redis, and in how many sweeps in a row. */
  let suspects = new Map<string, number>();
  const sweep = async () => {
    const cutoff = new Date(ctx.now().getTime() - OFFLINE_AFTER_MS);
    let redisUp = true;
    try {
      for (const { id, lastBeat } of await takeStale(ctx, cutoff)) await sweepOne(id, lastBeat);
    } catch (err) {
      redisUp = false;
      app.log.warn({ err }, 'offline sweep failed, trying by the database');
    }
    if (redisUp && sweeps++ % DATABASE_SWEEP_EVERY && !suspects.size) return;
    // By the database: a PC Redis lost, or one taken out above by an instance that then died.
    // While Redis is down every heartbeat is written, but the last write before may be this old.
    const before = redisUp ? cutoff : new Date(cutoff.getTime() - BEAT_PERSIST_MS);
    const stale = await ctx.prisma.device.findMany({
      where: { status: 'Online', lastHeartbeatAt: { lt: before } },
      select: { id: true, lastHeartbeatAt: true },
    });
    const beating = redisUp
      ? await known(
          ctx,
          stale.map((d) => d.id),
        )
      : new Set<string>();
    const missing = stale.filter((d) => !beating.has(d.id));
    // Redis may only just have been emptied: a live PC is back in it within a heartbeat or two.
    suspects = new Map(redisUp ? missing.map((d) => [d.id, (suspects.get(d.id) ?? 0) + 1]) : []);
    for (const d of missing) {
      if (redisUp && suspects.get(d.id)! < SUSPECT_SWEEPS) continue;
      suspects.delete(d.id);
      await sweepOne(d.id, d.lastHeartbeatAt!);
    }
  };
  const sweeper = setInterval(() => {
    void sweep().catch((err: unknown) => app.log.warn({ err }, 'offline sweep failed'));
  }, ctx.sweepIntervalMs ?? SWEEP_INTERVAL_MS);

  app.addHook('onClose', async () => {
    clearInterval(sweeper);
    await Promise.all(
      [...sockets.values()].map(
        (s) =>
          new Promise<void>((resolve) => {
            s.once('close', () => resolve());
            s.close(WS_CLOSE.GOING_AWAY, 'server shutting down');
            setTimeout(() => s.terminate(), CLOSE_WAIT_MS).unref();
          }),
      ),
    );
    await Promise.allSettled([...pending]);
  });

  app.get(
    '/ws/agent',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const auth = await authenticateDevice(ctx, req.headers.authorization);
        if (!auth.ok) {
          return reply
            .code(401)
            .send({ error: auth.reason === 'revoked' ? 'device_revoked' : 'unauthorized' });
        }
        authed.set(req, auth.device);
      },
    },
    (socket, req) => {
      const device = authed.get(req)!;
      // The version this PC ran on its previous connection (read at sign-in, before this one
      // records its own), and when this connection opened: see failTurnsOfPreJournalRuntime.
      const previousAgentVersion = device.agentVersion;
      const openedAt = ctx.now();
      let interruptedChecked = false;
      const connId = randomUUID();
      const log = app.log.child({ deviceId: device.id, connId });

      const previous = sockets.get(device.id);
      if (previous) previous.close(WS_CLOSE.REPLACED, 'replaced by a newer connection');
      sockets.set(device.id, socket);
      // This is now the device's connection, whichever instance held the previous one.
      const owned = ctx.redis
        .set(ownerKey(ctx, device.id), connId, 'PX', OWNER_TTL_MS)
        .catch(() => undefined);
      const settledAt = ctx.now().getTime() + (ctx.beatSettleMs ?? BEAT_SETTLE_MS);
      /** When a heartbeat last reached the database (0: the next one must). */
      let persistedAt = 0;
      let lastBeat: Date | undefined;

      /**
       * Online + presence. A device found Offline (the sweeper, or a stale connection's close, got
       * there first) is announced again: the apps only refetch on such events while they are live.
       */
      const writeOnline = async (
        data: { agentVersion?: string; platform?: Device['platform'] },
        announce: boolean,
      ) => {
        await owned;
        const now = ctx.now();
        const isNew = await beat(ctx, device.id, instanceId, now).catch(() => true); // Redis is down
        lastBeat = now;
        if (isNew) persistedAt = 0;
        const t = now.getTime();
        if (!Object.keys(data).length && t >= settledAt && t - persistedAt < BEAT_PERSIST_MS) return true;
        const revived = await ctx.prisma.device.updateMany({
          where: { id: device.id, revokedAt: null, status: 'Offline' },
          data: { ...data, status: 'Online', lastHeartbeatAt: now },
        });
        const r = revived.count
          ? revived
          : await ctx.prisma.device.updateMany({
              where: { id: device.id, revokedAt: null },
              data: { ...data, status: 'Online', lastHeartbeatAt: now },
            });
        if (r.count === 0) {
          // Revoked in the meantime.
          await ctx.redis.del(presenceKey(ctx, device.id)).catch(() => undefined);
          await forgetBeat(ctx, device.id).catch(() => undefined);
          return false;
        }
        persistedAt = t;
        if (revived.count && announce) {
          log.info('device back online');
          void deviceChanged(device.id);
        }
        return true;
      };

      /** Set when the connection closes: from then on nothing here says that the PC is online. */
      let gone = false;
      const touching = new Set<Promise<boolean>>();
      const touch = async (data: Parameters<typeof writeOnline>[0] = {}, announce = true) => {
        if (gone) return true;
        const writing = writeOnline(data, announce);
        touching.add(writing);
        return writing.finally(() => touching.delete(writing));
      };

      let alive = true;
      socket.on('pong', () => (alive = true));
      const pinger = setInterval(() => {
        if (!alive) return socket.terminate(); // half-open connection
        alive = false;
        socket.ping();
      }, ctx.pingIntervalMs ?? PING_INTERVAL_MS);

      let invalid = 0;
      const reject = (why: string) => {
        invalid++;
        log.warn({ why, invalid }, 'invalid frame from agent');
        if (invalid > MAX_INVALID_FRAMES) socket.close(WS_CLOSE.POLICY_VIOLATION, 'too many invalid frames');
      };
      const ack = (eventId: string) => send(socket, createEvent('ack', { ackEventId: eventId }));
      // Reply drafts: each chat's id here (external → ours) and when its last draft went out.
      const draftSessions = new Map<string, string>();
      const draftSent = new Map<string, number>();

      /** The frame's message, or why it isn't one. */
      const parse = (raw: Buffer, isBinary: boolean): AgentToBackend | string => {
        if (isBinary) return 'binary frame';
        let json: unknown;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          return 'not json';
        }
        const parsed = AgentToBackend.safeParse(json);
        if (!parsed.success) return 'schema';
        const msg = parsed.data;
        return msg.deviceId && msg.deviceId !== device.id ? 'deviceId mismatch' : msg;
      };

      /** After events were stored: confirm each, in order, then tell the apps. */
      const stored = async (events: AgentToBackend[], notifications: BackendToWeb[]) => {
        for (const e of events) ack(e.eventId);
        for (const n of notifications) await notifyUser(ctx.bus, device.userId, n);
        // Notifications/push never hold up the agent link.
        void notifyFromEvents(ctx, notifications).catch((err: unknown) =>
          app.log.warn({ err }, 'notification trigger failed'),
        );
      };

      const handle = async (msg: AgentToBackend | string) => {
        if (typeof msg === 'string') return reject(msg);

        if (msg.eventType === 'device.connected' || msg.eventType === 'device.heartbeat') {
          const fields =
            msg.eventType === 'device.connected'
              ? { agentVersion: msg.payload.agentVersion, platform: msg.payload.platform }
              : {};
          // device.connected announces itself below; a heartbeat announces a revival.
          if (!(await touch(fields, msg.eventType === 'device.heartbeat'))) return closeRevoked(socket);
          if (msg.eventType === 'device.connected') {
            if (!interruptedChecked) {
              interruptedChecked = true;
              // Before anything is sent to this runtime (so nothing it starts now is touched).
              await failTurnsOfPreJournalRuntime(ctx, device, previousAgentVersion, openedAt, msg.payload.agentVersion).catch((e) =>
                log.warn({ err: e }, 'could not close turns left by an older runtime'),
              );
            }
            void deviceChanged(device.id);
            // PCs that can be managed from the app learn that this server can (Milestone 4).
            if (!versionBelow(msg.payload.agentVersion, INTEGRATIONS_AGENT_VERSION)) {
              // 3.2.0+ also learn about Milestone 6 (sign-in, icon uploads); older PCs never get v2.
              const v2 = !versionBelow(msg.payload.agentVersion, INTEGRATIONS_V2_AGENT_VERSION);
              // 3.4.0+ learn about Milestone 7 (several accounts per provider); no released PC is 3.4.0 yet.
              const v3 = !versionBelow(msg.payload.agentVersion, INTEGRATIONS_V3_AGENT_VERSION);
              send(
                socket,
                createEvent('server.features', {
                  features: [
                    INTEGRATIONS_FEATURE,
                    ...(v2 ? [INTEGRATIONS_V2_FEATURE] : []),
                    ...(v3 ? [INTEGRATIONS_V3_FEATURE] : []),
                    // 3.6.0+ learn about Milestone 8 (registry connectors, conversion).
                    ...(!versionBelow(msg.payload.agentVersion, INTEGRATIONS_V4_AGENT_VERSION)
                      ? [INTEGRATIONS_V4_FEATURE]
                      : []),
                    // 3.4.0+ report a chat's MCP chat approvals (agent.grants.updated).
                    ...(!versionBelow(msg.payload.agentVersion, GRANTS_AGENT_VERSION)
                      ? [CHAT_GRANTS_FEATURE]
                      : []),
                    // 3.9.0+ stream replies as they are written (agent.output.draft, relayed only).
                    ...(!versionBelow(msg.payload.agentVersion, DRAFTS_AGENT_VERSION)
                      ? [REPLY_DRAFTS_FEATURE]
                      : []),
                    // 3.12.0+ ask to connect a service from a chat (agent.connector.*, connector.answer).
                    ...(!versionBelow(msg.payload.agentVersion, CONNECT_REQUESTS_AGENT_VERSION)
                      ? [CONNECT_REQUESTS_FEATURE]
                      : []),
                    // Workflow scheduler (docs/workflow-scheduler-plan.md): sync, drafts, run approvals.
                    ...(!versionBelow(msg.payload.agentVersion, WORKFLOWS_AGENT_VERSION)
                      ? [WORKFLOWS_FEATURE]
                      : []),
                  ],
                }),
              );
            }
            // Workflows: where the cloud copy stands, then any drafts waiting for this PC.
            void workflowsOnConnect(ctx, { id: device.id, agentVersion: msg.payload.agentVersion }, (frame) =>
              send(socket, frame),
            ).catch((err: unknown) => log.warn({ err }, 'workflow connect failed'));
          }
          return ack(msg.eventId);
        }

        if (msg.eventType.startsWith('workflow.')) {
          // Logged without any approval preview the frame carried (as for session approvals below).
          const handled = await handleWorkflowEvent(
            ctx,
            device,
            msg,
            (frame) => send(socket, frame),
            log,
          ).catch((err: unknown) => {
            throw scrubPreview(err, msg.eventType === 'workflow.ask' ? msg.payload.preview : undefined);
          });
          // Run approvals and notifications go through the PC's outbox: acknowledged once stored.
          if (
            handled &&
            ['workflow.ask', 'workflow.ask.ack', 'workflow.ask.closed', 'workflow.notify'].includes(
              msg.eventType,
            )
          )
            ack(msg.eventId);
          return;
        }

        if (isSessionEvent(msg)) {
          try {
            await stored([msg], await ingestSessionEvents(ctx, device, [msg]));
          } catch (err) {
            if (err instanceof InvalidAgentEvent) return reject(err.message);
            if (
              err instanceof Prisma.PrismaClientKnownRequestError &&
              err.code === 'P2002' &&
              (await ctx.prisma.agentEvent.findFirst({
                where: { eventId: msg.eventId, deviceId: device.id },
                select: { id: true },
              }))
            ) {
              return ack(msg.eventId); // only acknowledge a concurrent replay that actually committed
            }
            // Not acked → the agent resends after reconnecting. Logged without any email preview
            // the frame carried (a database error can quote what it was writing).
            throw scrubPreview(
              err,
              msg.eventType === 'agent.permission.requested' ? msg.payload.preview : undefined,
            );
          }
          return;
        }

        if (msg.eventType === 'command.ack') {
          await applyCommandAck(ctx, device, msg.payload);
          return ack(msg.eventId);
        }

        if (msg.eventType === 'device.settings') {
          const all = {
            projects: msg.payload.projects,
            models: msg.payload.models,
            // Only sent by PCs that can read it; an older agent leaves the stored value alone.
            ...(msg.payload.usage !== undefined ? { usage: msg.payload.usage ?? null } : {}),
            ...(msg.payload.health ? { health: msg.payload.health } : {}),
            // Only PCs from 2.5.0 report other agents; an older one leaves the stored value alone.
            ...(msg.payload.agents ? { agents: msg.payload.agents } : {}),
            // PCs from 2.14.0 say which account Claude Code uses; older ones leave it alone.
            ...(msg.payload.claudeAccount !== undefined
              ? { claudeAccount: msg.payload.claudeAccount ?? null }
              : {}),
            observedInstructions: msg.payload.observedInstructions,
            remoteApprovalEnabled: msg.payload.remoteApproval,
          };
          // What the PC left out stays as stored (and isn't compared).
          const data = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
          // A PC resends its settings from several loops, mostly unchanged: only a real change is written and
          // announced (every open app refetches the PC list on the announcement).
          const stored = await ctx.prisma.device.findUnique({
            where: { id: device.id },
            select: Object.fromEntries(Object.keys(data).map((k) => [k, true])) as Record<string, true>,
          });
          const changed =
            !stored ||
            Object.entries(data).some(
              ([k, v]) => canonical(v) !== canonical((stored as Record<string, unknown>)[k]),
            );
          if (changed) {
            await ctx.prisma.device.updateMany({
              where: { id: device.id, revokedAt: null },
              data: data as Prisma.DeviceUpdateManyMutationInput,
            });
            void deviceChanged(device.id);
          }
          if (msg.payload.focus)
            await notifyUser(
              ctx.bus,
              device.userId,
              createEvent(
                'device.workspace.focus',
                { path: msg.payload.focus.path },
                { deviceId: device.id },
              ),
            );
          return ack(msg.eventId);
        }

        if (msg.eventType === 'integrations.snapshot') {
          await storeSnapshot(ctx, device, msg.payload);
          return;
        }
        if (msg.eventType === 'integration.icon') {
          // The stored version is the one this PC reported on connect (the row is reloaded for it).
          const fresh = await ctx.prisma.device.findUnique({
            where: { id: device.id },
            select: { id: true, agentVersion: true, revokedAt: true },
          });
          if (fresh && !fresh.revokedAt) await storeIcon(ctx, fresh, msg.payload);
          return;
        }
        if (msg.eventType === 'integration.result') {
          // Namespaced by this device: no other PC can answer a request sent to this one.
          await pcAnswered(ctx, integrationAnswerId(device.id, msg.payload.requestId), msg.payload);
          return;
        }

        if (msg.eventType === 'agent.output.draft') {
          // The reply being written: relayed to the user's apps as it comes, never stored. The
          // final agent.output (stored, through the session path above) replaces it.
          const external = msg.sessionId;
          if (!external) return reject('agent.output.draft requires sessionId');
          const now = Date.now();
          // The PC sends a few a second; anything faster is dropped (a clear always goes through).
          if (msg.payload.text && now - (draftSent.get(external) ?? 0) < DRAFT_MIN_GAP_MS) return;
          let sessionId = draftSessions.get(external);
          if (!sessionId) {
            const row = await ctx.prisma.agentSession.findUnique({
              where: { deviceId_externalSessionId: { deviceId: device.id, externalSessionId: external } },
              select: { id: true },
            });
            if (!row) return; // its start hasn't arrived yet: the next draft will do
            sessionId = row.id;
            if (draftSessions.size > 500) draftSessions.clear();
            draftSessions.set(external, sessionId);
          }
          if (draftSent.size > 500) draftSent.clear();
          draftSent.set(external, now);
          await notifyUser(
            ctx.bus,
            device.userId,
            createEvent('agent.output.draft', { text: msg.payload.text }, { sessionId, deviceId: device.id }),
          );
          return;
        }

        if (msg.eventType === 'shell.updated' || msg.eventType === 'shell.output') {
          if (!msg.payload.owner) return;
          // Live shells: relayed to the user's apps as they come, never stored.
          await notifyUser(
            ctx.bus,
            device.userId,
            BackendToWeb.parse(
              createEvent(
                msg.eventType,
                { ...msg.payload, sessionId: msg.payload.owner.sessionId, deviceId: device.id },
                { deviceId: device.id },
              ),
            ),
          );
          return;
        }

        if (
          msg.eventType === 'folder.listed' ||
          msg.eventType === 'folder.created' ||
          msg.eventType === 'agents.read.result' ||
          msg.eventType === 'command.withdrawn' ||
          msg.eventType === 'shell.read.result' ||
          msg.eventType === 'shell.stopped'
        ) {
          // An answer to something the app asked; the request may be waiting on another instance.
          const { requestId, ...answer } = msg.payload;
          await pcAnswered(ctx, requestId, answer);
          return;
        }

        if (msg.eventType === 'approval.decision.ack') {
          await applyDecisionAck(ctx, device, msg.payload);
          return ack(msg.eventId);
        }
      };

      const canGather = (msg: AgentToBackend | string | undefined) =>
        typeof msg === 'object' && isSessionEvent(msg) && savesTogether(msg) ? msg : undefined;

      // Process frames strictly in order, except heartbeats: a slow frame ahead of them must not
      // delay them past OFFLINE_AFTER_MS (the sweeper would mark a live device offline).
      const queue: Array<AgentToBackend | string> = [];
      let working: Promise<void> | undefined;
      const work = async () => {
        if (canGather(queue[0])) await new Promise((r) => setTimeout(r, GATHER_MS));
        for (let msg = queue.shift(); msg !== undefined; msg = queue.shift()) {
          const first = canGather(msg);
          const together = first ? [first] : [];
          // Whatever else of the same chat is waiting right behind it, up to anything else.
          while (first && together.length < TOGETHER_MAX) {
            const next = canGather(queue[0]);
            if (next?.sessionId !== first.sessionId) break;
            together.push(next!);
            queue.shift();
          }
          if (together.length > 1) {
            const saved = await ingestSessionEvents(ctx, device, together).catch((err: unknown) => {
              // One of them was stored before (a resend), or is refused: none was saved. One by one.
              log.debug({ code: (err as { code?: unknown })?.code }, 'events not saved together');
              return undefined;
            });
            if (saved) {
              await stored(together, saved).catch((err: unknown) =>
                log.error({ err }, 'frame handling failed'),
              );
              continue;
            }
          }
          for (const one of together.length ? together : [msg])
            await handle(one).catch((err: unknown) => log.error({ err }, 'frame handling failed'));
        }
      };
      socket.on('message', (data, isBinary) => {
        // A heartbeat never waits behind queued events: a PC uploading a long backlog would look
        // offline. (Exact check: an event can quote the word. `handle` still validates it.)
        const frame = data as Buffer;
        if (!isBinary && isHeartbeat(frame)) {
          track(
            handle(parse(frame, isBinary)).catch((err: unknown) =>
              log.error({ err }, 'heartbeat handling failed'),
            ),
          );
          return;
        }
        queue.push(parse(frame, isBinary));
        working ??= work()
          .catch((err: unknown) => log.error({ err }, 'frame handling failed'))
          .finally(() => (working = undefined));
      });

      socket.on('close', (code) => {
        gone = true;
        clearInterval(pinger);
        track(working ?? Promise.resolve()); // frames still being handled
        if (sockets.get(device.id) !== socket) return; // replaced: the new socket owns presence
        sockets.delete(device.id);
        const closedAt = ctx.now();
        log.info({ code }, 'agent disconnected');
        track(
          (async () => {
            // An "online" still being written would otherwise land after the "offline", and stay.
            await Promise.allSettled([...touching]);
            // Only the device's newest connection (on any instance) marks it offline: a stale one
            // closing late (a half-open socket, a deploy's old instance) must not.
            const mine = await releaseOwner(ctx, device.id, connId).catch(() => true);
            if (!mine) return log.info('a newer connection owns this device; presence kept');
            // Not if a heartbeat arrived since (the PC reconnected meanwhile).
            const r = await ctx.prisma.device.updateMany({
              where: { id: device.id, revokedAt: null, lastHeartbeatAt: { lte: closedAt } },
              // Its last heartbeat may not have reached the database.
              data: { status: 'Offline', ...(lastBeat ? { lastHeartbeatAt: lastBeat } : {}) },
            });
            if (r.count) await goOffline(device.id);
          })(),
        );
      });

      log.info('agent connected');
      void touch().then(async (ok) => {
        if (!ok) return closeRevoked(socket);
        await deviceChanged(device.id);
        // Tell the PC whether its user is away (decides where permission requests go).
        const d = await ctx.prisma.device.findUnique({
          where: { id: device.id },
          select: { awayMode: true },
        });
        send(
          socket,
          createEvent('config.update', { awayMode: d?.awayMode ?? false }, { deviceId: device.id }),
        );
        await resendPending(ctx, device.id).catch((err: unknown) => log.warn({ err }, 'resend failed'));
        // Approval decisions it took but never confirmed (it restarted right after).
        await resendDecisions(ctx, device.id).catch((err: unknown) =>
          log.warn({ err }, 'decision resend failed'),
        );
      });
    },
  );
}
