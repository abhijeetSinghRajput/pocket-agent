import type { BackendToWeb } from '@pocket-agent/protocol';
import type { FastifyBaseLogger } from 'fastify';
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

export interface Bus {
  publish(channel: Channel, payload: string): Promise<void>;
  on(channel: Channel, handler: (payload: string) => void): void;
  /**
   * Called when the subscription comes back after Redis was lost: anything published meanwhile was missed, so
   * whoever relays events should tell its clients to catch up.
   */
  onRecovered?(handler: () => void): void;
  close(): Promise<void>;
}

export function createBus(ctx: AppContext, log: FastifyBaseLogger): Bus {
  // A dedicated connection is required for SUBSCRIBE. ioredis re-subscribes after reconnects.
  // Named, so it can be found in CLIENT LIST (and a test can drop just this instance's subscriber).
  const sub = ctx.redis.duplicate({
    enableOfflineQueue: true,
    // Subscribing waits for Redis however long it is away.
    commandTimeout: undefined,
    lazyConnect: false,
    connectionName: redisKey(ctx, 'bus').replace(/[^\w:.-]/g, '_'),
  });
  sub.on('error', (err) => log.warn({ err: err.message }, 'bus subscriber error'));
  const handlers = new Map<string, Array<(payload: string) => void>>();
  const recovered: Array<() => void> = [];
  // The first `ready` is the start; each later one is a reconnect (ioredis then re-subscribes by itself).
  let readyOnce = false;
  sub.on('ready', () => {
    if (!readyOnce) {
      readyOnce = true;
      return;
    }
    log.warn('bus subscriber reconnected: asking clients to catch up');
    for (const h of recovered) {
      try {
        h();
      } catch (err) {
        log.error({ err }, 'bus recovery handler failed');
      }
    }
  });

  sub.on('message', (channel: string, payload: string) => {
    for (const h of handlers.get(channel) ?? []) {
      try {
        h(payload);
      } catch (err) {
        log.error({ err, channel }, 'bus handler failed');
      }
    }
  });

  return {
    async publish(channel, payload) {
      await ctx.redis.publish(redisKey(ctx, channel), payload);
    },
    on(channel, handler) {
      const key = redisKey(ctx, channel);
      if (!handlers.has(key)) {
        handlers.set(key, []);
        void sub.subscribe(key).catch(() => undefined);
      }
      handlers.get(key)!.push(handler);
    },
    onRecovered(handler) {
      recovered.push(handler);
    },
    async close() {
      await sub.quit().catch(() => undefined);
    },
  };
}

/** Pushes an event to all of a user's open browser tabs, on any API instance. Best effort. */
export async function notifyUser(bus: Bus, userId: string, event: BackendToWeb): Promise<void> {
  await bus.publish(CHANNELS.userEvents, JSON.stringify({ userId, event })).catch(() => undefined);
}
