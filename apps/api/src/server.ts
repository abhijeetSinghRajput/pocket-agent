import { createRequire } from 'node:module';
import { buildApp } from './app.js';
import { EnvError, loadEnv } from './env.js';
import { ensureIndexes } from './db/indexes.js';
import { createPrisma, createRedis, pingDatabase } from './infra.js';
import { createFcmSender } from './notifications/push.js';
import { Traffic } from './lib/traffic.js';
import { LOG_REDACT_PATHS, LOG_SERIALIZERS } from './lib/privacy.js';

/** Hard limit on a graceful shutdown. */
const SHUTDOWN_DEADLINE_MS = 10_000;
/** Render asks /health every few seconds; the database is asked at most this often while it is up. */
const DATABASE_FRESH_MS = 30_000;

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

async function main(): Promise<void> {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    if (err instanceof EnvError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const traffic = env.TRAFFIC_REPORT_ENABLED ? new Traffic() : undefined;
  const prisma = createPrisma(env.DATABASE_URL, traffic && ((text) => traffic.query(text)));
  // Partial unique indexes prisma db push cannot create (idempotent). Without them some uniqueness
  // rules would not hold, so the API does not start if this fails.
  await ensureIndexes(prisma);
  const redis = createRedis(env.REDIS_URL);
  redis.on('error', () => {
    /* surfaced via /health; ioredis keeps reconnecting */
  });
  redis.connect().catch(() => undefined);

  const app = await buildApp({
    env,
    updates: { base: env.OTA_MANIFEST_BASE },
    logger: {
      level: env.LOG_LEVEL,
      // Secrets in headers, and integration previews (email content) anywhere in a logged object.
      redact: LOG_REDACT_PATHS,
      serializers: LOG_SERIALIZERS,
      ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
    },
    health: {
      version,
      ...(process.env.RENDER_GIT_COMMIT ? { commit: process.env.RENDER_GIT_COMMIT } : {}),
      databaseFreshMs: DATABASE_FRESH_MS,
      probes: {
        database: () => pingDatabase(prisma),
        redis: () => redis.ping(),
      },
    },
    ctx: { env, prisma, redis, now: () => new Date(), ...(traffic ? { traffic } : {}) },
    push: createFcmSender(env.FCM_SERVICE_ACCOUNT_FILE, (m) => console.warn(m)),
  });
  if (!env.FCM_SERVICE_ACCOUNT_FILE)
    app.log.info('web push not configured (FCM_SERVICE_ACCOUNT_FILE unset); notifications are in-app only');

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    // Never hang: if closing stalls, exit anyway.
    setTimeout(() => {
      app.log.error('shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    await app.close().catch((err: unknown) => app.log.error({ err }, 'close failed'));
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: env.HOST, port: env.PORT });
}

void main();
