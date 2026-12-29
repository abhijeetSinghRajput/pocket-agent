import { OFFLINE_AFTER_MS } from '@pocket-agent/protocol';
import { redisKey, type AppContext } from '../context.js';

/**
 * When each connected PC was last heard from, in Redis: a sorted set of device ids by time, shared
 * by every instance. A heartbeat of a PC that is already there needs no database write.
 */
const beatsKey = (ctx: AppContext) => redisKey(ctx, 'pc-beats');
export const presenceKey = (ctx: AppContext, deviceId: string) => redisKey(ctx, 'presence', deviceId);
/** The device's newest connection (any instance): only it may mark the device offline. */
export const ownerKey = (ctx: AppContext, deviceId: string) => redisKey(ctx, 'conn', deviceId);

/** How long the record of a device's newest connection lives without a heartbeat refreshing it. */
export const OWNER_TTL_MS = 24 * 60 * 60 * 1000;

/** Deletes owner, presence and last beat only if this connection is still the owner (atomic). */
const RELEASE_OWNER = `if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('del', KEYS[1])
  redis.call('del', KEYS[2])
  redis.call('zrem', KEYS[3], ARGV[2])
  return 1
end
return 0`;

/** Takes out the PCs not heard from since ARGV[1] (each is returned to one instance only). */
const TAKE_STALE = `local s = redis.call('zrangebyscore', KEYS[1], '-inf', '(' .. ARGV[1], 'WITHSCORES')
for i = 1, #s, 2 do redis.call('zrem', KEYS[1], s[i]) end
return s`;

/** Records a heartbeat. True when the PC wasn't there: it is new, was swept, or Redis lost it. */
export async function beat(
  ctx: AppContext,
  deviceId: string,
  instanceId: string,
  now: Date,
): Promise<boolean> {
  const r = await ctx.redis
    .multi()
    .zadd(beatsKey(ctx), now.getTime(), deviceId)
    .set(presenceKey(ctx, deviceId), instanceId, 'PX', OFFLINE_AFTER_MS)
    .pexpire(ownerKey(ctx, deviceId), OWNER_TTL_MS)
    .exec();
  const [err, added] = r?.[0] ?? [new Error('no reply')];
  if (err) throw err;
  return added === 1;
}

/** The PC's next heartbeat goes to the database again (it was removed, or its row changed). */
export async function forgetBeat(ctx: AppContext, deviceId: string): Promise<void> {
  await ctx.redis.zrem(beatsKey(ctx), deviceId);
}

/** False when a newer connection (on any instance) owns the device. */
export async function releaseOwner(ctx: AppContext, deviceId: string, connId: string): Promise<boolean> {
  const r = await ctx.redis.eval(
    RELEASE_OWNER,
    3,
    ownerKey(ctx, deviceId),
    presenceKey(ctx, deviceId),
    beatsKey(ctx),
    connId,
    deviceId,
  );
  return r === 1;
}

export async function takeStale(
  ctx: AppContext,
  before: Date,
): Promise<Array<{ id: string; lastBeat: Date }>> {
  const r = (await ctx.redis.eval(TAKE_STALE, 1, beatsKey(ctx), before.getTime())) as string[];
  const out = [];
  for (let i = 0; i < r.length; i += 2) out.push({ id: r[i]!, lastBeat: new Date(Number(r[i + 1])) });
  return out;
}

/** Which of these PCs Redis has a last heartbeat for. */
export async function known(ctx: AppContext, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const scores = await ctx.redis.zmscore(beatsKey(ctx), ...ids);
  return new Set(ids.filter((_, i) => scores[i] !== null));
}
