import {
  deviceAuthHeader,
  GuardianActionEnvelope,
  GuardianActionView,
  GuardianKeysResponse,
  GuardianPollResponse,
  GuardianRepairEnvelope,
  nodeRuntimeUrl,
  ReleaseManifest,
  SignedReleaseManifest,
  STEP_UP_TTL_MS,
  StepUpResponse,
} from '@pocket-agent/protocol';
import { generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GoogleTokenError, type GoogleIdentity } from '../src/auth/firebase.js';
import { EnvError, loadEnv } from '../src/env.js';
import { randomToken, sha256 } from '../src/lib/crypto.js';
import { browser, createUserWithSession, pairDevice, startTestApp, type TestApp } from './helpers.js';

// The API's two keys, made for this run: the action key signs envelopes, the release key signs the
// manifest. Never the same key (see "the two keys are never mixed").
const actionKey = generateKeyPairSync('ed25519');
const releaseKey = generateKeyPairSync('ed25519');
const pkcs8 = (k: { privateKey: KeyObject }) =>
  k.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const enabled = {
  GUARDIAN_ACTIONS_ENABLED: 'true',
  GUARDIAN_ACTION_SIGNING_KEY: pkcs8(actionKey),
  GUARDIAN_ACTION_KEY_ID: 'action-1',
  GUARDIAN_RELEASE_SIGNING_KEY: pkcs8(releaseKey),
  GUARDIAN_RELEASE_KEY_ID: 'release-1',
  GUARDIAN_POLL_HOLD_MS: '1000',
};

/** Stands in for Firebase: the token is a JSON identity (with its auth_time), or "bad". */
const fakeGoogle = async (idToken: string): Promise<GoogleIdentity> => {
  if (idToken.startsWith('bad')) throw new GoogleTokenError('bad signature');
  return JSON.parse(Buffer.from(idToken, 'base64url').toString()) as GoogleIdentity;
};
const googleToken = (id: Partial<GoogleIdentity>) =>
  Buffer.from(
    JSON.stringify({
      uid: randomUUID(),
      email: 'x@test.invalid',
      name: 'Grace',
      picture: null,
      authTime: Date.now(),
      issuedAt: Date.now(),
      ...id,
    }),
  ).toString('base64url');

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ env: enabled, google: fakeGoogle });
});
afterAll(async () => {
  await t.close();
});

const health = () => ({
  schema: 1,
  at: new Date().toISOString(),
  guardian: { version: '1.0.0', pid: 42 },
  condition: 'ok',
  desired: { state: 'running' },
  agent: { state: 'held', pid: 7, version: '3.17.0' },
  supervisor: { state: 'held', pid: 8 },
  installed: { version: '3.17.0' },
  lastKnownGood: { version: '3.16.0', at: new Date().toISOString() },
  sessionHosts: 0,
  diskFreeMb: 1024,
});
const nonce = () => randomBytes(16).toString('base64url');
function signed(key: KeyObject, body: Record<string, unknown>) {
  const payload = JSON.stringify(body);
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
}
const post = (app: TestApp, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.app.inject({ method: 'POST', url, payload: payload as object, headers });
const get = (app: TestApp, url: string, headers: Record<string, string> = {}) =>
  app.app.inject({ method: 'GET', url, headers });

const stepUp = (cookie: string, body: unknown, app: TestApp = t) =>
  post(app, '/auth/step-up', body, browser(cookie));
/** A step-up by password; the token. */
async function freshToken(u: { cookie: string; password: string }, app: TestApp = t) {
  const r = await stepUp(u.cookie, { method: 'password', password: u.password }, app);
  expect(r.statusCode).toBe(200);
  return StepUpResponse.parse(r.json()).stepUpToken;
}

/** A paired PC with a Guardian that has reported once; for a new user unless an owner is given. */
async function pcWithGuardian(app: TestApp = t, owner?: Awaited<ReturnType<typeof createUserWithSession>>) {
  const u = owner ?? (await createUserWithSession(app.ctx));
  const d = await pairDevice(app, u.cookie);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const reg = await post(
    app,
    '/agent/guardian/key',
    {
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      guardianVersion: '1.0.0',
    },
    { authorization: deviceAuthHeader(d.deviceId, d.deviceSecret) },
  );
  expect(reg.statusCode).toBe(204);
  const hb = await post(
    app,
    '/guardian/heartbeat',
    signed(privateKey, {
      deviceId: d.deviceId,
      ts: new Date().toISOString(),
      nonce: nonce(),
      health: health(),
    }),
  );
  expect(hb.statusCode).toBe(200);
  const deviceId = d.deviceId;
  return {
    u,
    deviceId,
    key: privateKey,
    repair: (
      body: Record<string, unknown>,
      cookie = u.cookie,
      idempotencyKey: string = randomUUID(),
      on: TestApp = app,
    ) => post(on, `/devices/${deviceId}/guardian/repairs`, { idempotencyKey, ...body }, browser(cookie)),
    action: (type: string) =>
      post(
        app,
        `/devices/${deviceId}/guardian/actions`,
        { type, idempotencyKey: randomUUID() },
        browser(u.cookie),
      ),
    list: async () => {
      const r = await get(app, `/devices/${deviceId}/guardian/actions`, browser(u.cookie));
      expect(r.statusCode).toBe(200);
      return (r.json() as { actions: unknown[] }).actions.map((a) => GuardianActionView.parse(a));
    },
    poll: () =>
      post(
        app,
        '/guardian/actions/poll',
        signed(privateKey, { deviceId, ts: new Date().toISOString(), nonce: nonce(), kind: 'poll' }),
      ),
  };
}

/** The signed actions of a poll answer, each checked against the API's ACTION public key. */
function signedActions(res: { statusCode: number; json: () => unknown }) {
  expect(res.statusCode).toBe(200);
  return GuardianPollResponse.parse(res.json()).actions.map((a) => {
    expect(verify(null, Buffer.from(a.action), actionKey.publicKey, Buffer.from(a.signature, 'base64'))).toBe(
      true,
    );
    return a;
  });
}
const repairEnvelopes = (res: { statusCode: number; json: () => unknown }) =>
  signedActions(res).map((a) => GuardianRepairEnvelope.parse(JSON.parse(a.action)));

async function admin(app: TestApp = t) {
  const u = await createUserWithSession(app.ctx);
  await app.ctx.prisma.user.update({ where: { id: u.user.id }, data: { isAdmin: true } });
  return u;
}
const integrity = () => `sha512-${randomBytes(64).toString('base64')}`;
const addRelease = (cookie: string, body: Record<string, unknown>, app: TestApp = t) =>
  post(app, '/admin/releases', body, browser(cookie));
const addRuntime = (cookie: string, body: Record<string, unknown>, app: TestApp = t) =>
  post(app, '/admin/runtimes', body, browser(cookie));
/** A Node version no other test uses (three parts, each at most three digits). */
const nodeVersion = () =>
  `${100 + Math.floor(Math.random() * 900)}.${Math.floor(Math.random() * 1000)}.${Math.floor(Math.random() * 1000)}`;
const runtime = (node: string, platform = 'win32', arch = 'x64') => ({
  node,
  platform,
  arch,
  sha256: randomBytes(32).toString('hex'),
  size: 31_000_000,
  publishedAt: new Date().toISOString(),
});
const withdrawRuntime = (cookie: string, node: string, platform = 'win32', arch = 'x64', app: TestApp = t) =>
  post(app, `/admin/runtimes/${node}/${platform}/${arch}/withdraw`, {}, browser(cookie));
const readManifest = async (app: TestApp = t) => {
  const s = SignedReleaseManifest.parse((await get(app, '/releases/manifest')).json());
  expect(
    verify(null, Buffer.from(s.manifest), releaseKey.publicKey, Buffer.from(s.signature, 'base64')),
  ).toBe(true);
  return { text: s.manifest, manifest: ReleaseManifest.parse(JSON.parse(s.manifest)) };
};

describe('the switch', () => {
  it('off by default: every G3 route answers 404', async () => {
    const off = await startTestApp({ google: fakeGoogle });
    try {
      const u = await createUserWithSession(off.ctx);
      await off.ctx.prisma.user.update({ where: { id: u.user.id }, data: { isAdmin: true } });
      const d = await pairDevice(off, u.cookie);
      const calls = [
        stepUp(u.cookie, { method: 'password', password: u.password }, off),
        post(
          off,
          `/devices/${d.deviceId}/guardian/repairs`,
          { type: 'rollback', idempotencyKey: randomUUID(), stepUpToken: randomToken() },
          browser(u.cookie),
        ),
        get(off, '/releases/manifest'),
        get(off, '/guardian/keys'),
        post(off, '/admin/releases/3.17.1/withdraw', {}, browser(u.cookie)),
        addRelease(
          u.cookie,
          { version: '3.17.1', integrity: integrity(), publishedAt: new Date().toISOString() },
          off,
        ),
        addRuntime(u.cookie, runtime('24.12.0'), off),
        withdrawRuntime(u.cookie, '24.12.0', 'win32', 'x64', off),
        post(
          off,
          `/devices/${d.deviceId}/guardian/repairs`,
          {
            type: 'provision-runtime',
            params: { node: '24.12.0' },
            idempotencyKey: randomUUID(),
            stepUpToken: randomToken(),
          },
          browser(u.cookie),
        ),
      ];
      for (const r of await Promise.all(calls)) expect(r.statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });

  it('on without a valid, separate release key: the API refuses to start (and never prints a key)', () => {
    const base = {
      ...process.env,
      WEB_ORIGINS: 'http://localhost:3000',
      GUARDIAN_ACTIONS_ENABLED: 'true',
      GUARDIAN_ACTION_SIGNING_KEY: pkcs8(actionKey),
      GUARDIAN_ACTION_KEY_ID: 'action-1',
    };
    expect(() => loadEnv({ ...base, GUARDIAN_RELEASE_KEY_ID: 'release-1' })).toThrow(
      /GUARDIAN_RELEASE_SIGNING_KEY: required/,
    );
    expect(() =>
      loadEnv({
        ...base,
        GUARDIAN_RELEASE_KEY_ID: 'release-1',
        GUARDIAN_RELEASE_SIGNING_KEY: 'bm90IGEga2V5',
      }),
    ).toThrow(EnvError);
    expect(() => loadEnv({ ...base, GUARDIAN_RELEASE_SIGNING_KEY: pkcs8(releaseKey) })).toThrow(
      /GUARDIAN_RELEASE_KEY_ID/,
    );
    let message = '';
    try {
      loadEnv({
        ...base,
        GUARDIAN_RELEASE_KEY_ID: 'release-1',
        GUARDIAN_RELEASE_SIGNING_KEY: pkcs8(actionKey),
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/GUARDIAN_RELEASE_SIGNING_KEY: must be a different key/);
    expect(message).not.toContain(pkcs8(actionKey).slice(0, 20));
    expect(
      loadEnv({
        ...base,
        GUARDIAN_RELEASE_KEY_ID: 'release-1',
        GUARDIAN_RELEASE_SIGNING_KEY: pkcs8(releaseKey),
      }),
    ).toMatchObject({ GUARDIAN_RELEASE_KEY_ID: 'release-1' });
  });
});

describe('step-up (a fresh sign-in)', () => {
  it('by password: a token for five minutes, audited without the token', async () => {
    const u = await createUserWithSession(t.ctx);
    const before = Date.now();
    const r = await stepUp(u.cookie, { method: 'password', password: u.password });
    expect(r.statusCode).toBe(200);
    const body = StepUpResponse.parse(r.json());
    expect(Buffer.from(body.stepUpToken, 'base64url').length).toBeGreaterThanOrEqual(32);
    const ttl = Date.parse(body.expiresAt) - before;
    expect(ttl).toBeGreaterThan(STEP_UP_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(STEP_UP_TTL_MS + 5_000);
    const audits = await t.ctx.prisma.auditLog.findMany({
      where: { userId: u.user.id, action: 'auth.step_up' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ method: 'password' });
    expect(JSON.stringify(audits[0])).not.toContain(body.stepUpToken);
    expect(JSON.stringify(audits[0])).not.toContain(sha256(body.stepUpToken));
    // Only the hash is kept, under the user.
    const keys = await t.ctx.redis.keys(`${t.ctx.env.REDIS_KEY_PREFIX}step-up:${u.user.id}:*`);
    const session = await t.ctx.prisma.authSession.findFirstOrThrow({ where: { userId: u.user.id } });
    // Bound to (user, login session): the key holds both, and only the token's hash.
    expect(keys).toEqual([
      `${t.ctx.env.REDIS_KEY_PREFIX}step-up:${u.user.id}:${session.id}:${sha256(body.stepUpToken)}`,
    ]);
    expect(audits[0]!.metadata).toMatchObject({ sessionId: session.id });
    const pttl = await t.ctx.redis.pttl(keys[0]!);
    expect(pttl).toBeGreaterThan(STEP_UP_TTL_MS - 5_000);
    expect(pttl).toBeLessThanOrEqual(STEP_UP_TTL_MS);
  });

  it('a wrong password is refused (401) and audited; ten in a row pause the account', async () => {
    const u = await createUserWithSession(t.ctx);
    const r = await stepUp(u.cookie, { method: 'password', password: 'not it' });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'invalid_credentials' });
    expect(
      await t.ctx.prisma.auditLog.count({ where: { userId: u.user.id, action: 'auth.step_up_failed' } }),
    ).toBe(1);
    const rate = `${t.ctx.env.REDIS_KEY_PREFIX}step-up-rate:${u.user.id}`;
    for (let i = 1; i < 10; i++) {
      // (Past the per-account five a minute, tested below.)
      await t.ctx.redis.del(rate);
      await stepUp(u.cookie, { method: 'password', password: 'not it' });
    }
    await t.ctx.redis.del(rate);
    const paused = await stepUp(u.cookie, { method: 'password', password: u.password });
    expect(paused.statusCode).toBe(429);
    expect(paused.json()).toMatchObject({ error: 'too_many_attempts' });
    // Each attempt audited, the refused one too.
    expect(
      await t.ctx.prisma.auditLog.count({ where: { userId: u.user.id, action: 'auth.step_up_failed' } }),
    ).toBe(11);
  });

  it('five attempts a minute per account, from any number of addresses', async () => {
    const u = await createUserWithSession(t.ctx);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (
          await t.app.inject({
            method: 'POST',
            url: '/auth/step-up',
            payload: { method: 'password', password: 'wrong' },
            headers: browser(u.cookie),
            remoteAddress: `10.0.0.${i + 1}`,
          })
        ).statusCode,
      );
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    // The right password doesn't get through the pause either.
    const right = await stepUp(u.cookie, { method: 'password', password: u.password });
    expect(right.json()).toMatchObject({ error: 'rate_limited' });
  });

  it('by Google: the same account, signed in a moment ago', async () => {
    const u = await createUserWithSession(t.ctx);
    const uid = randomUUID();
    await t.ctx.prisma.user.update({ where: { id: u.user.id }, data: { googleUid: uid } });
    const ok = await stepUp(u.cookie, {
      method: 'google',
      idToken: googleToken({ uid, email: u.user.email }),
    });
    expect(ok.statusCode).toBe(200);
    StepUpResponse.parse(ok.json());
    expect(
      (await t.ctx.prisma.auditLog.findFirst({ where: { userId: u.user.id, action: 'auth.step_up' } }))
        ?.metadata,
    ).toMatchObject({ method: 'google' });
    // Another Google account, even with this user's cookie.
    const other = await stepUp(u.cookie, { method: 'google', idToken: googleToken({ uid: randomUUID() }) });
    expect(other.statusCode).toBe(401);
    expect(other.json()).toMatchObject({ error: 'wrong_account' });
    // A token refreshed from an old sign-in is not a fresh sign-in.
    const stale = await stepUp(u.cookie, {
      method: 'google',
      idToken: googleToken({ uid, authTime: Date.now() - 10 * 60_000 }),
    });
    expect(stale.statusCode).toBe(401);
    expect(stale.json()).toMatchObject({ error: 'stale_google_sign_in' });
    // ...nor is an ID token issued long ago (iat), even with a recent auth_time.
    const oldToken = await stepUp(u.cookie, {
      method: 'google',
      idToken: googleToken({ uid, issuedAt: Date.now() - 10 * 60_000 }),
    });
    expect(oldToken.json()).toMatchObject({ error: 'stale_google_sign_in' });
    const bad = await stepUp(u.cookie, { method: 'google', idToken: 'bad-token-bad-token-bad' });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toMatchObject({ error: 'invalid_google_token' });
    // Every attempt is in the audit, failures with their reason.
    const failed = await t.ctx.prisma.auditLog.findMany({
      where: { userId: u.user.id, action: 'auth.step_up_failed' },
    });
    expect(failed.map((a) => (a.metadata as { reason: string }).reason).sort()).toEqual([
      'invalid_google_token',
      'stale_google_sign_in',
      'stale_google_sign_in',
      'wrong_account',
    ]);
  });

  it('by Google only with the linked Google account (not an email that matches)', async () => {
    const u = await createUserWithSession(t.ctx);
    const r = await stepUp(u.cookie, { method: 'google', idToken: googleToken({ email: u.user.email }) });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: 'method_unavailable' });
  });

  it('a Google-only account has no password to give', async () => {
    const u = await createUserWithSession(t.ctx);
    await t.ctx.prisma.user.update({
      where: { id: u.user.id },
      data: { passwordHash: null, googleUid: randomUUID() },
    });
    const r = await stepUp(u.cookie, { method: 'password', password: u.password });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: 'method_unavailable' });
  });

  it('needs a signed-in user on a trusted origin; five a minute per address', async () => {
    const u = await createUserWithSession(t.ctx);
    expect((await post(t, '/auth/step-up', { method: 'password', password: u.password })).statusCode).toBe(
      403,
    );
    expect((await stepUp('', { method: 'password', password: u.password })).statusCode).toBe(401);
    expect((await stepUp(u.cookie, { method: 'password' })).statusCode).toBe(400);
    const limited = await startTestApp({ env: enabled, google: fakeGoogle, rateLimits: true });
    try {
      const v = await createUserWithSession(limited.ctx);
      const codes: number[] = [];
      for (let i = 0; i < 6; i++)
        codes.push((await stepUp(v.cookie, { method: 'password', password: 'wrong' }, limited)).statusCode);
      expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    } finally {
      await limited.close();
    }
  });
});

describe('repairs, from the app to the Guardian', () => {
  it('without a step-up nothing is queued: 401 fresh_sign_in_required', async () => {
    const p = await pcWithGuardian();
    const r = await p.repair({ type: 'rollback', stepUpToken: randomToken() });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'fresh_sign_in_required' });
    expect(await p.list()).toEqual([]);
    // A token of the wrong shape is simply invalid.
    expect((await p.repair({ type: 'rollback', stepUpToken: 'short' })).statusCode).toBe(400);
  });

  it('with one: queued, listed, delivered as a signed repair envelope with stepUpAt; the token serves again', async () => {
    const p = await pcWithGuardian();
    const before = Date.now();
    const token = await freshToken(p.u);
    const c = await p.repair({ type: 'rollback', stepUpToken: token });
    expect(c.statusCode).toBe(201);
    const view = GuardianActionView.parse(c.json().action);
    expect(view).toMatchObject({ type: 'rollback', status: 'pending' });
    // The same window, another repair (fix-api-url is not restart-class, so no gap applies).
    const again = await p.repair({ type: 'fix-api-url', stepUpToken: token });
    expect(again.statusCode).toBe(201);
    expect((await p.list()).map((a) => a.type)).toEqual(['fix-api-url', 'rollback']);

    const envs = repairEnvelopes(await p.poll());
    expect(envs.map((e) => e.type)).toEqual(['rollback', 'fix-api-url']);
    const [env] = envs;
    expect(env).toMatchObject({
      v: 1,
      actionId: view.id,
      deviceId: p.deviceId,
      type: 'rollback',
      params: {},
      requestedBy: p.u.user.id,
      keyId: 'action-1',
    });
    const stepUpAt = Date.parse(env!.stepUpAt);
    expect(stepUpAt).toBeGreaterThanOrEqual(before - 1000);
    expect(stepUpAt).toBeLessThanOrEqual(Date.parse(env!.issuedAt));
    // Audited with type and params, never the token.
    const audits = await t.ctx.prisma.auditLog.findMany({
      where: { action: 'guardian.repair_requested', targetId: p.deviceId },
    });
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => (a.metadata as { type: string }).type).sort()).toEqual([
      'fix-api-url',
      'rollback',
    ]);
    expect(JSON.stringify(audits)).not.toContain(token);
    // Every use of the step-up is recorded: when it was made, and in which login session.
    const session = await t.ctx.prisma.authSession.findFirstOrThrow({ where: { userId: p.u.user.id } });
    for (const a of audits)
      expect(a.metadata).toMatchObject({ stepUpAt: env!.stepUpAt, stepUpSessionId: session.id });
  });

  it("a step-up is bound to the login session: another session's cookie can't use it", async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const other = randomToken();
    await t.ctx.prisma.authSession.create({
      data: { userId: p.u.user.id, tokenHash: sha256(other), expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const r = await p.repair({ type: 'rollback', stepUpToken: token }, `pocket_agent_session=${other}`);
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'fresh_sign_in_required' });
    // And to the user: the same token under another user is unknown.
    const q = await pcWithGuardian();
    expect((await q.repair({ type: 'rollback', stepUpToken: token })).statusCode).toBe(401);
    expect(await p.list()).toEqual([]);
  });

  it('a step-up expires', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const [key] = await t.ctx.redis.keys(`${t.ctx.env.REDIS_KEY_PREFIX}step-up:${p.u.user.id}:*`);
    // Redis keeps the clock: the token's remaining life is cut to nothing.
    await t.ctx.redis.pexpire(key!, 1);
    await new Promise((r) => setTimeout(r, 30));
    const r = await p.repair({ type: 'rollback', stepUpToken: token });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'fresh_sign_in_required' });
  });

  it('reinstall and update: a version, and one the signed manifest lists', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const none = await p.repair({ type: 'reinstall', stepUpToken: token });
    expect(none.statusCode).toBe(400);
    expect(none.json()).toMatchObject({ error: 'version_required' });
    const version = `3.${Math.floor(Math.random() * 1_000_000)}.1`;
    const unknown = await p.repair({ type: 'update', params: { version }, stepUpToken: token });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json()).toMatchObject({ error: 'unknown_version' });
    expect(
      (await p.repair({ type: 'update', params: { version: 'latest' }, stepUpToken: token })).statusCode,
    ).toBe(400);

    const a = await admin();
    const sha = integrity();
    expect(
      (await addRelease(a.cookie, { version, integrity: sha, publishedAt: new Date().toISOString() }))
        .statusCode,
    ).toBe(201);
    const ok = await p.repair({ type: 'update', params: { version }, stepUpToken: token });
    expect(ok.statusCode).toBe(201);
    const [env] = repairEnvelopes(await p.poll());
    expect(env).toMatchObject({ type: 'update', params: { version } });
    // A reinstall is restart-class too: an update was just queued.
    const r = await p.repair({ type: 'reinstall', params: { version }, stepUpToken: token });
    expect(r.statusCode).toBe(429);
    expect(r.json()).toMatchObject({ error: 'guardian_restart_rate_limited' });
    // A withdrawn version is refused outright.
    const w = await t.app.inject({
      method: 'POST',
      url: `/admin/releases/${version}/withdraw`,
      headers: browser(a.cookie),
    });
    expect(w.statusCode).toBe(200);
    expect(w.json()).toMatchObject({ release: { version, withdrawn: true } });
    const pulled = await p.repair({ type: 'reinstall', params: { version }, stepUpToken: token });
    expect(pulled.statusCode).toBe(409);
    expect(pulled.json()).toMatchObject({ error: 'withdrawn_version' });
  });

  it('reset-state-file: only an allow-listed file', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const secret = await p.repair({
      type: 'reset-state-file',
      params: { file: 'credentials.dpapi' },
      stepUpToken: token,
    });
    expect(secret.statusCode).toBe(400);
    expect(secret.json()).toMatchObject({ error: 'invalid_request' });
    const traversal = await p.repair({
      type: 'reset-state-file',
      params: { file: '../credentials.dpapi' },
      stepUpToken: token,
    });
    expect(traversal.statusCode).toBe(400);
    const none = await p.repair({ type: 'reset-state-file', stepUpToken: token });
    expect(none.statusCode).toBe(400);
    expect(none.json()).toMatchObject({ error: 'file_required' });
    const ok = await p.repair({
      type: 'reset-state-file',
      params: { file: 'desired-state.json', version: '1.2.3' },
      stepUpToken: token,
    });
    expect(ok.statusCode).toBe(201);
    const [env] = repairEnvelopes(await p.poll());
    expect(env).toMatchObject({ type: 'reset-state-file', params: { file: 'desired-state.json' } });
    expect(env!.params).not.toHaveProperty('version');
    expect(await p.list()).toHaveLength(1);
  });

  it('rollback, reinstall and update count as restarts for the one-a-minute gap, both ways', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    expect((await p.repair({ type: 'rollback', stepUpToken: token })).statusCode).toBe(201);
    const restart = await p.action('restart');
    expect(restart.statusCode).toBe(429);
    expect(restart.json()).toMatchObject({ error: 'guardian_restart_rate_limited' });
    expect((await p.action('status')).statusCode).toBe(201);
    const q = await pcWithGuardian();
    const token2 = await freshToken(q.u);
    expect((await q.action('stop')).statusCode).toBe(201);
    expect((await q.repair({ type: 'rollback', stepUpToken: token2 })).statusCode).toBe(429);
    expect((await q.repair({ type: 'fix-api-url', stepUpToken: token2 })).statusCode).toBe(201);
    // One history for both kinds.
    expect((await q.list()).map((a) => a.type)).toEqual(['fix-api-url', 'stop']);
  });

  it('the same refusals as G2: an unreachable Guardian gets nothing queued', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    await t.ctx.prisma.device.update({
      where: { id: p.deviceId },
      data: { guardianSeenAt: new Date(Date.now() - 60 * 60_000) },
    });
    const r = await p.repair({ type: 'rollback', stepUpToken: token });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'guardian_unreachable' });
  });

  it('idempotent per request id, across both routes', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const key = randomUUID();
    const a = await p.repair({ type: 'fix-api-url', stepUpToken: token }, p.u.cookie, key);
    const b = await p.repair({ type: 'fix-api-url', stepUpToken: token }, p.u.cookie, key);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().action.id).toBe(a.json().action.id);
    expect((await p.repair({ type: 'rollback', stepUpToken: token }, p.u.cookie, key)).statusCode).toBe(409);
    const g2 = await post(
      t,
      `/devices/${p.deviceId}/guardian/actions`,
      { type: 'status', idempotencyKey: key },
      browser(p.u.cookie),
    );
    expect(g2.statusCode).toBe(409);
    expect(await p.list()).toHaveLength(1);
  });

  it('a repair row without its step-up is refused, never signed', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    const id = GuardianActionView.parse(
      (await p.repair({ type: 'rollback', stepUpToken: token })).json().action,
    ).id;
    await t.ctx.prisma.guardianAction.update({ where: { id }, data: { stepUpAt: null } });
    expect(signedActions(await p.poll())).toEqual([]);
    expect((await p.list())[0]).toMatchObject({ id, status: 'refused' });
  });
});

describe('the release manifest', () => {
  it('an admin adds a release; the manifest lists it, signed by the release key', async () => {
    const a = await admin();
    const u = await createUserWithSession(t.ctx);
    const version = `4.${Math.floor(Math.random() * 1_000_000)}.0`;
    const sha = integrity();
    const publishedAt = new Date().toISOString();
    const entry = { version, integrity: sha, publishedAt, minFrom: '3.15.0' };
    expect((await addRelease(u.cookie, entry)).statusCode).toBe(403);
    expect((await post(t, '/admin/releases', entry, { origin: 'http://localhost:3000' })).statusCode).toBe(
      401,
    );
    expect((await post(t, '/admin/releases', entry, { cookie: a.cookie })).statusCode).toBe(403); // no origin
    // Withdrawn is not set by publishing (only by the withdraw route); unknown fields are refused.
    expect((await addRelease(a.cookie, { ...entry, withdrawn: true })).statusCode).toBe(400);
    expect((await addRelease(a.cookie, { ...entry, integrity: 'sha256-abc' })).statusCode).toBe(400);
    const added = await addRelease(a.cookie, entry);
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ release: { ...entry, withdrawn: false } });
    // Again, identical: fine. Changed: refused (a published version never changes).
    expect((await addRelease(a.cookie, entry)).statusCode).toBe(200);
    const changed = await addRelease(a.cookie, { ...entry, integrity: integrity() });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ error: 'version_exists' });
    expect(await t.ctx.prisma.auditLog.count({ where: { userId: a.user.id, action: 'release.added' } })).toBe(
      1,
    );

    const r = await get(t, '/releases/manifest');
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('public, max-age=60');
    const signedManifest = SignedReleaseManifest.parse(r.json());
    expect(signedManifest.keyId).toBe('release-1');
    const sig = Buffer.from(signedManifest.signature, 'base64');
    expect(verify(null, Buffer.from(signedManifest.manifest), releaseKey.publicKey, sig)).toBe(true);
    const manifest = ReleaseManifest.parse(JSON.parse(signedManifest.manifest));
    expect(manifest).toMatchObject({ kind: 'release-manifest', v: 1, package: '@mrcodium/pocket-agent' });
    expect(signedManifest.manifest.startsWith('{"kind":"release-manifest",')).toBe(true);
    expect(manifest.releases).toContainEqual({ ...entry, withdrawn: false });
    // No runtime added yet (the runtime tests come later in this file): the signed text has no
    // `runtimes` key at all, exactly the shape every Guardian released so far was built against.
    if ((await t.ctx.prisma.runtimeManifestEntry.count()) === 0) {
      expect(signedManifest.manifest).not.toContain('"runtimes"');
      expect(Object.keys(JSON.parse(signedManifest.manifest) as object)).toEqual([
        'kind',
        'v',
        'package',
        'issuedAt',
        'releases',
      ]);
    }
    expect(Math.abs(Date.parse(manifest.issuedAt) - Date.now())).toBeLessThan(70_000);
    // The signature covers the exact text.
    expect(verify(null, Buffer.from(signedManifest.manifest + ' '), releaseKey.publicKey, sig)).toBe(false);
    // Cached: the same text (and issuedAt) within the minute.
    expect(SignedReleaseManifest.parse((await get(t, '/releases/manifest')).json()).manifest).toBe(
      signedManifest.manifest,
    );
  });

  it('a withdrawn release stays in the manifest, marked; withdrawing is audited once', async () => {
    const a = await admin();
    const version = `5.${Math.floor(Math.random() * 1_000_000)}.0`;
    const entry = { version, integrity: integrity(), publishedAt: new Date().toISOString() };
    expect((await addRelease(a.cookie, entry)).statusCode).toBe(201);
    const withdraw = () =>
      t.app.inject({
        method: 'POST',
        url: `/admin/releases/${version}/withdraw`,
        headers: browser(a.cookie),
      });
    expect((await withdraw()).statusCode).toBe(200);
    expect((await withdraw()).statusCode).toBe(200);
    expect(
      await t.ctx.prisma.auditLog.count({ where: { userId: a.user.id, action: 'release.withdrawn' } }),
    ).toBe(1);
    // Re-publishing it doesn't bring it back.
    expect((await addRelease(a.cookie, entry)).json()).toMatchObject({ release: { withdrawn: true } });
    const m = ReleaseManifest.parse(
      JSON.parse(SignedReleaseManifest.parse((await get(t, '/releases/manifest')).json()).manifest),
    );
    expect(m.releases.find((r) => r.version === version)).toMatchObject({ withdrawn: true });
    const missing = await t.app.inject({
      method: 'POST',
      url: '/admin/releases/9.9.9-none/withdraw',
      headers: browser(a.cookie),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('GET /guardian/keys: the public keys only, newest action key first', async () => {
    const r = await get(t, '/guardian/keys');
    expect(r.statusCode).toBe(200);
    const keys = GuardianKeysResponse.parse(r.json());
    const spki = (k: { publicKey: KeyObject }) =>
      k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    expect(keys).toEqual({
      actions: [{ keyId: 'action-1', publicKey: spki(actionKey) }],
      release: [{ keyId: 'release-1', publicKey: spki(releaseKey) }],
    });
    expect(r.body).not.toContain(pkcs8(actionKey).slice(0, 40));
    expect(r.body).not.toContain(pkcs8(releaseKey).slice(0, 40));
    // With a key list: every key, the signing one first; envelopes carry the first key's id.
    const older = generateKeyPairSync('ed25519');
    const rotated = await startTestApp({
      env: {
        ...enabled,
        GUARDIAN_ACTION_SIGNING_KEYS: JSON.stringify([
          { keyId: 'action-2', privateKey: pkcs8(older) },
          { keyId: 'action-1', privateKey: pkcs8(actionKey) },
        ]),
      },
    });
    try {
      const k = GuardianKeysResponse.parse((await get(rotated, '/guardian/keys')).json());
      expect(k.actions.map((x) => x.keyId)).toEqual(['action-2', 'action-1']);
      const p = await pcWithGuardian(rotated);
      expect((await p.action('status')).statusCode).toBe(201);
      const [a] = GuardianPollResponse.parse((await p.poll()).json()).actions;
      expect(JSON.parse(a!.action)).toMatchObject({ keyId: 'action-2' });
      expect(verify(null, Buffer.from(a!.action), older.publicKey, Buffer.from(a!.signature, 'base64'))).toBe(
        true,
      );
    } finally {
      await rotated.close();
    }
  });

  it('the two keys are never mixed', async () => {
    const p = await pcWithGuardian();
    const token = await freshToken(p.u);
    expect((await p.repair({ type: 'rollback', stepUpToken: token })).statusCode).toBe(201);
    const [action] = signedActions(await p.poll());
    const actionSig = Buffer.from(action!.signature, 'base64');
    // The envelope passes for the action key, not for the release key.
    expect(verify(null, Buffer.from(action!.action), actionKey.publicKey, actionSig)).toBe(true);
    expect(verify(null, Buffer.from(action!.action), releaseKey.publicKey, actionSig)).toBe(false);
    GuardianActionEnvelope.omit({ type: true }).parse(JSON.parse(action!.action));
    // The manifest passes for the release key, not for the action key.
    const m = SignedReleaseManifest.parse((await get(t, '/releases/manifest')).json());
    const manifestSig = Buffer.from(m.signature, 'base64');
    expect(verify(null, Buffer.from(m.manifest), releaseKey.publicKey, manifestSig)).toBe(true);
    expect(verify(null, Buffer.from(m.manifest), actionKey.publicKey, manifestSig)).toBe(false);
    // A manifest someone signed with the action key, or an action signed with the release key,
    // fails the check a Guardian makes.
    const forgedManifest = sign(null, Buffer.from(m.manifest), actionKey.privateKey);
    expect(verify(null, Buffer.from(m.manifest), releaseKey.publicKey, forgedManifest)).toBe(false);
    const forgedAction = sign(null, Buffer.from(action!.action), releaseKey.privateKey);
    expect(verify(null, Buffer.from(action!.action), actionKey.publicKey, forgedAction)).toBe(false);
  });
});

describe('pinned Node runtimes (provision-runtime)', () => {
  it('an admin adds a runtime (append only, audited); the signed manifest lists it after the releases', async () => {
    const a = await admin();
    const u = await createUserWithSession(t.ctx);
    const node = nodeVersion();
    const entry = runtime(node);
    const url = nodeRuntimeUrl(node, 'win32', 'x64');
    expect(url).toBe(`https://nodejs.org/dist/v${node}/node-v${node}-win-x64.zip`);
    // Admins only, on a trusted origin.
    expect((await addRuntime(u.cookie, entry)).statusCode).toBe(403);
    expect((await post(t, '/admin/runtimes', entry, { origin: 'http://localhost:3000' })).statusCode).toBe(
      401,
    );
    expect((await post(t, '/admin/runtimes', entry, { cookie: a.cookie })).statusCode).toBe(403);
    // Shape: withdrawn can't be set, unknown fields, bad hashes, versions and platforms are refused.
    for (const bad of [
      { ...entry, withdrawn: true },
      { ...entry, extra: 1 },
      { ...entry, sha256: entry.sha256.toUpperCase() },
      { ...entry, sha256: `sha256-${entry.sha256}` },
      { ...entry, node: `v${node}` },
      { ...entry, node: '24.0.0-rc.1' },
      { ...entry, platform: 'windows' },
      { ...entry, arch: 'ia32' },
      { ...entry, size: 0 },
      { ...entry, size: 201 * 1024 * 1024 },
    ])
      expect((await addRuntime(a.cookie, bad)).statusCode).toBe(400);
    // Only nodejs.org's own file for exactly this build.
    for (const other of [
      `https://example.com/dist/v${node}/node-v${node}-win-x64.zip`,
      `http://nodejs.org/dist/v${node}/node-v${node}-win-x64.zip`,
      `https://nodejs.org/dist/v${node}/node-v${node}-win-arm64.zip`,
      `https://nodejs.org/dist/v${node}/node-v${node}-win-x64.7z`,
    ]) {
      const r = await addRuntime(a.cookie, { ...entry, url: other });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toMatchObject({ error: 'invalid_url' });
    }
    const added = await addRuntime(a.cookie, { ...entry, url });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ runtime: { ...entry, url, withdrawn: false } });
    // The same again (with or without the url): fine. Changed: refused.
    expect((await addRuntime(a.cookie, entry)).statusCode).toBe(200);
    const changed = await addRuntime(a.cookie, { ...entry, sha256: randomBytes(32).toString('hex') });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ error: 'runtime_exists' });
    expect((await addRuntime(a.cookie, { ...entry, size: entry.size + 1 })).statusCode).toBe(409);
    // Another platform or arch of the same version is another entry.
    const linux = runtime(node, 'linux', 'arm64');
    const l = await addRuntime(a.cookie, linux);
    expect(l.statusCode).toBe(201);
    expect(l.json()).toMatchObject({
      runtime: { url: `https://nodejs.org/dist/v${node}/node-v${node}-linux-arm64.tar.gz` },
    });
    const audits = await t.ctx.prisma.auditLog.findMany({
      where: { userId: a.user.id, action: 'runtime.added' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      targetType: 'runtime',
      metadata: { node, platform: 'win32', arch: 'x64', url, sha256: entry.sha256, size: entry.size },
    });

    const { text, manifest } = await readManifest();
    expect(text.startsWith('{"kind":"release-manifest",')).toBe(true);
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      'kind',
      'v',
      'package',
      'issuedAt',
      'releases',
      'runtimes',
    ]);
    expect(manifest.runtimes).toContainEqual({ ...entry, url, withdrawn: false });
    expect(manifest.runtimes).toContainEqual({
      ...linux,
      url: nodeRuntimeUrl(node, 'linux', 'arm64'),
      withdrawn: false,
    });
  });

  it('a withdrawn runtime stays in the manifest, marked; withdrawing is audited once', async () => {
    const a = await admin();
    const node = nodeVersion();
    const entry = runtime(node);
    expect((await addRuntime(a.cookie, entry)).statusCode).toBe(201);
    const w = await withdrawRuntime(a.cookie, node);
    expect(w.statusCode).toBe(200);
    expect(w.json()).toMatchObject({ runtime: { node, platform: 'win32', arch: 'x64', withdrawn: true } });
    expect((await withdrawRuntime(a.cookie, node)).statusCode).toBe(200);
    expect(
      await t.ctx.prisma.auditLog.count({ where: { userId: a.user.id, action: 'runtime.withdrawn' } }),
    ).toBe(1);
    // Re-adding it doesn't bring it back.
    expect((await addRuntime(a.cookie, entry)).json()).toMatchObject({ runtime: { withdrawn: true } });
    const { manifest } = await readManifest();
    expect(manifest.runtimes?.find((r) => r.node === node)).toMatchObject({ withdrawn: true });
    // Unknown, or not a runtime path at all.
    expect((await withdrawRuntime(a.cookie, node, 'linux', 'x64')).statusCode).toBe(404);
    expect((await withdrawRuntime(a.cookie, 'latest')).statusCode).toBe(404);
    expect((await withdrawRuntime(a.cookie, node, 'windows')).statusCode).toBe(404);
    const u = await createUserWithSession(t.ctx);
    expect((await withdrawRuntime(u.cookie, node)).statusCode).toBe(403);
  });

  it('the repair: a fresh sign-in, a Node version the manifest lists for this PC, signed as {node} only', async () => {
    const p = await pcWithGuardian();
    const a = await admin();
    // Without a step-up: 401, as every repair.
    const noStepUp = await p.repair({
      type: 'provision-runtime',
      params: { node: '24.12.0' },
      stepUpToken: randomToken(),
    });
    expect(noStepUp.statusCode).toBe(401);
    expect(noStepUp.json()).toMatchObject({ error: 'fresh_sign_in_required' });
    const token = await freshToken(p.u);
    const none = await p.repair({ type: 'provision-runtime', stepUpToken: token });
    expect(none.statusCode).toBe(400);
    expect(none.json()).toMatchObject({ error: 'node_required' });
    for (const bad of ['latest', 'v24.12.0', '24.12', '24.12.0-rc.1'])
      expect(
        (await p.repair({ type: 'provision-runtime', params: { node: bad }, stepUpToken: token })).statusCode,
      ).toBe(400);
    const node = nodeVersion();
    const unknown = await p.repair({ type: 'provision-runtime', params: { node }, stepUpToken: token });
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json()).toMatchObject({ error: 'unknown_runtime' });
    // Listed for another system only (this PC is Windows): still unknown here.
    expect((await addRuntime(a.cookie, runtime(node, 'linux', 'x64'))).statusCode).toBe(201);
    const otherOs = await p.repair({ type: 'provision-runtime', params: { node }, stepUpToken: token });
    expect(otherOs.statusCode).toBe(409);
    expect(otherOs.json()).toMatchObject({ error: 'unknown_runtime' });
    expect((await addRuntime(a.cookie, runtime(node, 'win32', 'arm64'))).statusCode).toBe(201);

    // Listed: queued, and delivered as a repair envelope with only {node} (other params dropped).
    const ok = await p.repair({
      type: 'provision-runtime',
      params: { node, version: '3.18.2' },
      stepUpToken: token,
    });
    expect(ok.statusCode).toBe(201);
    const audit = await t.ctx.prisma.auditLog.findFirst({
      where: { userId: p.u.user.id, action: 'guardian.repair_requested' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.metadata).toMatchObject({ type: 'provision-runtime', params: { node } });
    const [env] = repairEnvelopes(await p.poll());
    expect(env).toMatchObject({ type: 'provision-runtime', params: { node } });
    expect(env!.params).toEqual({ node });
    expect(typeof env!.stepUpAt).toBe('string');
    // Restart-class: it re-points the supervisor and restarts the agent.
    const restart = await p.action('restart');
    expect(restart.statusCode).toBe(429);
    expect(restart.json()).toMatchObject({ error: 'guardian_restart_rate_limited' });

    // Withdrawn for every arch of this system: refused outright.
    expect((await withdrawRuntime(a.cookie, node, 'win32', 'arm64')).statusCode).toBe(200);
    const q = await pcWithGuardian(t, p.u);
    const pulled = await q.repair({ type: 'provision-runtime', params: { node }, stepUpToken: token });
    expect(pulled.statusCode).toBe(409);
    expect(pulled.json()).toMatchObject({ error: 'withdrawn_runtime' });
  });

  it('GUARDIAN_ACTIONS_DEVICES: provision-runtime only on a listed PC; admin runtimes stay global', async () => {
    const beta = await startTestApp({ env: { ...enabled, GUARDIAN_ACTIONS_DEVICES: randomUUID() } });
    try {
      const owner = await createUserWithSession(beta.ctx);
      const allowed = await pcWithGuardian(beta, owner);
      const other = await pcWithGuardian(beta, owner);
      beta.ctx.env.GUARDIAN_ACTIONS_DEVICES!.add(allowed.deviceId);
      const a = await admin(beta);
      const node = nodeVersion();
      expect((await addRuntime(a.cookie, runtime(node), beta)).statusCode).toBe(201);
      const token = await freshToken(owner, beta);
      const body = { type: 'provision-runtime', params: { node }, stepUpToken: token };
      expect((await other.repair(body)).statusCode).toBe(404);
      expect((await allowed.repair(body)).statusCode).toBe(201);
      expect(repairEnvelopes(await allowed.poll()).map((e) => e.type)).toEqual(['provision-runtime']);
    } finally {
      await beta.close();
    }
  });
});

describe('GUARDIAN_ACTIONS_DEVICES (a controlled beta)', () => {
  let beta: TestApp;
  let list: Set<string>;
  beforeAll(async () => {
    beta = await startTestApp({
      env: { ...enabled, GUARDIAN_ACTIONS_DEVICES: randomUUID() },
      google: fakeGoogle,
    });
    list = beta.ctx.env.GUARDIAN_ACTIONS_DEVICES!;
  });
  afterAll(async () => {
    await beta.close();
  });

  it('a repair only on a listed PC; the step-up, manifest, keys and admin releases stay global', async () => {
    const owner = await createUserWithSession(beta.ctx);
    const allowed = await pcWithGuardian(beta, owner);
    const sibling = await pcWithGuardian(beta, owner);
    const stranger = await pcWithGuardian(beta);
    list.add(allowed.deviceId);
    const offBody = (await get(beta, '/no-such-route')).json();
    expect(offBody).toEqual({ error: 'not_found' });

    // The step-up works for every user, a listed PC or not (its token is only usable on one).
    const token = await freshToken(owner, beta);
    const strangerToken = await freshToken(stranger.u, beta);

    const ok = await allowed.repair({ type: 'rollback', stepUpToken: token });
    expect(ok.statusCode).toBe(201);
    expect(repairEnvelopes(await allowed.poll()).map((e) => e.type)).toEqual(['rollback']);

    for (const [p, tok] of [
      [sibling, token],
      [stranger, strangerToken],
    ] as const) {
      for (const r of [
        await p.repair({ type: 'rollback', stepUpToken: tok }),
        await p.action('status'),
        await get(beta, `/devices/${p.deviceId}/guardian/actions`, browser(p.u.cookie)),
        await p.poll(),
      ]) {
        expect(r.statusCode).toBe(404);
        expect(r.json()).toEqual(offBody);
      }
    }
    expect(
      await beta.ctx.prisma.guardianAction.count({
        where: { deviceId: { in: [sibling.deviceId, stranger.deviceId] } },
      }),
    ).toBe(0);

    expect((await get(beta, '/releases/manifest')).statusCode).toBe(200);
    expect(GuardianKeysResponse.safeParse((await get(beta, '/guardian/keys')).json()).success).toBe(true);
    const a = await admin(beta);
    const added = await addRelease(
      a.cookie,
      { version: `9.${Date.now() % 1000}.0`, integrity: integrity(), publishedAt: new Date().toISOString() },
      beta,
    );
    expect(added.statusCode).toBe(201);
  });

  it('unset: a repair on any PC of the user', async () => {
    expect(t.ctx.env.GUARDIAN_ACTIONS_DEVICES).toBeUndefined();
    const owner = await createUserWithSession(t.ctx);
    const token = await freshToken(owner);
    for (const p of [await pcWithGuardian(t, owner), await pcWithGuardian(t, owner)]) {
      expect((await p.repair({ type: 'rollback', stepUpToken: token })).statusCode).toBe(201);
      expect(repairEnvelopes(await p.poll())).toHaveLength(1);
    }
  });
});
