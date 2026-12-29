// Work due at a stored time: the job sleeps until then, asks the database rarely, and recovers.
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/context.js';
import { dueAt, dueJob } from '../src/jobs/due.js';

let app: FastifyInstance;
let ctx: Pick<AppContext, 'prisma' | 'now'>;
/** What is "stored", and what was handled. */
let stored: number[];
let handled: number[];
let asked: number;
let broken: boolean;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  app = Fastify();
  ctx = { prisma: {} as AppContext['prisma'], now: () => new Date() };
  stored = [];
  handled = [];
  asked = 0;
  broken = false;
  dueJob(app, ctx, {
    kind: 'command',
    next: async () => {
      asked++;
      if (broken) throw new Error('database down');
      return stored.length ? new Date(Math.min(...stored)) : null;
    },
    run: async () => {
      if (broken) throw new Error('database down');
      handled.push(...stored.filter((t) => t < Date.now()));
      stored = stored.filter((t) => t >= Date.now());
    },
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const add = (inMs: number, tell = true) => {
  const at = Date.now() + inMs;
  stored.push(at);
  if (tell) dueAt(ctx, 'command', new Date(at));
};

describe('due jobs', () => {
  it('asks the database only a few times an hour when nothing is due', async () => {
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(asked).toBeLessThanOrEqual(6);
  });

  it('handles each item within a few seconds of its time, however they are ordered', async () => {
    await vi.advanceTimersByTimeAsync(90_000);
    add(120_000);
    add(20_000);
    add(20_500);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(handled).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(handled).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(98_000);
    expect(handled).toHaveLength(3);
  });

  it('finds what was stored before it started, or by an instance that died', async () => {
    add(-60_000, false);
    add(30_000, false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(handled).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(27_000);
    expect(handled).toHaveLength(2);
  });

  it('tries again after the database was down', async () => {
    await vi.advanceTimersByTimeAsync(90_000);
    add(10_000);
    broken = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(handled).toHaveLength(0);
    broken = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(handled).toHaveLength(1);
  });
});
