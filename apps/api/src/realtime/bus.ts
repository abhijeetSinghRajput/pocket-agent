import type { BackendToWeb } from '@pocket-agent/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { randomUUID } from 'node:crypto';
import { redisKey, type AppContext } from '../context.js';

/** Channels shared by every API instance (Redis pub/sub). */
export const CHANNELS = {
  /** payload: deviceId — drop that device's agent connection. */
  deviceRevoked: 'device-revoked',
  /** payload: JSON { userId, event } — push a BackendToWeb event to that user's browsers. */
  userEvents: 'user-events',
  /** payload: auth session id — close browser sockets opened with that login session. */
  authSessionEnded: 'auth-session-ended',
  /** payload: JSON { deviceId, frame } — send a command.execute frame to that device's connection. */
  agentCommands: 'agent-commands',
  /** payload: deviceId — a Guardian action is waiting for that device (wakes its held poll). */
  guardianActions: 'guardian-actions',
} as const;
type Channel = (typeof CHANNELS)[keyof typeof CHANNELS];

/** What /health reports about the bus. */
export interface BusHealth {
  status: 'up' | 'down';
  /** The subscriber connection's state (ioredis: connecting, ready, reconnecting, …). */
  subscriber: string;
  /** Channels this instance listens on, and how many Redis has confirmed. */
  channels: number;
  subscribed: number;
  /** Milliseconds since this instance last received its own probe message (null: none yet). */
  probeAgeMs: number | null;
  error?: string;
}

export interface Bus {
  /**
   * Publishes to every API instance. Resolves with the number of subscribers that received it:
   * 0 means no API instance is listening (the bus is broken), not just that nobody cared.
   */
  publish(channel: Channel, payload: string): Promise<number>;
  on(channel: Channel, handler: (payload: string) => void): void;
  /**
   * Called when the subscription comes back after Redis was lost: anything published meanwhile was missed, so
   * whoever relays events should tell its clients to catch up.
   */
  onRecovered?(handler: () => void): void;
  /** Whether this instance is really receiving (see BusHealth). */
  health?(): BusHealth;
  close(): Promise<void>;
}

export interface BusOptions {
  /** How often the instance checks that it receives its own messages (0: never). */
  probeIntervalMs?: number;
  /** How long a probe may take before the bus counts as broken. */
  probeTimeoutMs?: number;
  /** Backoff for retrying a failed SUBSCRIBE: first delay and cap. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Backoff for reconnecting the subscriber to Redis: first delay and cap. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

const PROBE_CHANNEL = 'bus-probe';

/** Exponential backoff with jitter (half fixed, half random), bounded by maxMs. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 16));
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

/**
 * 1 Jan 2027: the API started while Redis was still unreachable (Render resuming both after a
 * suspension). The subscriber, a duplicate of the main client, inherited maxRetriesPerRequest: 1,
 * so ioredis failed the queued SUBSCRIBE after two connection attempts; the error was swallowed,
 * ioredis only re-subscribes channels Redis had confirmed, and the first `ready` was silent. The
 * instance ran for 9 hours subscribed to nothing: every frame for a PC (commands, shell and folder
 * requests, approval decisions) and every live event for the phone reached no one, while /health
 * said ok. So now:
 * - the subscriber never gives up on a queued command (maxRetriesPerRequest: null);
 * - every `ready` (the first one too) subscribes every channel itself and records what Redis
 *   confirmed; a failure is logged and retried with bounded backoff;
 * - the instance publishes a small probe to itself regularly; /health reports the bus down when the
 *   subscription or the probe fails, so the host restarts an instance that can't receive;
 * - publish() returns how many received, so a send that nobody received is known at once.
 */
export function createBus(ctx: AppContext, log: FastifyBaseLogger, opts: BusOptions = {}): Bus {
  const probeIntervalMs = opts.probeIntervalMs ?? 30_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 5_000;
  const retryBaseMs = opts.retryBaseMs ?? 500;
  const retryMaxMs = opts.retryMaxMs ?? 30_000;
  const reconnectBaseMs = opts.reconnectBaseMs ?? 200;
  const reconnectMaxMs = opts.reconnectMaxMs ?? 10_000;

  // A dedicated connection is required for SUBSCRIBE. Named, so it can be found in CLIENT LIST
  // (and a test can drop just this instance's subscriber).
  const sub = ctx.redis.duplicate({
    enableOfflineQueue: true,
    // Queued SUBSCRIBEs are never flushed while Redis is away (1 Jan 2027), and never time out:
    // the main client's commandTimeout (3 s) must not apply to the subscriber.
    maxRetriesPerRequest: null,
    commandTimeout: undefined,
    lazyConnect: false,
    // Subscribing is done here on every `ready`, for all channels (ioredis would only redo the
    // ones Redis had confirmed).
    autoResubscribe: false,
    // Never gives up (ioredis stops reconnecting if this returns nothing).
    retryStrategy: (times: number) => backoffMs(times, reconnectBaseMs, reconnectMaxMs),
    connectionName: redisKey(ctx, 'bus').replace(/[^\w:.-]/g, '_'),
  });
  const handlers = new Map<string, Array<(payload: string) => void>>();
  const recovered: Array<() => void> = [];
  const confirmed = new Set<string>();
  const probeKey = redisKey(ctx, PROBE_CHANNEL);
  const instance = randomUUID();
  let closing = false;
  let readyCount = 0;
  let recovering = false;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let subscribing = false;
  let lastError: string | undefined;
  let lastProbeOkAt: number | null = null;
  let probeOutstanding: { nonce: string; sentAt: number } | null = null;
  let probeFailed = false;
  const lastZeroLog = new Map<string, number>();

  const wanted = () => [probeKey, ...handlers.keys()];
  const allConfirmed = () => wanted().every((k) => confirmed.has(k));

  sub.on('error', (err: Error) => {
    lastError = err.message;
    log.warn({ err: err.message }, 'bus subscriber error');
  });
  sub.on('close', () => {
    // A new connection starts with no subscriptions.
    if (confirmed.size && !closing) log.warn('bus subscriber connection lost: resubscribing when it is back');
    confirmed.clear();
  });
  sub.on('ready', () => {
    readyCount++;
    if (readyCount > 1) recovering = true;
    attempt = 0;
    void subscribeAll();
  });

  function retryLater(): void {
    const delay = backoffMs(attempt++, retryBaseMs, retryMaxMs);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void subscribeAll();
    }, delay);
    retryTimer.unref();
  }

  async function subscribeAll(): Promise<void> {
    if (closing || subscribing || sub.status !== 'ready') return;
    const missing = wanted().filter((k) => !confirmed.has(k));
    if (!missing.length) return;
    subscribing = true;
    try {
      await sub.subscribe(...missing);
      for (const k of missing) confirmed.add(k);
      attempt = 0;
      lastError = undefined;
      if (recovering) {
        recovering = false;
        log.warn({ channels: confirmed.size }, 'bus subscriber recovered: asking clients to catch up');
        for (const h of recovered) {
          try {
            h();
          } catch (err) {
            log.error({ err }, 'bus recovery handler failed');
          }
        }
      } else {
        log.info({ channels: confirmed.size }, 'bus subscribed');
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      log.error({ err: lastError, channels: missing.length }, 'bus subscribe failed: retrying');
      retryLater();
    } finally {
      subscribing = false;
    }
    // Channels registered while that SUBSCRIBE was on its way.
    if (!closing && !retryTimer && !allConfirmed()) void subscribeAll();
  }

  sub.on('message', (channel: string, payload: string) => {
    if (channel === probeKey) {
      if (probeOutstanding && payload === `${instance}:${probeOutstanding.nonce}`) {
        lastProbeOkAt = Date.now();
        probeOutstanding = null;
        if (probeFailed) log.warn('bus probe received again: the bus works');
        probeFailed = false;
      }
      return;
    }
    for (const h of handlers.get(channel) ?? []) {
      try {
        h(payload);
      } catch (err) {
        log.error({ err, channel }, 'bus handler failed');
      }
    }
  });

  /** Checks an outstanding probe for its timeout; sends a new one when none is outstanding. */
  async function probe(send: boolean): Promise<void> {
    if (closing) return;
    if (probeOutstanding && Date.now() - probeOutstanding.sentAt >= probeTimeoutMs) {
      if (!probeFailed) log.error({ timeoutMs: probeTimeoutMs }, 'bus probe not received: this instance is not receiving');
      probeFailed = true;
      probeOutstanding = null;
      // Subscribe everything again: harmless if the subscriptions were there.
      confirmed.clear();
      void subscribeAll();
    }
    if (!send || probeOutstanding || sub.status !== 'ready' || !allConfirmed()) return;
    const nonce = randomUUID().slice(0, 8);
    probeOutstanding = { nonce, sentAt: Date.now() };
    try {
      await ctx.redis.publish(probeKey, `${instance}:${nonce}`);
    } catch {
      // Redis itself is unreachable: /health reports that; the probe is sent again next time.
      probeOutstanding = null;
    }
  }
  const timers: NodeJS.Timeout[] = [];
  if (probeIntervalMs > 0) {
    timers.push(setTimeout(() => void probe(true), Math.min(probeIntervalMs, 1_000)));
    timers.push(setInterval(() => void probe(true), probeIntervalMs));
    timers.push(setInterval(() => probeOutstanding && void probe(false), Math.max(100, probeTimeoutMs / 4)));
    for (const t of timers) t.unref();
  }

  function health(): BusHealth {
    const keys = wanted();
    const base = {
      subscriber: sub.status,
      channels: keys.length,
      subscribed: keys.filter((k) => confirmed.has(k)).length,
      probeAgeMs: lastProbeOkAt === null ? null : Date.now() - lastProbeOkAt,
    };
    if (sub.status !== 'ready') return { status: 'down', ...base, error: lastError ?? `subscriber ${sub.status}` };
    if (base.subscribed < base.channels)
      return { status: 'down', ...base, error: lastError ?? 'not subscribed to every channel' };
    if (probeFailed) return { status: 'down', ...base, error: 'this instance does not receive its own messages' };
    return { status: 'up', ...base };
  }

  return {
    async publish(channel, payload) {
      const receivers = await ctx.redis.publish(redisKey(ctx, channel), payload);
      if (receivers === 0) {
        // Every instance listens on every channel, so no instance at all is listening. Logged at
        // most once a minute per channel (a broken bus would otherwise log on every event).
        const last = lastZeroLog.get(channel) ?? 0;
        if (Date.now() - last > 60_000) {
          lastZeroLog.set(channel, Date.now());
          log.error({ channel }, 'bus: published to 0 receivers, no API instance is subscribed');
        }
      }
      return receivers;
    },
    on(channel, handler) {
      const key = redisKey(ctx, channel);
      const isNew = !handlers.has(key);
      if (isNew) handlers.set(key, []);
      handlers.get(key)!.push(handler);
      if (isNew) void subscribeAll();
    },
    onRecovered(handler) {
      recovered.push(handler);
    },
    health,
    async close() {
      closing = true;
      clearTimeout(retryTimer);
      for (const t of timers) clearTimeout(t);
      // QUIT only on a live connection (queued while reconnecting, it would wait for Redis).
      if (sub.status === 'ready')
        await Promise.race([sub.quit().catch(() => undefined), new Promise((r) => setTimeout(r, 2_000).unref())]);
      sub.disconnect();
    },
  };
}

/** Pushes an event to all of a user's open browser tabs, on any API instance. Best effort. */
export async function notifyUser(bus: Bus, userId: string, event: BackendToWeb): Promise<void> {
  await bus.publish(CHANNELS.userEvents, JSON.stringify({ userId, event })).catch(() => undefined);
}
