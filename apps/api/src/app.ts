import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { MAX_FRAME_BYTES } from '@pocket-agent/protocol';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { AppContext } from './context.js';
import type { Env } from './env.js';
import { agentGateway, type GatewayOptions } from './gateway/agent-gateway.js';
import { chatProjectionJob } from './jobs/chat-projection.js';
import { commandExpiryJob } from './jobs/command-expiry.js';
import { retentionJob } from './jobs/retention.js';
import { NO_PUSH, type PushSender } from './notifications/push.js';
import { offlineNotifierJob } from './notifications/triggers.js';
import { jsonResponses } from './lib/json-responses.js';
import { trafficReport } from './lib/traffic.js';
import { createBus, type Bus, type BusOptions } from './realtime/bus.js';
import { clientGateway } from './realtime/client-gateway.js';
import { approvalRoutes } from './routes/approvals.js';
import { attachmentRoutes } from './routes/attachments.js';
import { guardianRoutes } from './routes/guardian.js';
import { guardianActionRoutes } from './routes/guardian-actions.js';
import { guardianRepairRoutes } from './routes/guardian-repairs.js';
import { cloudinaryStorage, type AttachmentStorage } from './attachments/storage.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { firebaseGoogleVerifier, type GoogleVerifier } from './auth/firebase.js';
import { commandRoutes } from './routes/commands.js';
import { agentRoutes, deviceRoutes } from './routes/devices.js';
import { integrationRoutes } from './routes/integrations.js';
import { pairingAgentRoutes, pairingUserRoutes } from './routes/pairing.js';
import { healthRoutes, type HealthDeps } from './routes/health.js';
import { updatesRoutes, type UpdatesDeps } from './routes/updates.js';
import { limit } from './context.js';
import { notificationRoutes } from './routes/notifications.js';
import { sessionRoutes } from './routes/sessions.js';
import { chatHistoryRoutes } from './routes/chat-history.js';
import { subagentRoutes } from './routes/subagents.js';
import { shellRoutes } from './routes/shells.js';
import { workflowRoutes } from './workflows/routes.js';
import { workflowJobs } from './workflows/jobs.js';

export interface AppDeps {
  env: Pick<Env, 'WEB_ORIGINS' | 'NODE_ENV'> & Partial<Pick<Env, 'HTTP_COMPRESSION_ENABLED'>>;
  health: HealthDeps;
  logger?: FastifyServerOptions['logger'];
  /**
   * Database/Redis-backed features (auth, devices, agent gateway). Omitted only in unit tests that
   * exercise the HTTP shell (health, CORS, headers) without infrastructure.
   */
  ctx?: AppContext & GatewayOptions & { offlineCheckMs?: number; busOptions?: BusOptions };
  /** Over-the-air updates for the phone app (signed manifests published on GitHub). */
  updates?: UpdatesDeps;
  /** Web push sender (FCM). Defaults to none: notifications are recorded but not pushed. */
  push?: PushSender;
  /** Where attachments are stored. Defaults to Cloudinary when CLOUDINARY_URL is set, else off. */
  storage?: AttachmentStorage | null;
  /** Verifies "Sign in with Google" tokens. Defaults to Firebase Auth when FIREBASE_PROJECT_ID is set. */
  google?: GoogleVerifier | null;
  /**
   * Test-only escape hatch so functional tests from one IP aren't throttled. Refused outside
   * NODE_ENV=test; dedicated tests run with limits on.
   */
  disableRateLimits?: boolean;
}

/** Builds the Fastify app without listening, so tests can use app.inject(). */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? false,
    trustProxy: deps.env.NODE_ENV === 'production',
    bodyLimit: 1024 * 1024,
  });

  await app.register(helmet, { global: true });
  await app.register(cors, {
    origin: deps.env.WEB_ORIGINS,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });
  await app.register(cookie);
  jsonResponses(app, { compress: deps.env.HTTP_COMPRESSION_ENABLED ?? false });
  app.decorateRequest('user', null);

  if (deps.ctx?.traffic) trafficReport(app, deps.ctx.traffic);
  // The bus is made below (it needs Redis); /health asks it, once there, whether it really receives.
  let bus: Bus | undefined;
  await app.register(healthRoutes, { ...deps.health, bus: deps.health.bus ?? (() => bus?.health?.()) });
  // Without the database (unit tests of the HTTP shell) it runs unthrottled; otherwise below.
  if (deps.updates && !deps.ctx) await app.register(updatesRoutes, deps.updates);

  const ctx = deps.ctx;
  if (deps.disableRateLimits && deps.env.NODE_ENV !== 'test') {
    throw new Error('disableRateLimits is only allowed when NODE_ENV=test');
  }
  if (ctx) {
    // Per-route limits (config.rateLimit). Counters live in Redis so they hold across instances.
    // If Redis is unavailable, rate-limited routes fail closed (500) rather than run unthrottled.
    await app.register(rateLimit, {
      global: false,
      redis: ctx.redis,
      nameSpace: `${ctx.env.REDIS_KEY_PREFIX}rl:`,
      skipOnError: false,
      ...(deps.disableRateLimits ? { allowList: () => true } : {}),
      errorResponseBuilder: (_req, c) => ({
        statusCode: 429,
        error: 'rate_limited',
        message: `Too many requests. Try again in ${Math.ceil(c.ttl / 1000)}s.`,
      }),
    });
    // Public (phones ask before signing in): throttled per address.
    if (deps.updates) await app.register(updatesRoutes, { ...deps.updates, rateLimit: limit(ctx, 30) });
    const google =
      deps.google !== undefined
        ? deps.google
        : ctx.env.FIREBASE_PROJECT_ID
          ? firebaseGoogleVerifier(ctx.env.FIREBASE_PROJECT_ID)
          : null;
    const storage =
      deps.storage !== undefined
        ? deps.storage
        : ctx.env.CLOUDINARY_URL
          ? cloudinaryStorage(ctx.env.CLOUDINARY_URL)
          : null;
    bus = createBus(ctx, app.log, ctx.busOptions);
    const services = { ...ctx, bus, push: deps.push ?? NO_PUSH, google };
    app.addHook('onClose', async () => services.bus.close());
    await app.register(websocket, {
      options: {
        maxPayload: MAX_FRAME_BYTES,
        // Frames repeat each other's names and ids: about a third of the size with a shared context.
        ...(ctx.env.WS_COMPRESSION_ENABLED
          ? { perMessageDeflate: { threshold: 100, zlibDeflateOptions: { level: 5 } } }
          : {}),
      },
    });
    await app.register(authRoutes, services);
    await app.register(adminRoutes, services);
    await app.register(deviceRoutes, services);
    await app.register(integrationRoutes, services);
    await app.register(agentRoutes, services);
    await app.register(pairingAgentRoutes, services);
    await app.register(pairingUserRoutes, services);
    await app.register(sessionRoutes, services);
    await app.register(chatHistoryRoutes, services);
    await app.register(subagentRoutes, services);
    await app.register(shellRoutes, services);
    await app.register(guardianRoutes, services);
    await app.register(guardianActionRoutes, services);
    await app.register(guardianRepairRoutes, services);
    await app.register(workflowRoutes, services);
    await app.register(workflowJobs, services);
    await app.register(agentGateway, services);
    await app.register(clientGateway, services);
    await app.register(retentionJob, services);
    await app.register(chatProjectionJob, services);
    await app.register(commandRoutes, services);
    await app.register(approvalRoutes, services);
    await app.register(commandExpiryJob, services);
    await app.register(notificationRoutes, services);
    await app.register(attachmentRoutes, { ...ctx, storage });
    await app.register(offlineNotifierJob, services);
  }

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }));
  app.setErrorHandler((err: unknown, req, reply) => {
    const e = (typeof err === 'object' && err !== null ? err : {}) as {
      statusCode?: number;
      code?: string;
      error?: string;
      message?: string;
    };
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    if (status === 429) return reply.code(429).send({ error: 'rate_limited', message: e.message });
    // Never leak internals (stack traces, SQL) to clients.
    return reply.code(status).send({ error: status >= 500 ? 'internal_error' : (e.code ?? 'bad_request') });
  });

  return app;
}
