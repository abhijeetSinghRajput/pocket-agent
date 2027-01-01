// The Redis bus between API instances, against a real Redis that the tests take away and bring
// back. 1 Jan 2027: the API started while Redis was unreachable and its bus stayed subscribed to
// nothing for 9 hours, silently (see src/realtime/bus.ts).
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/context.js';
import { askPc } from '../src/devices/ask-pc.js';
import { createRedis } from '../src/infra.js';
import { CHANNELS, createBus, type Bus, type BusHealth } from '../src/realtime/bus.js';
import { freePort, RedisServer, sleep, until } from './redis-server.js';

interface Logged {
  level: string;
  msg: string;
}
function testLog(lines: Logged[]): FastifyBaseLogger {
  const at =
    (level: string) =>
    (a: unknown, b?: unknown) =>
      void lines.push({ level, msg: String(typeof a === 'string' ? a : b) });
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug'), trace: at('trace'), fatal: at('fatal') };
  return { ...log, child: () => log, level: 'info', silent: () => undefined } as unknown as FastifyBaseLogger;
}

const FAST = { probeIntervalMs: 300, probeTimeoutMs: 300, retryBaseMs: 50, retryMaxMs: 500 };
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(server: RedisServer) {
  const prefix = `bus-test:${randomUUID()}:`;
  const redis = createRedis(server.url);
  redis.on('error', () => undefined);
  redis.connect().catch(() => undefined);
  const ctx = { env: { REDIS_KEY_PREFIX: prefix }, redis, now: () => new Date() } as unknown as AppContext;
  const lines: Logged[] = [];
  const bus: Bus = createBus(ctx, testLog(lines), FAST);
  const got: string[] = [];
  bus.on(CHANNELS.agentCommands, (p) => got.push(p));
  bus.on(CHANNELS.userEvents, () => undefined);
  let recovered = 0;
  bus.onRecovered?.(() => recovered++);
  cleanup.push(() => redis.disconnect());
  cleanup.push(() => bus.close());
  // What another API instance does: publish on the shared channel, through its own connection.
  const other = () => {
    const c = new Redis(server.url, { maxRetriesPerRequest: 1, retryStrategy: (n) => Math.min(n * 50, 500) });
    c.on('error', () => undefined);
    cleanup.push(() => c.disconnect());
    return c;
  };
  return { ctx, bus, got, lines, prefix, other, recovered: () => recovered };
}

/** Publishes from another client until the bus's handler has it (or fails after 10 s). */
async function delivered(s: Awaited<ReturnType<typeof setup>>, publisher: Redis, what: string): Promise<void> {
  const payload = `${what}:${randomUUID()}`;
  await until(async () => {
    await publisher.publish(`${s.prefix}agent-commands`, payload).catch(() => 0);
    await sleep(100);
    return s.got.includes(payload);
  }, `a message on agent-commands to reach the bus (${what})`);
}

describe('the bus when Redis is unavailable at startup', () => {
  it('subscribes once Redis is there, delivers, and /health goes from down to up', async () => {
    const server = new RedisServer(await freePort());
    cleanup.push(() => server.stop());
    const s = await setup(server);
    // Long enough for several failed connection attempts (the old bus gave up after two).
    await sleep(1_500);
    const before: BusHealth | undefined = s.bus.health?.();
    await server.start();

    await delivered(s, s.other(), 'after a late Redis');

    expect(before?.status).toBe('down');
    await until(() => s.bus.health?.().status === 'up', 'bus health up');
    const h = s.bus.health!();
    expect(h.subscribed).toBe(h.channels);
    await until(() => (s.bus.health!().probeAgeMs ?? Infinity) < 2_000, 'a probe received');
    // Its subscription really is on the server.
    const probe = s.other();
    const [, numsub] = (await probe.pubsub('NUMSUB', `${s.prefix}agent-commands`)) as [string, number];
    expect(numsub).toBe(1);
    expect(s.lines.some((l) => l.level === 'warn' && l.msg === 'bus subscriber error')).toBe(true);
  });
});

describe('the bus when Redis goes away while running', () => {
  it('resubscribes after its connection is killed and after a Redis restart, and says so', async () => {
    const server = new RedisServer(await freePort());
    cleanup.push(() => server.stop());
    await server.start();
    const s = await setup(server);
    const admin = s.other();
    await delivered(s, admin, 'first');
    await until(() => s.bus.health?.().status === 'up', 'bus health up');

    // 1. Only the bus's connection is dropped (found by its name).
    const clients = String(await admin.client('LIST'));
    const name = `${s.prefix}bus`.replace(/[^\w:.-]/g, '_');
    const id = /id=(\d+) .*name=(\S+)/
      .exec(clients.split('\n').find((l) => l.includes(`name=${name}`)) ?? '')
      ?.at(1);
    expect(id).toBeTruthy();
    await admin.client('KILL', 'ID', id!);
    await delivered(s, admin, 'after CLIENT KILL');
    await until(() => s.recovered() >= 1, 'onRecovered after the kill');

    // 2. Redis itself restarts (everything it knew is gone).
    await server.stop();
    await sleep(500);
    expect(s.bus.health?.().status).toBe('down');
    await server.start();
    await delivered(s, s.other(), 'after a Redis restart');
    await until(() => s.recovered() >= 2, 'onRecovered after the restart');
    await until(() => s.bus.health?.().status === 'up', 'bus health up again');
    expect(s.lines.some((l) => l.msg.startsWith('bus subscriber recovered'))).toBe(true);
  });
});

describe('publishing when no API instance listens', () => {
  it('reports 0 receivers, logs it, and askPc fails at once instead of waiting', async () => {
    const server = new RedisServer(await freePort());
    cleanup.push(() => server.stop());
    await server.start();
    const s = await setup(server);
    await delivered(s, s.other(), 'listening');
    expect(await s.bus.publish(CHANNELS.agentCommands, '{}')).toBe(1);

    // A second bus on the same Redis whose own subscriber is gone: nobody else listens on its prefix.
    const lonely = await setup(server);
    await until(() => lonely.ctx.redis.status === 'ready', 'its main client connected');
    await lonely.bus.close();
    expect(await lonely.bus.publish(CHANNELS.agentCommands, '{}')).toBe(0);
    expect(lonely.lines.some((l) => l.level === 'error' && l.msg.includes('0 receivers'))).toBe(true);

    const started = Date.now();
    const answer = await askPc(
      { ...lonely.ctx, bus: lonely.bus },
      'device-1',
      randomUUID(),
      { eventType: 'shells.list' } as never,
      10_000,
    );
    expect(answer).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
