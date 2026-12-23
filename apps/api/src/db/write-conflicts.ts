import { Prisma, type PrismaClient } from '../generated/prisma/client.js';

/**
 * Postgres made a transaction that touched a locked row wait for the lock. MongoDB aborts it at once
 * with a write conflict (Prisma P2034) and expects the caller to run it again. Interactive
 * transactions are retried here, so concurrent writers to one document still serialize (each
 * retry sees what the winner committed). Transaction callbacks must therefore keep all their state
 * inside the callback and have no side effects besides database writes, as they already do.
 */
const MAX_ATTEMPTS = 12;

export function isWriteConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 10 ms doubling to at most 1 s, with jitter: about 6 s over all attempts. */
const backoff = (attempt: number) => Math.min(1_000, 10 * 2 ** attempt) * (0.5 + Math.random() / 2);

export function retryWriteConflicts(client: PrismaClient): PrismaClient {
  const transaction = client.$transaction.bind(client) as (...args: unknown[]) => Promise<unknown>;
  const retrying = async (arg: unknown, options?: unknown) => {
    // A batch of queries (an array of pending requests) can't be re-run: it is passed through.
    if (typeof arg !== 'function') return transaction(arg, options);
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(arg, options);
      } catch (err) {
        if (!isWriteConflict(err) || attempt >= MAX_ATTEMPTS) throw err;
        await sleep(backoff(attempt));
      }
    }
  };
  return new Proxy(client, {
    get: (target, prop, receiver) =>
      prop === '$transaction' ? retrying : (Reflect.get(target, prop, receiver) as unknown),
  });
}
