import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/context.js';
import { chatProjectionJob, wakeChatProjection } from '../src/jobs/chat-projection.js';

// When the job looks for work, with a stand-in for the database (replays themselves are covered by
// chat-projection.int.test.ts).
let app: FastifyInstance;
let looks: number[];
let failing: boolean;
let failures: number;
let prisma: AppContext['prisma'];
const start = Date.UTC(2026, 0, 1);

beforeEach(async () => {
  vi.useFakeTimers({ now: start, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  looks = [];
  failing = false;
  failures = 0;
  prisma = {
    chatProjectionWork: {
      findFirst: async () => {
        looks.push(Date.now() - start);
        return failing ? { sessionId: 's', revision: 1n, failures, appliedRevision: 0n } : null;
      },
      updateMany: async () => ({ count: 1 }),
    },
    agentEvent: {
      findFirst: async () => {
        throw new Error('database unavailable');
      },
    },
  } as unknown as AppContext['prisma'];
  app = Fastify();
  await chatProjectionJob(app, {
    env: { CHAT_PROJECTION_SHADOW_ENABLED: true, CHAT_PROJECTION_INCREMENTAL_ENABLED: true },
    prisma,
    now: () => new Date(),
  } as unknown as AppContext);
});
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

describe('chat projection job', () => {
  it('looks once at the start (work left by a restart), then every ten minutes', async () => {
    await vi.advanceTimersByTimeAsync(35 * 60_000);
    expect(looks).toEqual([2_000, 602_000, 1_202_000, 1_802_000]);
  });

  it('new events of chats built before share one look, however many and for however long', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    looks.length = 0;
    for (let i = 0; i < 590; i++) {
      wakeChatProjection(prisma);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // Events never stop, and yet it looks: ten minutes after its last look at the latest.
    expect(looks).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(looks).toEqual([602_000]);
  });

  it('builds a chat named to it soon, and a burst shares replays at least 2 s apart', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    looks.length = 0;
    wakeChatProjection(prisma, 's');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks).toEqual([11_000]);
    for (let i = 0; i < 100; i++) {
      wakeChatProjection(prisma, 's');
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(3_000);
    expect(looks.length).toBeLessThanOrEqual(7);
    for (let i = 1; i < looks.length; i++) expect(looks[i]! - looks[i - 1]!).toBeGreaterThanOrEqual(2_000);
    // The last event of the burst (at 20.9 s) was followed by a look.
    expect(looks.at(-1)).toBeGreaterThan(20_900);
  });

  it('tries a failed replay again when it is due, without being woken', async () => {
    failing = true;
    failures = 3; // due again in 16 s
    await vi.advanceTimersByTimeAsync(2_000);
    failing = false; // not due yet: the job finds nothing
    await vi.advanceTimersByTimeAsync(20_000);
    // Once for other chats behind the failed one, then when the failed one is due.
    expect(looks).toEqual([2_000, 4_000, 18_000]);
  });

  it('keeps looking while the database cannot be reached', async () => {
    const work = prisma.chatProjectionWork as unknown as { findFirst: () => Promise<unknown> };
    const working = work.findFirst;
    let tries = 0;
    work.findFirst = async () => {
      tries++;
      throw new Error('unreachable');
    };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tries).toBe(5);
    work.findFirst = working;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(looks).toEqual([12_000]);
  });

  it('stops with the server', async () => {
    await app.close();
    wakeChatProjection(prisma, 's');
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(looks).toEqual([]);
  });
});
