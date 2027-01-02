import {
  GUARDIAN_KEYS_PATH,
  GuardianKeysResponse,
  MANIFEST_MAX_RUNTIMES,
  NODE_RUNTIME_VERSION_RE,
  RELEASE_MANIFEST_PATH,
  ReleaseEntry,
  RUNTIME_ARCHS,
  RUNTIME_PLATFORMS,
  RuntimeEntryFields,
  nodeRuntimeUrl,
  STEP_UP_PATH,
  STEP_UP_TTL_MS,
  StepUpRequest,
  StepUpResponse,
  type ReleaseManifest,
} from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { GoogleTokenError, type GoogleVerifier } from '../auth/firebase.js';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { issueStepUp } from '../auth/step-up.js';
import { limit, redisKey, type AppContext } from '../context.js';
import { Prisma, type ReleaseManifestEntry, type RuntimeManifestEntry } from '../generated/prisma/client.js';
import { createActionSigner } from '../guardian/action-key.js';
import { createReleaseSigner } from '../guardian/release-key.js';
import { audit } from '../lib/audit.js';
import { verifyPassword } from '../lib/crypto.js';
import { requireAdmin } from './admin.js';

/** Step-up attempts per account a minute (on top of the 5 a minute per address of the route). */
const STEP_UPS_PER_MINUTE = 5;
/** Failed step-ups per account before a 15-minute pause. */
const MAX_FAILED_STEP_UPS = 10;
const FAILED_STEP_UP_WINDOW_MS = 15 * 60_000;
/** A Google token issued (or signed in) this far in the future is still taken (clock skew). */
const GOOGLE_CLOCK_SKEW_MS = 60_000;
/** The signed manifest is rebuilt at most this often per instance. */
const MANIFEST_CACHE_MS = 60_000;
/** The newest releases listed (the protocol allows 200). */
const MANIFEST_MAX_RELEASES = 200;

const VersionParam = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/) });
const RuntimeParam = z.object({
  node: z.string().regex(NODE_RUNTIME_VERSION_RE),
  platform: z.enum(RUNTIME_PLATFORMS),
  arch: z.enum(RUNTIME_ARCHS),
});
/** An admin adds a runtime with or without its url; when given, it must be the canonical one. */
const AddRuntimeRequest = RuntimeEntryFields.omit({ withdrawn: true })
  .extend({ url: RuntimeEntryFields.shape.url.optional() })
  .strict();

/**
 * Guardian G3, around the repairs themselves (routes/guardian-actions.ts):
 *  - the step-up: the owner proves it is them again (password, or a Google sign-in made in the
 *    last five minutes with the linked Google account) and gets a token that
 *    POST /devices/:id/guardian/repairs requires; every attempt is audited;
 *  - the release manifest: which PC agent versions exist and each tarball's sha512, as exact JSON
 *    text (`"kind":"release-manifest"`) signed by the release key (never an action key);
 *  - the admin routes that append a release to it, or withdraw one (the API never asks npm);
 *  - the same for pinned Node runtimes (`runtimes`, provision-runtime): an official nodejs.org
 *    archive and its sha256 (docs/guardian-node-runtime.md); the API never downloads it;
 *  - the API's public keys, for a later pin update (G4).
 * Behind GUARDIAN_ACTIONS_ENABLED like the rest: off, none of these routes exist (404).
 */
export async function guardianRepairRoutes(
  app: FastifyInstance,
  ctx: AppContext & { google?: GoogleVerifier | null },
): Promise<void> {
  if (!ctx.env.GUARDIAN_ACTIONS_ENABLED) return;
  if (!ctx.env.GUARDIAN_RELEASE_SIGNING_KEY || !ctx.env.GUARDIAN_RELEASE_KEY_ID)
    throw new Error(
      'GUARDIAN_ACTIONS_ENABLED needs GUARDIAN_RELEASE_SIGNING_KEY and GUARDIAN_RELEASE_KEY_ID',
    );
  const release = createReleaseSigner(ctx.env.GUARDIAN_RELEASE_SIGNING_KEY, ctx.env.GUARDIAN_RELEASE_KEY_ID);
  const actions = createActionSigner(ctx.env.GUARDIAN_ACTION_KEYS);
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);
  const failKey = (userId: string) => redisKey(ctx, 'step-up-fail', userId);
  const rateKey = (userId: string) => redisKey(ctx, 'step-up-rate', userId);

  // ───────────── Step-up (fresh sign-in) ─────────────

  app.post(STEP_UP_PATH, { preHandler: [trusted, user], config: limit(ctx, 5) }, async (req, reply) => {
    const body = StepUpRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
    const { id: userId, sessionId } = req.user!;
    const method = body.data.method;

    /** Every attempt is audited: what was tried and why it was refused, never what was given. */
    const record = (outcome: string) =>
      audit(ctx.prisma, {
        userId,
        actorType: 'user',
        actorId: userId,
        action: outcome === 'ok' ? 'auth.step_up' : 'auth.step_up_failed',
        targetType: 'user',
        targetId: userId,
        metadata: { method, sessionId, ...(outcome === 'ok' ? {} : { reason: outcome }) },
        ip: req.ip,
      });
    /** Refused without counting as a wrong answer (nothing was checked). */
    const refuse = async (status: number, error: string, message: string) => {
      await record(error);
      return reply.code(status).send({ error, message });
    };
    /** A wrong answer: counted toward the pause too. */
    const failed = async (error: string, message: string) => {
      await ctx.redis.multi().incr(failKey(userId)).pexpire(failKey(userId), FAILED_STEP_UP_WINDOW_MS).exec();
      return refuse(401, error, message);
    };

    // Per account as well as per address: a password can't be guessed from many addresses at once.
    const counted = await ctx.redis
      .multi()
      .incr(rateKey(userId))
      .pexpire(rateKey(userId), 60_000, 'NX')
      .exec();
    const attempts = Number(counted?.[0]?.[1] ?? Infinity);
    if (attempts > Math.max(1, Math.ceil(STEP_UPS_PER_MINUTE * ctx.env.RATE_LIMIT_SCALE)))
      return refuse(429, 'rate_limited', 'Too many attempts. Try again in a minute.');
    const failures = Number((await ctx.redis.get(failKey(userId))) ?? 0);
    if (failures >= MAX_FAILED_STEP_UPS)
      return refuse(429, 'too_many_attempts', 'Too many failed attempts. Try again in 15 minutes.');
    const account = await ctx.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true, googleUid: true },
    });
    if (!account) return reply.code(401).send({ error: 'unauthenticated' });

    if (body.data.method === 'password') {
      if (!account.passwordHash)
        return refuse(
          400,
          'method_unavailable',
          'This account has no password; sign in with Google instead.',
        );
      if (!(await verifyPassword(body.data.password, account.passwordHash)))
        return failed('invalid_credentials', 'Incorrect password.');
    } else {
      const verify = ctx.google;
      if (!verify)
        return reply
          .code(404)
          .send({ error: 'google_login_disabled', message: 'Google sign-in is not set up here' });
      // Only the Google account linked to this user (its stable id, not an email that matches).
      if (!account.googleUid)
        return refuse(400, 'method_unavailable', 'No Google account is linked; use your password instead.');
      let id;
      try {
        // Signature, issuer, audience (this Firebase project), expiry, Google provider: the verifier.
        id = await verify(body.data.idToken);
      } catch (err) {
        if (!(err instanceof GoogleTokenError)) throw err;
        req.log.warn({ reason: err.message }, 'google step-up rejected');
        return failed('invalid_google_token', 'Google sign-in failed. Try again.');
      }
      if (id.uid !== account.googleUid)
        return failed('wrong_account', 'That is not the Google account of this user.');
      // A refreshed token keeps its original auth_time: only a sign-in made a moment ago counts,
      // in a token issued a moment ago.
      const now = ctx.now().getTime();
      const recent = (at: number | null) =>
        at !== null && now - at <= STEP_UP_TTL_MS && at - now <= GOOGLE_CLOCK_SKEW_MS;
      if (!recent(id.authTime) || !recent(id.issuedAt))
        return failed('stale_google_sign_in', 'Sign in with Google again to confirm.');
    }

    await ctx.redis.del(failKey(userId));
    const issued = await issueStepUp(ctx, userId, sessionId, ctx.now());
    await record('ok');
    return reply.send(
      StepUpResponse.parse({ stepUpToken: issued.stepUpToken, expiresAt: issued.expiresAt.toISOString() }),
    );
  });

  // ───────────── Release manifest ─────────────

  let cached: { at: number; signed: ReturnType<typeof release.sign> } | null = null;

  /** The signed manifest, rebuilt at most once a minute (every instance builds its own). */
  const manifest = async () => {
    const now = ctx.now();
    if (cached && now.getTime() - cached.at < MANIFEST_CACHE_MS) return cached.signed;
    const rows = await ctx.prisma.releaseManifestEntry.findMany({
      orderBy: [{ publishedAt: 'desc' }, { version: 'desc' }],
      take: MANIFEST_MAX_RELEASES,
    });
    const runtimes = await ctx.prisma.runtimeManifestEntry.findMany({
      orderBy: [{ publishedAt: 'desc' }, { node: 'desc' }, { platform: 'asc' }, { arch: 'asc' }],
      take: MANIFEST_MAX_RUNTIMES,
    });
    const body: ReleaseManifest = {
      kind: 'release-manifest',
      v: 1,
      package: '@mrcodium/pocket-agent',
      issuedAt: now.toISOString(),
      releases: rows.map(toReleaseEntry),
      // Left out while there are none: the signed text stays exactly what it was before runtimes.
      ...(runtimes.length ? { runtimes: runtimes.map(toRuntimeEntry) } : {}),
    };
    const signed = release.sign(body);
    cached = { at: now.getTime(), signed };
    return signed;
  };

  // Public: a Guardian fetches it before a reinstall or update; it trusts only the signature.
  app.get(RELEASE_MANIFEST_PATH, { config: limit(ctx, 30) }, async (_req, reply) => {
    const signed = await manifest();
    return reply.header('cache-control', `public, max-age=${MANIFEST_CACHE_MS / 1000}`).send(signed);
  });

  // Public, read-only: the action keys (newest first, the first signs) and the release key.
  const keys = GuardianKeysResponse.parse({
    actions: actions.publicKeys,
    release: [{ keyId: release.keyId, publicKey: release.publicKey }],
  });
  app.get(GUARDIAN_KEYS_PATH, { config: limit(ctx, 30) }, async (_req, reply) =>
    reply.header('cache-control', 'public, max-age=300').send(keys),
  );

  // ───────────── Admin: publish (append only) or withdraw a release ─────────────

  const releaseAudit = (
    req: FastifyRequest,
    action: 'release.added' | 'release.withdrawn',
    row: ReleaseManifestEntry,
  ) =>
    audit(ctx.prisma, {
      userId: req.user!.id,
      actorType: 'user',
      actorId: req.user!.id,
      action,
      targetType: 'release',
      targetId: row.id,
      metadata: {
        version: row.version,
        integrity: row.integrity,
        publishedAt: row.publishedAt.toISOString(),
        ...(row.minFrom ? { minFrom: row.minFrom } : {}),
      },
      ip: req.ip,
    });

  app.post(
    '/admin/releases',
    { preHandler: [trusted, requireAdmin(ctx)], config: limit(ctx, 10) },
    async (req, reply) => {
      const body = ReleaseEntry.omit({ withdrawn: true }).strict().safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      const { version, integrity, publishedAt, minFrom } = body.data;
      const existing = await ctx.prisma.releaseManifestEntry.findUnique({ where: { version } });
      if (existing) {
        // Append only: the same release again is fine (a retried publish), never a changed one.
        const same =
          existing.integrity === integrity &&
          existing.publishedAt.getTime() === Date.parse(publishedAt) &&
          (existing.minFrom ?? undefined) === minFrom;
        if (same) return reply.code(200).send({ release: toReleaseEntry(existing) });
        return reply.code(409).send({
          error: 'version_exists',
          message: `Version ${version} is already in the manifest with other details; a published version never changes.`,
        });
      }
      let row;
      try {
        row = await ctx.prisma.releaseManifestEntry.create({
          data: {
            version,
            integrity,
            publishedAt: new Date(publishedAt),
            minFrom: minFrom ?? null,
            addedBy: req.user!.id,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
          return reply
            .code(409)
            .send({ error: 'version_exists', message: `Version ${version} was just added.` });
        throw err;
      }
      cached = null;
      await releaseAudit(req, 'release.added', row);
      return reply.code(201).send({ release: toReleaseEntry(row) });
    },
  );

  // A bad release is pulled, never deleted or edited: the manifest keeps it, marked withdrawn.
  app.post(
    '/admin/releases/:version/withdraw',
    { preHandler: [trusted, requireAdmin(ctx)], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = VersionParam.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      const r = await ctx.prisma.releaseManifestEntry.updateMany({
        where: { version: p.data.version, withdrawn: false },
        data: { withdrawn: true, withdrawnAt: ctx.now() },
      });
      const row = await ctx.prisma.releaseManifestEntry.findUnique({ where: { version: p.data.version } });
      if (!row) return reply.code(404).send({ error: 'not_found' });
      if (r.count) {
        cached = null;
        await releaseAudit(req, 'release.withdrawn', row);
      }
      return reply.send({ release: toReleaseEntry(row) });
    },
  );
  // ───────────── Admin: add (append only) or withdraw a pinned Node runtime ─────────────

  const runtimeAudit = (
    req: FastifyRequest,
    action: 'runtime.added' | 'runtime.withdrawn',
    row: RuntimeManifestEntry,
  ) =>
    audit(ctx.prisma, {
      userId: req.user!.id,
      actorType: 'user',
      actorId: req.user!.id,
      action,
      targetType: 'runtime',
      targetId: row.id,
      metadata: {
        node: row.node,
        platform: row.platform,
        arch: row.arch,
        url: row.url,
        sha256: row.sha256,
        size: row.size,
        publishedAt: row.publishedAt.toISOString(),
      },
      ip: req.ip,
    });

  app.post(
    '/admin/runtimes',
    { preHandler: [trusted, requireAdmin(ctx)], config: limit(ctx, 10) },
    async (req, reply) => {
      const body = AddRuntimeRequest.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      const { node, platform, arch, sha256, size, publishedAt } = body.data;
      const url = nodeRuntimeUrl(node, platform, arch);
      // Only nodejs.org's own file for exactly this build: never another host or file name.
      if (body.data.url !== undefined && body.data.url !== url)
        return reply.code(400).send({
          error: 'invalid_url',
          message: `The url must be ${url}.`,
        });
      const key = { node_platform_arch: { node, platform, arch } };
      const existing = await ctx.prisma.runtimeManifestEntry.findUnique({ where: key });
      if (existing) {
        // Append only: the same runtime again is fine (a retry), never a changed one.
        const same =
          existing.sha256 === sha256 &&
          existing.size === size &&
          existing.publishedAt.getTime() === Date.parse(publishedAt);
        if (same) return reply.code(200).send({ runtime: toRuntimeEntry(existing) });
        return reply.code(409).send({
          error: 'runtime_exists',
          message: `Node ${node} for ${platform}-${arch} is already in the manifest with other details; a listed runtime never changes.`,
        });
      }
      let row;
      try {
        row = await ctx.prisma.runtimeManifestEntry.create({
          data: {
            node,
            platform,
            arch,
            url,
            sha256,
            size,
            publishedAt: new Date(publishedAt),
            addedBy: req.user!.id,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
          return reply.code(409).send({
            error: 'runtime_exists',
            message: `Node ${node} for ${platform}-${arch} was just added.`,
          });
        throw err;
      }
      cached = null;
      await runtimeAudit(req, 'runtime.added', row);
      return reply.code(201).send({ runtime: toRuntimeEntry(row) });
    },
  );

  // A bad runtime is pulled, never deleted or edited: the manifest keeps it, marked withdrawn.
  app.post(
    '/admin/runtimes/:node/:platform/:arch/withdraw',
    { preHandler: [trusted, requireAdmin(ctx)], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = RuntimeParam.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      const r = await ctx.prisma.runtimeManifestEntry.updateMany({
        where: { ...p.data, withdrawn: false },
        data: { withdrawn: true, withdrawnAt: ctx.now() },
      });
      const row = await ctx.prisma.runtimeManifestEntry.findUnique({ where: { node_platform_arch: p.data } });
      if (!row) return reply.code(404).send({ error: 'not_found' });
      if (r.count) {
        cached = null;
        await runtimeAudit(req, 'runtime.withdrawn', row);
      }
      return reply.send({ runtime: toRuntimeEntry(row) });
    },
  );
}

function toReleaseEntry(r: ReleaseManifestEntry): ReleaseManifest['releases'][number] {
  return {
    version: r.version,
    integrity: r.integrity,
    publishedAt: r.publishedAt.toISOString(),
    ...(r.minFrom ? { minFrom: r.minFrom } : {}),
    withdrawn: r.withdrawn,
  };
}

function toRuntimeEntry(r: RuntimeManifestEntry): NonNullable<ReleaseManifest['runtimes']>[number] {
  return {
    node: r.node,
    platform: r.platform as (typeof RUNTIME_PLATFORMS)[number],
    arch: r.arch as (typeof RUNTIME_ARCHS)[number],
    url: r.url,
    sha256: r.sha256,
    size: r.size,
    publishedAt: r.publishedAt.toISOString(),
    withdrawn: r.withdrawn,
  };
}
