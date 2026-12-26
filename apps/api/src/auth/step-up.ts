import { STEP_UP_TTL_MS } from '@pocket-agent/protocol';
import { z } from 'zod';
import { redisKey, type AppContext } from '../context.js';
import { randomToken, sha256 } from '../lib/crypto.js';

/**
 * A step-up (Guardian G3): the owner signed in again (password or Google) a moment ago. The API
 * issues a random token and keeps only its hash in Redis, under the user, for STEP_UP_TTL_MS; it
 * is good for any number of G3 repairs in that window and bound to the login session that earned
 * it (a token shown to another session, or after sign-out, is refused). Nothing is written to the
 * database but the audit entry; the token never is.
 */
const Stored = z.object({ sessionId: z.string().min(1), at: z.iso.datetime() });

/** Under the user AND the login session: another session's lookup never finds it. */
const key = (ctx: AppContext, userId: string, sessionId: string, token: string) =>
  redisKey(ctx, 'step-up', userId, sessionId, sha256(token));

export async function issueStepUp(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  now: Date,
): Promise<{ stepUpToken: string; expiresAt: Date }> {
  const stepUpToken = randomToken();
  await ctx.redis.set(
    key(ctx, userId, sessionId, stepUpToken),
    JSON.stringify({ sessionId, at: now.toISOString() } satisfies z.infer<typeof Stored>),
    'PX',
    STEP_UP_TTL_MS,
  );
  return { stepUpToken, expiresAt: new Date(now.getTime() + STEP_UP_TTL_MS) };
}

/** When this user+session stepped up with the token, or null when it is unknown, expired or another session's. */
export async function verifyStepUp(
  ctx: AppContext,
  userId: string,
  sessionId: string,
  token: string,
): Promise<Date | null> {
  if (token.length > 200) return null;
  const raw = await ctx.redis.get(key(ctx, userId, sessionId, token));
  if (!raw) return null;
  let stored;
  try {
    stored = Stored.safeParse(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!stored.success || stored.data.sessionId !== sessionId) return null;
  return new Date(stored.data.at);
}
