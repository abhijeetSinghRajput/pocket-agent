import {
  deviceAuthHeader,
  GUARDIAN_DIAGNOSTICS_MAX_BYTES,
  GuardianActionEnvelope,
  GuardianActionView,
  GuardianPollResponse,
  GuardianRevocationStatement,
  GuardianView,
  SignedGuardianRevocation,
} from '@pocket-agent/protocol';
import { generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from '../src/env.js';
import {
  browser,
  createUserWithSession,
  fakePush,
  pairDevice,
  startTestApp,
  type TestApp,
} from './helpers.js';

// The API's action key, made for this run (as an environment secret would be), and the G3 release
// key the switch also requires (test/guardian-repairs.int.test.ts covers what it signs).
const server = generateKeyPairSync('ed25519');
const SIGNING_KEY = server.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const RELEASE_KEY = generateKeyPairSync('ed25519')
  .privateKey.export({ format: 'der', type: 'pkcs8' })
  .toString('base64');
const HOLD_MS = 3_000;
const shared = `pocket-agent-test:${randomUUID()}:`;
const enabled = {
  GUARDIAN_ACTIONS_ENABLED: 'true',
  GUARDIAN_ACTION_SIGNING_KEY: SIGNING_KEY,
  GUARDIAN_ACTION_KEY_ID: 'test-key-1',
  GUARDIAN_RELEASE_SIGNING_KEY: RELEASE_KEY,
  GUARDIAN_RELEASE_KEY_ID: 'test-release-1',
  GUARDIAN_POLL_HOLD_MS: String(HOLD_MS),
  // Every instance in this file shares Redis keys, as production instances do.
  REDIS_KEY_PREFIX: shared,
};

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp({ env: enabled });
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
  lastKnownGood: null,
  sessionHosts: 2,
  diskFreeMb: 1024,
});
const nonce = () => randomBytes(16).toString('base64url');
function signed(key: KeyObject, body: Record<string, unknown>) {
  const payload = JSON.stringify(body);
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
}
const post = (app: TestApp, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.app.inject({ method: 'POST', url, payload: payload as object, headers });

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
    d,
    deviceId,
    key: privateKey,
    create: (type: string, idempotencyKey: string = randomUUID(), on: TestApp = app) =>
      post(on, `/devices/${deviceId}/guardian/actions`, { type, idempotencyKey }, browser(u.cookie)),
    list: async () => {
      const r = await app.app.inject({
        method: 'GET',
        url: `/devices/${deviceId}/guardian/actions`,
        headers: browser(u.cookie),
      });
      expect(r.statusCode).toBe(200);
      return (r.json() as { actions: unknown[] }).actions.map((a) => GuardianActionView.parse(a));
    },
    pollBody: (over: Record<string, unknown> = {}, key: KeyObject = privateKey) =>
      signed(key, { deviceId, ts: new Date().toISOString(), nonce: nonce(), kind: 'poll', ...over }),
    poll: (over: Record<string, unknown> = {}, on: TestApp = app) =>
      post(
        on,
        '/guardian/actions/poll',
        signed(privateKey, {
          deviceId,
          ts: new Date().toISOString(),
          nonce: nonce(),
          kind: 'poll',
          ...over,
        }),
      ),
    result: (
      actionId: string,
      outcome = 'done',
      detail = 'Done.',
      key: KeyObject = privateKey,
      asDevice = deviceId,
    ) =>
      post(
        app,
        `/guardian/actions/${actionId}/result`,
        signed(key, {
          deviceId: asDevice,
          actionId,
          ts: new Date().toISOString(),
          nonce: nonce(),
          outcome,
          detail,
        }),
      ),
    /** The raw upload: the payload text as the body, the device and signature in headers. */
    diagnostics: (
      actionId: string,
      bundle: string,
      key: KeyObject = privateKey,
      asDevice = deviceId,
      headerDevice = asDevice,
    ) => {
      const s = signed(key, {
        deviceId: asDevice,
        actionId,
        ts: new Date().toISOString(),
        nonce: nonce(),
        bundle,
      });
      return rawUpload(app, actionId, s.payload, s.signature, headerDevice);
    },
  };
}

function rawUpload(app: TestApp, actionId: string, body: string | Buffer, signature: string, device: string) {
  return app.app.inject({
    method: 'POST',
    url: `/guardian/actions/${actionId}/diagnostics`,
    payload: body,
    headers: {
      'content-type': 'application/octet-stream',
      'x-pocket-device': device,
      'x-pocket-signature': signature,
    },
  });
}

/** The envelopes of a poll answer, each checked against the API's public key. */
function envelopes(res: { statusCode: number; json: () => unknown }) {
  expect(res.statusCode).toBe(200);
  const body = GuardianPollResponse.parse(res.json());
  return body.actions.map((a) => {
    expect(verify(null, Buffer.from(a.action), server.publicKey, Buffer.from(a.signature, 'base64'))).toBe(
      true,
    );
    return GuardianActionEnvelope.parse(JSON.parse(a.action));
  });
}

describe('the switch', () => {
  it('off by default: every G2 route answers 404', async () => {
    const off = await startTestApp();
    try {
      const u = await createUserWithSession(off.ctx);
      const d = await pairDevice(off, u.cookie);
      const id = randomUUID();
      const calls = [
        post(
          off,
          `/devices/${d.deviceId}/guardian/actions`,
          { type: 'status', idempotencyKey: id },
          browser(u.cookie),
        ),
        off.app.inject({
          method: 'GET',
          url: `/devices/${d.deviceId}/guardian/actions`,
          headers: browser(u.cookie),
        }),
        off.app.inject({
          method: 'GET',
          url: `/devices/${d.deviceId}/guardian/actions/${id}/diagnostics`,
          headers: browser(u.cookie),
        }),
        post(off, '/guardian/actions/poll', { payload: '{}', signature: 'x'.repeat(88) }),
        post(off, `/guardian/actions/${id}/result`, { payload: '{}', signature: 'x'.repeat(88) }),
        post(off, `/guardian/actions/${id}/diagnostics`, { payload: '{}', signature: 'x'.repeat(88) }),
      ];
      for (const r of await Promise.all(calls)) expect(r.statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });

  it('on without a valid action key: the API refuses to start (and never prints the key)', () => {
    const base = {
      ...process.env,
      WEB_ORIGINS: 'http://localhost:3000',
      GUARDIAN_ACTIONS_ENABLED: 'true',
      GUARDIAN_RELEASE_SIGNING_KEY: RELEASE_KEY,
      GUARDIAN_RELEASE_KEY_ID: 'test-release-1',
    };
    expect(() => loadEnv({ ...base, GUARDIAN_ACTION_KEY_ID: 'key-1' })).toThrow(
      /GUARDIAN_ACTION_SIGNING_KEY/,
    );
    expect(() =>
      loadEnv({ ...base, GUARDIAN_ACTION_KEY_ID: 'key-1', GUARDIAN_ACTION_SIGNING_KEY: 'bm90IGEga2V5' }),
    ).toThrow(EnvError);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    let message = '';
    try {
      loadEnv({ ...base, GUARDIAN_ACTION_KEY_ID: 'key-1', GUARDIAN_ACTION_SIGNING_KEY: ec });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/must be an Ed25519 key/);
    expect(message).not.toContain(ec.slice(0, 20));
    expect(() => loadEnv({ ...base, GUARDIAN_ACTION_SIGNING_KEY: SIGNING_KEY })).toThrow(
      /GUARDIAN_ACTION_KEY_ID/,
    );
    expect(
      loadEnv({ ...base, GUARDIAN_ACTION_KEY_ID: 'key-1', GUARDIAN_ACTION_SIGNING_KEY: SIGNING_KEY }),
    ).toMatchObject({
      GUARDIAN_ACTIONS_ENABLED: true,
    });
  });
});

describe('actions, from the app to the Guardian', () => {
  it('create, poll: the envelope is signed by the API key and the action shows as delivered', async () => {
    const p = await pcWithGuardian();
    const c = await p.create('restart');
    expect(c.statusCode).toBe(201);
    const view = GuardianActionView.parse(c.json().action);
    expect(view).toMatchObject({ type: 'restart', status: 'pending', resultAt: null, hasDiagnostics: false });
    const [env, ...rest] = envelopes(await p.poll());
    expect(rest).toEqual([]);
    expect(env).toMatchObject({
      v: 1,
      actionId: view.id,
      deviceId: p.deviceId,
      type: 'restart',
      params: {},
      requestedBy: p.u.user.id,
      keyId: 'test-key-1',
    });
    expect(Date.parse(env!.expiresAt) - Date.parse(env!.issuedAt)).toBe(2 * 60_000);
    expect((await p.list())[0]).toMatchObject({ id: view.id, status: 'delivered' });
    // Delivered once: the next poll waits and comes back empty.
    expect(envelopes(await p.poll())).toEqual([]);
  });

  it('delivered but no result for 10 minutes: shown as failed, never handed out again', async () => {
    const p = await pcWithGuardian();
    const view = GuardianActionView.parse((await p.create('status')).json().action);
    expect(envelopes(await p.poll())).toHaveLength(1);
    await t.ctx.prisma.guardianAction.update({
      where: { id: view.id },
      data: { deliveredAt: new Date(Date.now() - 11 * 60_000) },
    });
    const after = (await p.list()).find((a) => a.id === view.id)!;
    expect(after).toMatchObject({ status: 'failed' });
    expect(after.detail).toMatch(/No result came back/);
    expect(envelopes(await p.poll())).toEqual([]);
  });

  it('stop-all needs the explicit confirmation; then it is an action like stop', async () => {
    const p = await pcWithGuardian();
    const no = await p.create('stop-all');
    expect(no.statusCode).toBe(400);
    expect(no.json()).toMatchObject({ error: 'confirmation_required' });
    const yes = await t.app.inject({
      method: 'POST',
      url: `/devices/${p.deviceId}/guardian/actions`,
      headers: browser(p.u.cookie),
      payload: { type: 'stop-all', idempotencyKey: randomUUID(), confirmStopAll: true },
    });
    expect(yes.statusCode).toBe(201);
    const [env] = envelopes(await p.poll());
    expect(env).toMatchObject({ type: 'stop-all' });
  });

  it('the signature covers the exact text', async () => {
    const p = await pcWithGuardian();
    await p.create('status');
    const r = await p.poll();
    const [a] = GuardianPollResponse.parse(r.json()).actions;
    const ok = (text: string) =>
      verify(null, Buffer.from(text), server.publicKey, Buffer.from(a!.signature, 'base64'));
    expect(ok(a!.action)).toBe(true);
    expect(ok(a!.action.replace('"status"', '"stop"'))).toBe(false);
    expect(ok(a!.action.replace(p.deviceId, randomUUID()))).toBe(false);
    expect(ok(JSON.stringify(JSON.parse(a!.action), null, 1))).toBe(false);
    // Another key's signature over the same text does not pass for the API's.
    const other = generateKeyPairSync('ed25519');
    expect(verify(null, Buffer.from(a!.action), other.publicKey, Buffer.from(a!.signature, 'base64'))).toBe(
      false,
    );
  });

  it('an expired action is never delivered', async () => {
    const p = await pcWithGuardian();
    const id = GuardianActionView.parse((await p.create('stop')).json().action).id;
    await t.ctx.prisma.guardianAction.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect(envelopes(await p.poll())).toEqual([]);
    expect((await p.list())[0]).toMatchObject({ id, status: 'expired' });
    expect((await p.result(id)).statusCode).toBe(409);
  });

  it('a held poll is woken by a new action at once', async () => {
    const p = await pcWithGuardian();
    const started = Date.now();
    const held = p.poll();
    await new Promise((r) => setTimeout(r, 300));
    expect((await p.create('status')).statusCode).toBe(201);
    const got = envelopes(await held);
    expect(got.map((e) => e.type)).toEqual(['status']);
    expect(Date.now() - started).toBeLessThan(HOLD_MS - 1_000);
  });

  it('...also when the action is made on another API instance', async () => {
    const second = await startTestApp({ env: enabled });
    try {
      const p = await pcWithGuardian();
      const started = Date.now();
      const held = p.poll(); // held on the first instance
      await new Promise((r) => setTimeout(r, 300));
      expect((await p.create('diagnostics', randomUUID(), second)).statusCode).toBe(201);
      expect(envelopes(await held).map((e) => e.type)).toEqual(['diagnostics']);
      expect(Date.now() - started).toBeLessThan(HOLD_MS - 1_000);
      // And the other way round; an action is handed out only once across instances.
      const heldB = p.poll({}, second);
      await new Promise((r) => setTimeout(r, 300));
      expect((await p.create('status')).statusCode).toBe(201);
      const [b, a] = await Promise.all([heldB, p.poll()]);
      expect([...envelopes(b), ...envelopes(a)].map((e) => e.type)).toEqual(['status']);
    } finally {
      await second.close();
    }
  });

  it('idempotent per request id', async () => {
    const p = await pcWithGuardian();
    const key = randomUUID();
    const a = await p.create('status', key);
    const b = await p.create('status', key);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().action.id).toBe(a.json().action.id);
    expect((await p.create('stop', key)).statusCode).toBe(409);
    expect(await p.list()).toHaveLength(1);
    const audits = await t.ctx.prisma.auditLog.count({
      where: { action: 'guardian.action_requested', targetId: p.deviceId },
    });
    expect(audits).toBe(1);
  });
});

describe('results and diagnostics, from the Guardian', () => {
  it('a result is taken once, and shows in the app', async () => {
    const p = await pcWithGuardian();
    const pending = GuardianActionView.parse((await p.create('status')).json().action).id;
    // Not delivered yet.
    expect((await p.result(pending)).statusCode).toBe(409);
    const [env] = envelopes(await p.poll());
    expect((await p.result(env!.actionId, 'failed', 'The supervisor did not answer.')).statusCode).toBe(204);
    expect((await p.result(env!.actionId, 'done', 'Fine.')).statusCode).toBe(409);
    expect((await p.list())[0]).toMatchObject({
      id: env!.actionId,
      status: 'failed',
      detail: 'The supervisor did not answer.',
    });
    expect(
      await t.ctx.prisma.auditLog.count({
        where: { action: 'guardian.action_result', targetId: p.deviceId },
      }),
    ).toBe(1);
    // A result signed for one action can't be posted for another.
    const body = signed(p.key, {
      deviceId: p.deviceId,
      actionId: env!.actionId,
      ts: new Date().toISOString(),
      nonce: nonce(),
      outcome: 'done',
      detail: 'x',
    });
    const another = GuardianActionView.parse((await p.create('status')).json().action).id;
    expect((await post(t, `/guardian/actions/${another}/result`, body)).statusCode).toBe(400);
  });

  it("another PC's Guardian can't report on this PC's action", async () => {
    const p = await pcWithGuardian();
    const q = await pcWithGuardian();
    await p.create('restart');
    const [env] = envelopes(await p.poll());
    // As itself: not its action.
    expect((await q.result(env!.actionId, 'done', 'x', q.key, q.deviceId)).statusCode).toBe(404);
    // Claiming to be the other PC: not its signature.
    expect((await q.result(env!.actionId, 'done', 'x', q.key, p.deviceId)).statusCode).toBe(401);
    expect((await q.diagnostics(env!.actionId, 'x', q.key, q.deviceId)).statusCode).toBe(404);
    expect((await p.list())[0]).toMatchObject({ status: 'delivered' });
  });

  it('diagnostics: only for a delivered diagnostics action, once, at most 1 MB; only the owner reads them', async () => {
    const p = await pcWithGuardian();
    await p.create('status');
    const [status] = envelopes(await p.poll());
    expect((await p.diagnostics(status!.actionId, 'logs')).statusCode).toBe(409);
    const pendingId = GuardianActionView.parse((await p.create('diagnostics')).json().action).id;
    await t.ctx.prisma.guardianAction.update({ where: { id: pendingId }, data: { status: 'expired' } });
    expect((await p.diagnostics(pendingId, 'logs')).statusCode).toBe(409);

    await p.create('diagnostics');
    const [diag] = envelopes(await p.poll());
    const tooBig = 'a'.repeat(GUARDIAN_DIAGNOSTICS_MAX_BYTES + 1);
    expect((await p.diagnostics(diag!.actionId, tooBig)).statusCode).toBe(413);
    const bundle = `agent.log\n${'line "quoted"\n'.repeat(20_000)}`;
    expect((await p.diagnostics(diag!.actionId, bundle)).statusCode).toBe(204);
    expect((await p.diagnostics(diag!.actionId, 'again')).statusCode).toBe(409);
    expect((await p.result(diag!.actionId, 'done', 'Uploaded.')).statusCode).toBe(204);
    expect((await p.list()).find((a) => a.id === diag!.actionId)).toMatchObject({
      status: 'done',
      hasDiagnostics: true,
    });
    const url = `/devices/${p.deviceId}/guardian/actions/${diag!.actionId}/diagnostics`;
    const mine = await t.app.inject({ method: 'GET', url, headers: browser(p.u.cookie) });
    expect(mine.statusCode).toBe(200);
    expect(mine.headers['content-type']).toMatch(/^text\/plain/);
    expect(mine.body).toBe(bundle);
    const stranger = await createUserWithSession(t.ctx);
    expect((await t.app.inject({ method: 'GET', url, headers: browser(stranger.cookie) })).statusCode).toBe(
      404,
    );
    // The list never carries the bundle.
    const raw = await t.app.inject({
      method: 'GET',
      url: `/devices/${p.deviceId}/guardian/actions`,
      headers: browser(p.u.cookie),
    });
    expect(raw.body).not.toContain('quoted');
  });

  it('the upload: signature over the raw bytes checked before anything is parsed; at most ~2.5 MB', async () => {
    const p = await pcWithGuardian();
    await p.create('diagnostics');
    const [diag] = envelopes(await p.poll());
    const id = diag!.actionId;
    // Not JSON at all, with a forged signature: refused as unauthorized (it was never parsed).
    const junk = Buffer.from('{not json'.repeat(1000));
    const forged = sign(null, junk, generateKeyPairSync('ed25519').privateKey).toString('base64');
    expect((await rawUpload(t, id, junk, forged, p.deviceId)).json()).toMatchObject({
      error: 'unauthorized',
    });
    // Properly signed but not JSON: only then "invalid".
    const real = sign(null, junk, p.key).toString('base64');
    expect((await rawUpload(t, id, junk, real, p.deviceId)).statusCode).toBe(400);
    // The header names one device, the signed payload another: refused.
    const q = await pcWithGuardian();
    expect((await p.diagnostics(id, 'logs', p.key, q.deviceId, p.deviceId)).statusCode).toBe(400);
    // No device header, or the old wrapped JSON body: refused.
    expect((await p.diagnostics(id, 'logs', p.key, p.deviceId, 'nope')).statusCode).toBe(400);
    const wrapped = await post(
      t,
      `/guardian/actions/${id}/diagnostics`,
      signed(p.key, {
        deviceId: p.deviceId,
        actionId: id,
        ts: new Date().toISOString(),
        nonce: nonce(),
        bundle: 'x',
      }),
    );
    expect(wrapped.statusCode).toBe(400); // not raw bytes: never looked at
    // Over the body limit: refused before the route runs.
    const huge = Buffer.alloc(Math.round(2.5 * GUARDIAN_DIAGNOSTICS_MAX_BYTES) + 10, 0x61);
    expect((await rawUpload(t, id, huge, real, p.deviceId)).statusCode).toBe(413);
    // And the real thing still works.
    expect((await p.diagnostics(id, 'logs')).statusCode).toBe(204);
  });

  it('bundles are kept 24 hours and actions 30', async () => {
    const { pruneGuardianActions } = await import('../src/routes/guardian-actions.js');
    const p = await pcWithGuardian();
    await p.create('diagnostics');
    const [diag] = envelopes(await p.poll());
    expect((await p.diagnostics(diag!.actionId, 'logs')).statusCode).toBe(204);
    await t.ctx.prisma.guardianAction.update({
      where: { id: diag!.actionId },
      data: { diagnosticsAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    // Past the window it is gone for the app at once, before the retention job even runs.
    expect((await p.list()).find((a) => a.id === diag!.actionId)).toMatchObject({ hasDiagnostics: false });
    const url = `/devices/${p.deviceId}/guardian/actions/${diag!.actionId}/diagnostics`;
    expect((await t.app.inject({ method: 'GET', url, headers: browser(p.u.cookie) })).statusCode).toBe(404);
    const old = GuardianActionView.parse((await p.create('status')).json().action).id;
    await t.ctx.prisma.guardianAction.update({
      where: { id: old },
      data: { issuedAt: new Date(Date.now() - 31 * 86_400_000) },
    });
    await pruneGuardianActions(t.ctx);
    expect(await t.ctx.prisma.guardianAction.findUnique({ where: { id: old } })).toBeNull();
    const kept = await t.ctx.prisma.guardianAction.findUnique({ where: { id: diag!.actionId } });
    expect(kept).toMatchObject({ diagnostics: null, diagnosticsAt: null, status: 'delivered' });
  });
});

describe('who may ask', () => {
  it('only the owner, from a trusted origin', async () => {
    const p = await pcWithGuardian();
    const stranger = await createUserWithSession(t.ctx);
    const body = { type: 'status', idempotencyKey: randomUUID() };
    const url = `/devices/${p.deviceId}/guardian/actions`;
    expect((await post(t, url, body, browser(stranger.cookie))).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url, headers: browser(stranger.cookie) })).statusCode).toBe(
      404,
    );
    expect((await post(t, url, body, { cookie: p.u.cookie, origin: 'https://evil.test' })).statusCode).toBe(
      403,
    );
    expect((await post(t, url, body)).statusCode).toBe(403);
    expect(
      (await post(t, url, { type: 'shell', idempotencyKey: randomUUID() }, browser(p.u.cookie))).statusCode,
    ).toBe(400);
    expect(await p.list()).toEqual([]);
  });

  it('rate limits: 10 an hour per PC, one restart or stop a minute', async () => {
    const p = await pcWithGuardian();
    const restartKey = randomUUID();
    expect((await p.create('restart', restartKey)).statusCode).toBe(201);
    const stop = await p.create('stop');
    expect(stop.statusCode).toBe(429);
    expect(stop.json()).toMatchObject({ error: 'guardian_restart_rate_limited' });
    expect((await p.create('start')).statusCode).toBe(201);
    // Concurrent requests can't slip past the hourly limit.
    const burst = await Promise.all(Array.from({ length: 12 }, () => p.create('status')));
    expect(burst.filter((r) => r.statusCode === 201)).toHaveLength(8);
    const limited = burst.filter((r) => r.statusCode === 429);
    expect(limited).toHaveLength(4);
    expect(limited[0]!.json()).toMatchObject({ error: 'guardian_rate_limited' });
    // A retry of an earlier request still answers (it isn't a new action).
    const retry = await p.create('restart', restartKey);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().action.type).toBe('restart');
    expect(await p.list()).toHaveLength(10);
  });

  it('refused while the PC or its Guardian is revoked, off or unreachable', async () => {
    const off = await pcWithGuardian();
    await t.ctx.prisma.device.update({ where: { id: off.deviceId }, data: { guardianPublicKey: null } });
    expect((await off.create('status')).json()).toMatchObject({ error: 'guardian_off' });

    const stale = await pcWithGuardian();
    await t.ctx.prisma.device.update({
      where: { id: stale.deviceId },
      data: { guardianSeenAt: new Date(Date.now() - 10 * 60_000) },
    });
    const s = await stale.create('status');
    expect(s.statusCode).toBe(409);
    expect(s.json()).toMatchObject({ error: 'guardian_unreachable' });

    const removed = await pcWithGuardian();
    await removed.create('status');
    await t.ctx.prisma.device.update({ where: { id: removed.deviceId }, data: { revokedAt: new Date() } });
    expect((await removed.create('status')).json()).toMatchObject({ error: 'device_revoked' });
    const r = await removed.poll();
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: 'device_revoked' });

    const turnedOff = await pcWithGuardian();
    await turnedOff.create('status');
    const rv = await t.app.inject({
      method: 'POST',
      url: `/devices/${turnedOff.deviceId}/guardian/revoke`,
      headers: browser(turnedOff.u.cookie),
    });
    expect(rv.statusCode).toBe(204);
    expect((await turnedOff.create('status')).json()).toMatchObject({ error: 'guardian_revoked' });
    const g = await turnedOff.poll();
    expect(g.statusCode).toBe(401);
    expect(g.json()).toMatchObject({ error: 'guardian_revoked' });
    // Their waiting actions were never handed out.
    expect((await removed.list())[0]).toMatchObject({ status: 'pending' });
    expect((await turnedOff.list())[0]).toMatchObject({ status: 'pending' });
  });

  it('a Guardian revoked while its poll is held gets nothing', async () => {
    const p = await pcWithGuardian();
    const held = p.poll();
    await new Promise((r) => setTimeout(r, 300));
    await t.ctx.prisma.device.update({ where: { id: p.deviceId }, data: { revokedAt: new Date() } });
    await t.ctx.prisma.guardianAction.create({
      data: {
        deviceId: p.deviceId,
        userId: p.u.user.id,
        type: 'stop',
        idempotencyKey: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await t.ctx.redis.publish(`${shared}guardian-actions`, p.deviceId);
    expect(envelopes(await held)).toEqual([]);
  });
});

describe('the poll is signed like a heartbeat', () => {
  it('refuses forged, tampered, replayed, stale, older and misdirected polls', async () => {
    const p = await pcWithGuardian();
    const poll = (body: unknown) => post(t, '/guardian/actions/poll', body);
    const other = generateKeyPairSync('ed25519').privateKey;
    expect((await poll(p.pollBody({}, other))).statusCode).toBe(401);
    const good = p.pollBody();
    expect((await poll({ ...good, payload: good.payload.replace('"poll"', '"poll" ') })).statusCode).toBe(
      401,
    );
    // Same poll twice (the second one, not held: refused at once).
    const [first] = await Promise.all([poll(good), new Promise((r) => setTimeout(r, 100))]);
    expect((await poll(good)).statusCode).toBe(409);
    expect((first as { statusCode: number }).statusCode).toBe(200);
    // Dated far from now.
    expect(
      (await poll(p.pollBody({ ts: new Date(Date.now() - 10 * 60_000).toISOString() }))).statusCode,
    ).toBe(400);
    // Older than one already accepted (even with a fresh nonce).
    expect((await poll(p.pollBody({ ts: new Date(Date.now() - 60_000).toISOString() }))).statusCode).toBe(
      409,
    );
    // A heartbeat is not a poll, nor the other way round.
    const hb = signed(p.key, {
      deviceId: p.deviceId,
      ts: new Date().toISOString(),
      nonce: nonce(),
      health: health(),
    });
    expect((await poll(hb)).statusCode).toBe(400);
    expect((await post(t, '/guardian/heartbeat', p.pollBody())).statusCode).toBe(400);
    // Someone else's device.
    const q = await pcWithGuardian();
    expect((await poll(p.pollBody({ deviceId: q.deviceId }))).statusCode).toBe(401);
  });

  it('counts as presence, and leaves the reported health alone', async () => {
    const p = await pcWithGuardian();
    const before = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: p.deviceId } });
    await new Promise((r) => setTimeout(r, 20));
    await p.create('status');
    envelopes(await p.poll());
    const after = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: p.deviceId } });
    expect(after.guardianSeenAt!.getTime()).toBeGreaterThan(before.guardianSeenAt!.getTime());
    expect(after.guardianHealth).toEqual(before.guardianHealth);
    expect(after.guardianLastTs).toEqual(before.guardianLastTs);
    const v = await t.app.inject({
      method: 'GET',
      url: `/devices/${p.deviceId}/guardian`,
      headers: browser(p.u.cookie),
    });
    expect(GuardianView.parse(v.json().guardian)).toMatchObject({
      status: 'reachable',
      health: { condition: 'ok' },
    });
  });
});

describe('security review items', () => {
  it('M1: a revocation is told with a statement signed by the action key, carrying the request nonce', async () => {
    const statementOf = (
      res: { statusCode: number; json: () => unknown },
      n: string,
      reason: string,
      id: string,
    ) => {
      expect(res.statusCode).toBe(401);
      const body = res.json() as { error: string; revocation: unknown };
      expect(body.error).toBe(reason);
      const r = SignedGuardianRevocation.parse(body.revocation);
      expect(r.keyId).toBe('test-key-1');
      expect(
        verify(null, Buffer.from(r.statement), server.publicKey, Buffer.from(r.signature, 'base64')),
      ).toBe(true);
      const st = GuardianRevocationStatement.parse(JSON.parse(r.statement));
      expect(st).toMatchObject({ kind: 'revocation', deviceId: id, reason, nonce: n });
      // Never mistaken for an action.
      expect(GuardianActionEnvelope.safeParse(JSON.parse(r.statement)).success).toBe(false);
    };
    const removed = await pcWithGuardian();
    await t.ctx.prisma.device.update({ where: { id: removed.deviceId }, data: { revokedAt: new Date() } });
    const n1 = nonce();
    statementOf(
      await post(t, '/guardian/actions/poll', removed.pollBody({ nonce: n1 })),
      n1,
      'device_revoked',
      removed.deviceId,
    );

    const off = await pcWithGuardian();
    await t.app.inject({
      method: 'POST',
      url: `/devices/${off.deviceId}/guardian/revoke`,
      headers: browser(off.u.cookie),
    });
    const n2 = nonce();
    const hb = signed(off.key, {
      deviceId: off.deviceId,
      ts: new Date().toISOString(),
      nonce: n2,
      health: health(),
    });
    statementOf(await post(t, '/guardian/heartbeat', hb), n2, 'guardian_revoked', off.deviceId);
    // A stranger's signature learns nothing, and gets no statement.
    const stranger = await post(
      t,
      '/guardian/actions/poll',
      off.pollBody({}, generateKeyPairSync('ed25519').privateKey),
    );
    expect(stranger.statusCode).toBe(401);
    expect(stranger.json()).toEqual({ error: 'unauthorized' });
  });

  it('L4: registering a new key resets both signed channels (heartbeat and poll times)', async () => {
    const p = await pcWithGuardian();
    expect((await p.poll()).statusCode).toBe(200);
    const before = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: p.deviceId } });
    expect(before.guardianPollLastTs).not.toBeNull();
    const reg = await post(
      t,
      '/agent/guardian/key',
      {
        publicKey: generateKeyPairSync('ed25519')
          .publicKey.export({ format: 'der', type: 'spki' })
          .toString('base64'),
        guardianVersion: '1.0.1',
      },
      { authorization: deviceAuthHeader(p.d.deviceId, p.d.deviceSecret) },
    );
    expect(reg.statusCode).toBe(204);
    const after = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: p.deviceId } });
    expect(after.guardianLastTs).toBeNull();
    expect(after.guardianPollLastTs).toBeNull();
  });

  it('L7: an action request and turning the Guardian off notify the account (once each, pushed)', async () => {
    const push = fakePush();
    const withPush = await startTestApp({ env: enabled, push: push.sender });
    try {
      const p = await pcWithGuardian(withPush);
      await withPush.ctx.prisma.pushSubscription.create({
        data: { userId: p.u.user.id, platform: 'android', token: `tok-${randomUUID()}` },
      });
      const key = randomUUID();
      expect((await p.create('restart', key)).statusCode).toBe(201);
      expect((await p.create('restart', key)).statusCode).toBe(200); // a retry: no second notification
      await withPush.app.inject({
        method: 'POST',
        url: `/devices/${p.deviceId}/guardian/revoke`,
        headers: browser(p.u.cookie),
      });
      const notes = await withPush.ctx.prisma.notification.findMany({
        where: { userId: p.u.user.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(notes.map((n) => n.type)).toEqual(['pc_guardian', 'pc_guardian']);
      expect(notes[0]!.body).toMatch(/A restart on Test PC/);
      expect(notes[1]!.title).toMatch(/Guardian on your PC was turned off/);
      expect(push.sent).toHaveLength(2);
    } finally {
      await withPush.close();
    }
  });

  it('M4: a list of action keys; the newest signs; the single-key pair still works', () => {
    const base = {
      ...process.env,
      WEB_ORIGINS: 'http://localhost:3000',
      GUARDIAN_ACTIONS_ENABLED: 'true',
      GUARDIAN_RELEASE_SIGNING_KEY: RELEASE_KEY,
      GUARDIAN_RELEASE_KEY_ID: 'test-release-1',
    };
    const older = generateKeyPairSync('ed25519')
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    const env = loadEnv({
      ...base,
      GUARDIAN_ACTION_SIGNING_KEYS: JSON.stringify([
        { keyId: 'new-1', privateKey: SIGNING_KEY },
        { keyId: 'old-1', privateKey: older },
      ]),
    });
    expect(env.GUARDIAN_ACTION_KEYS.map((k) => k.keyId)).toEqual(['new-1', 'old-1']);
    expect(
      loadEnv({ ...base, GUARDIAN_ACTION_SIGNING_KEY: SIGNING_KEY, GUARDIAN_ACTION_KEY_ID: 'one-1' })
        .GUARDIAN_ACTION_KEYS,
    ).toEqual([{ keyId: 'one-1', privateKey: SIGNING_KEY }]);
    expect(() => loadEnv({ ...base, GUARDIAN_ACTION_SIGNING_KEYS: 'nope' })).toThrow(EnvError);
    expect(() => loadEnv({ ...base, GUARDIAN_ACTION_SIGNING_KEYS: '[]' })).toThrow(EnvError);
    expect(() =>
      loadEnv({
        ...base,
        GUARDIAN_ACTION_SIGNING_KEYS: JSON.stringify([{ keyId: 'bad-1', privateKey: 'bm90IGEga2V5' }]),
      }),
    ).toThrow(/GUARDIAN_ACTION_SIGNING_KEYS\[0\]\.privateKey/);
    expect(() =>
      loadEnv({
        ...base,
        GUARDIAN_ACTION_SIGNING_KEYS: JSON.stringify([
          { keyId: 'same-1', privateKey: SIGNING_KEY },
          { keyId: 'same-1', privateKey: older },
        ]),
      }),
    ).toThrow(/repeated/);
    // The release key may not be one of the action keys.
    expect(() =>
      loadEnv({
        ...base,
        GUARDIAN_ACTION_SIGNING_KEYS: JSON.stringify([{ keyId: 'key-1', privateKey: RELEASE_KEY }]),
      }),
    ).toThrow(/must be a different key/);
  });
});

describe('GUARDIAN_ACTIONS_DEVICES (a controlled beta)', () => {
  const base = {
    ...process.env,
    WEB_ORIGINS: 'http://localhost:3000',
    ...enabled,
  };

  it('parses a comma-separated list of device ids; unset or empty means every PC', () => {
    expect(loadEnv(base).GUARDIAN_ACTIONS_DEVICES).toBeUndefined();
    expect(loadEnv({ ...base, GUARDIAN_ACTIONS_DEVICES: '' }).GUARDIAN_ACTIONS_DEVICES).toBeUndefined();
    expect(loadEnv({ ...base, GUARDIAN_ACTIONS_DEVICES: ' , ' }).GUARDIAN_ACTIONS_DEVICES).toBeUndefined();
    const a = randomUUID();
    const b = randomUUID();
    const list = loadEnv({
      ...base,
      GUARDIAN_ACTIONS_DEVICES: ` ${a.toUpperCase()} ,${b},`,
    }).GUARDIAN_ACTIONS_DEVICES;
    expect(list && [...list].sort()).toEqual([a, b].sort());
    let message = '';
    try {
      loadEnv({ ...base, GUARDIAN_ACTIONS_DEVICES: `${a},my-pc-name` });
    } catch (err) {
      expect(err).toBeInstanceOf(EnvError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/GUARDIAN_ACTIONS_DEVICES/);
    expect(message).not.toContain('my-pc-name');
  });

  let beta: TestApp;
  let list: Set<string>;
  beforeAll(async () => {
    // Started with a list (as production would be); the PCs are paired after, so the test adds them.
    beta = await startTestApp({ env: { ...enabled, GUARDIAN_ACTIONS_DEVICES: randomUUID() } });
    list = beta.ctx.env.GUARDIAN_ACTIONS_DEVICES!;
    expect(list.size).toBe(1);
  });
  afterAll(async () => {
    await beta.close();
  });

  const get = (url: string, cookie?: string) =>
    beta.app.inject({ method: 'GET', url, headers: cookie ? browser(cookie) : {} });

  it('only a listed PC has actions; another PC of the same user, or of another user, gets the switched-off 404', async () => {
    const owner = await createUserWithSession(beta.ctx);
    const allowed = await pcWithGuardian(beta, owner);
    const sibling = await pcWithGuardian(beta, owner);
    const stranger = await pcWithGuardian(beta);
    list.add(allowed.deviceId);
    // What a route that doesn't exist answers (the switch off).
    const offBody = (await get('/no-such-route')).json();
    expect(offBody).toEqual({ error: 'not_found' });

    // The listed PC: everything works.
    const c = await allowed.create('status');
    expect(c.statusCode).toBe(201);
    const actionId = GuardianActionView.parse((c.json() as { action: unknown }).action).id;
    expect((await allowed.list()).map((a) => a.id)).toEqual([actionId]);
    expect(envelopes(await allowed.poll()).map((e) => e.actionId)).toEqual([actionId]);
    expect((await allowed.result(actionId)).statusCode).toBe(204);

    for (const p of [sibling, stranger]) {
      const id = randomUUID();
      const answers = [
        await p.create('status'),
        await post(
          beta,
          `/devices/${p.deviceId}/guardian/repairs`,
          {
            type: 'rollback',
            idempotencyKey: randomUUID(),
            stepUpToken: randomBytes(32).toString('base64url'),
          },
          browser(p.u.cookie),
        ),
        await get(`/devices/${p.deviceId}/guardian/actions`, p.u.cookie),
        await get(`/devices/${p.deviceId}/guardian/actions/${id}/diagnostics`, p.u.cookie),
        // Before any other check: signed out, it is still not found (as with the switch off).
        await get(`/devices/${p.deviceId}/guardian/actions`),
        await p.poll(),
        await p.result(id),
        await p.diagnostics(id, 'bundle'),
      ];
      for (const r of answers) {
        expect(r.statusCode).toBe(404);
        expect(r.json()).toEqual(offBody);
      }
      // The G1b view and heartbeats are not part of the beta.
      expect((await get(`/devices/${p.deviceId}/guardian`, p.u.cookie)).statusCode).toBe(200);
    }
    // Nothing was queued or recorded for them.
    expect(
      await beta.ctx.prisma.guardianAction.count({
        where: { deviceId: { in: [sibling.deviceId, stranger.deviceId] } },
      }),
    ).toBe(0);
    // A listed id is only a gate: the signature must still be that PC's Guardian's.
    const forged = await post(beta, '/guardian/actions/poll', allowed.pollBody({}, sibling.key));
    expect(forged.statusCode).toBe(401);
    // Signed out, the listed PC's route exists (and asks for a sign-in).
    expect((await get(`/devices/${allowed.deviceId}/guardian/actions`)).statusCode).toBe(401);
    // The public keys and manifest stay global.
    expect((await get('/guardian/keys')).statusCode).toBe(200);
    expect((await get('/releases/manifest')).statusCode).toBe(200);
  });

  it('taken off the list, a PC stops getting the actions already queued for it', async () => {
    const p = await pcWithGuardian(beta);
    list.add(p.deviceId);
    const c = await p.create('status');
    expect(c.statusCode).toBe(201);
    const actionId = GuardianActionView.parse((c.json() as { action: unknown }).action).id;
    list.delete(p.deviceId);
    expect((await p.poll()).statusCode).toBe(404);
    expect((await p.result(actionId)).statusCode).toBe(404);
    const row = await beta.ctx.prisma.guardianAction.findUniqueOrThrow({ where: { id: actionId } });
    expect(row.status).toBe('pending');
  });

  it('M1: a PC not on the list is still told of its revocation with a signed statement', async () => {
    const off = await pcWithGuardian(beta);
    const removed = await pcWithGuardian(beta);
    expect(list.has(off.deviceId) || list.has(removed.deviceId)).toBe(false);
    const turnOff = await beta.app.inject({
      method: 'POST',
      url: `/devices/${off.deviceId}/guardian/revoke`,
      headers: browser(off.u.cookie),
    });
    expect(turnOff.statusCode).toBeLessThan(300);
    await beta.ctx.prisma.device.update({ where: { id: removed.deviceId }, data: { revokedAt: new Date() } });
    for (const [p, reason] of [
      [off, 'guardian_revoked'],
      [removed, 'device_revoked'],
    ] as const) {
      const n = nonce();
      const res = await post(
        beta,
        '/guardian/heartbeat',
        signed(p.key, { deviceId: p.deviceId, ts: new Date().toISOString(), nonce: n, health: health() }),
      );
      expect(res.statusCode).toBe(401);
      const body = res.json() as { error: string; revocation: unknown };
      expect(body.error).toBe(reason);
      const r = SignedGuardianRevocation.parse(body.revocation);
      expect(
        verify(null, Buffer.from(r.statement), server.publicKey, Buffer.from(r.signature, 'base64')),
      ).toBe(true);
      expect(GuardianRevocationStatement.parse(JSON.parse(r.statement))).toMatchObject({
        kind: 'revocation',
        deviceId: p.deviceId,
        reason,
        nonce: n,
      });
    }
  });

  it('unset: every PC, of every user, has actions', async () => {
    expect(t.ctx.env.GUARDIAN_ACTIONS_DEVICES).toBeUndefined();
    const owner = await createUserWithSession(t.ctx);
    for (const p of [
      await pcWithGuardian(t, owner),
      await pcWithGuardian(t, owner),
      await pcWithGuardian(t),
    ]) {
      const c = await p.create('status');
      expect(c.statusCode).toBe(201);
      expect(await p.list()).toHaveLength(1);
      expect(envelopes(await p.poll())).toHaveLength(1);
    }
  });
});
