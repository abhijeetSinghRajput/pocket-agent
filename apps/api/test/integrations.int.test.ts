import { randomBytes, randomUUID } from 'node:crypto';
import {
  createEvent,
  IntegrationsResponse,
  IntegrationsResponseV2,
  type IntegrationMirror,
} from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

/** Milestone 4 on the server (docs/mcp-integrations-ui-plan.md §4, §5, §9). */

let t: TestApp;
const users: string[] = [];
beforeAll(async () => {
  t = await startTestApp({ integrationWaitMs: 1500 });
});
afterAll(async () => {
  for (const id of users) await deleteUser(t.ctx, id);
  await t.close();
});

const KEY = {
  keyId: '4012f9f6d3b9f28823f66627dd67d09e',
  publicKey: 'A'.repeat(43),
  fingerprint: '1H22-223R-SC4K-ASGE-F4ZF-JT86-76KJ-HNEX',
};
const KEY2 = {
  keyId: 'b'.repeat(32),
  publicKey: 'B'.repeat(43),
  fingerprint: 'ZZZZ-223R-SC4K-ASGE-F4ZF-JT86-76KJ-HNEX',
};

const gmail: IntegrationMirror = {
  id: 'gmail',
  name: 'Gmail',
  template: 'gmail',
  origin: 'phone',
  trust: 'trusted',
  enabled: true,
  transport: 'http',
  url: 'https://gmailmcp.googleapis.com/mcp/v1',
  agents: 'all',
  auth: 'google',
  google: { signedIn: false, email: null },
  secrets: [],
  status: { state: 'needs_auth', error: null, protocolVersion: null, checkedAt: null },
  tools: [{ name: 'send_message', policy: 'ask', sensitive: true, readOnly: false, changed: false }],
};

async function setup(agentVersion = '3.1.0') {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  await agent.send(
    createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'TEST-PC' }),
  );
  const snapshot = async (revision: number, over: Record<string, unknown> = {}) =>
    agent.sendRaw(
      createEvent('integrations.snapshot', {
        revision,
        integrations: [gmail],
        key: KEY,
        phoneChanges: true,
        ...over,
      }),
    );
  const get = async (cookie = u.cookie) =>
    t.app.inject({ method: 'GET', url: `/devices/${d.deviceId}/integrations`, headers: browser(cookie) });
  const view = async () => IntegrationsResponse.parse((await get()).json());
  /** Answers the next integration request like a PC would; returns what the PC received. */
  const answer = async (result: (req: Record<string, unknown>) => Record<string, unknown>) => {
    const frame = await agent.next((m) => m['eventType'] === 'integration.request', 5000);
    const payload = frame['payload'] as { requestId: string; request: Record<string, unknown> };
    agent.sendRaw(
      createEvent('integration.result', {
        requestId: payload.requestId,
        revision: 1,
        ...result(payload.request),
      }),
    );
    return payload;
  };
  return { ...u, ...d, agent, snapshot, get, view, answer };
}

const inject = (
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  cookie: string,
  payload?: unknown,
) => t.app.inject({ method, url, headers: browser(cookie), ...(payload ? { payload } : {}) });

it('lists the user’s Gmail senders, validates the selection, and waits for the PC receipt', async () => {
  const s = await setup('3.5.3');
  const personalId = randomUUID();
  const workId = randomUUID();
  const personalEmail = 'personal@example.com';
  const workEmail = 'work@example.com';
  const connection = (id: string, connectionId: string, email: string): IntegrationMirror => ({
    ...gmail,
    id,
    connectionId,
    canSendEmail: true,
    google: { signedIn: true, email },
    status: { ...gmail.status, state: 'ready' },
    identity: {
      kind: 'email',
      display: email,
      email,
      verified: true,
      avatarUrl: 'https://lh3.googleusercontent.com/photo',
    },
  });
  await s.snapshot(17, {
    integrations: [
      connection('gmail', personalId, personalEmail),
      connection('gmail_work', workId, workEmail),
    ],
  });
  await waitFor(async () => (await s.view()).revision === 17);
  const senders = await t.app.inject({ url: '/integrations/gmail/senders', headers: browser(s.cookie) });
  expect(senders.json()).toEqual([
    expect.objectContaining({ connectionId: personalId, email: personalEmail, available: true }),
    expect.objectContaining({ connectionId: workId, email: workEmail, available: true }),
  ]);
  const url = `/devices/${s.deviceId}/integrations/${workId}/gmail/send`;
  const body = {
    idempotencyKey: randomUUID(),
    senderEmail: workEmail,
    draft: { to: ['to@example.com'], subject: 'Hello', body: 'Text' },
  };
  const refused = await inject('POST', url, s.cookie, { ...body, senderEmail: personalEmail });
  expect(refused.json().error).toBe('account_mismatch');

  const [response, forwarded] = await Promise.all([
    inject('POST', url, s.cookie, body),
    s.answer(() => ({ ok: true, emailReceipt: { messageId: 'gmail-confirmed', senderEmail: workEmail } })),
  ]);
  expect(forwarded.request).toMatchObject({
    action: 'gmail_send',
    integrationId: 'gmail_work',
    connectionId: workId,
    senderEmail: workEmail,
  });
  expect(response.json()).toEqual({ messageId: 'gmail-confirmed', senderEmail: workEmail });
  const replay = await inject(
    'POST',
    `/devices/${s.deviceId}/integrations/${personalId}/gmail/send`,
    s.cookie,
    { ...body, senderEmail: personalEmail },
  );
  expect(replay.json().error).toBe('replayed');

  const [failure] = await Promise.all([
    inject('POST', url, s.cookie, { ...body, idempotencyKey: randomUUID() }),
    s.answer(() => ({ ok: false, error: { code: 'delivery_unknown', message: 'No confirmation' } })),
  ]);
  expect(failure.json().error).toBe('delivery_unknown');
});

describe('notification settings stay readable by released apps', () => {
  it('the settings list only the five toggleable categories (in-app-only ones are always on)', async () => {
    const s = await setup();
    const r = await t.app.inject({
      method: 'GET',
      url: '/notification-settings',
      headers: browser(s.cookie),
    });
    expect(Object.keys(r.json().categories).sort()).toEqual([
      'agent_failed',
      'agent_started',
      'device_disconnected',
      'permission_required',
      'task_completed',
    ]);
  });
});

describe('support announcement and version gate', () => {
  it('a 3.1.0+ PC is told the server supports integrations; an older one is not', async () => {
    const s = await setup('3.1.0');
    const f = await s.agent.next((m) => m['eventType'] === 'server.features');
    expect((f['payload'] as { features: string[] }).features).toContain('integrations.v1');
    const old = await setup('3.0.0');
    await expect(old.agent.next((m) => m['eventType'] === 'server.features', 600)).rejects.toThrow(
      /timed out/,
    );
    const r = await inject('PATCH', `/devices/${old.deviceId}/integrations/gmail`, old.cookie, {
      idempotencyKey: randomUUID(),
      enabled: false,
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('agent_outdated');
    expect((await old.view()).supported).toBe(false);
  });
});

describe('the mirror', () => {
  it('stores the snapshot (newest revision only) and shows it, also while the PC is offline', async () => {
    const s = await setup();
    await s.snapshot(5);
    await waitFor(async () => (await s.view()).revision === 5);
    const v = await s.view();
    expect(v).toMatchObject({ supported: true, online: true, revision: 5, phoneChanges: true });
    expect(v.integrations.map((i) => i.id)).toEqual(['gmail']);
    expect(v.catalog.find((c) => c.template === 'filesystem')!.fromPhone).toBe(false);
    // An older snapshot arriving late is ignored.
    await s.snapshot(3, { integrations: [] });
    await new Promise((r) => setTimeout(r, 300));
    expect((await s.view()).integrations).toHaveLength(1);
    s.agent.ws.close();
    await waitFor(async () => (await s.view()).online === false);
    expect((await s.view()).integrations).toHaveLength(1);
  });

  it("never stores fields outside the contract (no secrets can ride along), and another user can't read it", async () => {
    const s = await setup();
    await s.snapshot(1, {
      integrations: [{ ...gmail, secretValue: 'ghp_LEAK', status: { ...gmail.status, token: 'ya29.LEAK' } }],
    });
    await waitFor(async () => (await s.view()).revision === 1);
    const row = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: s.deviceId } });
    expect(JSON.stringify(row.integrations)).not.toMatch(/LEAK/);
    const other = await createUserWithSession(t.ctx);
    users.push(other.user.id);
    expect((await s.get(other.cookie)).statusCode).toBe(404);
  });
});

describe('PC key trust (plan §9.1)', () => {
  it('a new key starts unverified with an in-app notice (never a push)', async () => {
    const s = await setup();
    await s.snapshot(1);
    await waitFor(async () => (await s.view()).key !== null);
    expect((await s.view()).key).toMatchObject({ keyId: KEY.keyId, verified: false });
    await waitFor(
      async () =>
        !!(await t.ctx.prisma.notification.findFirst({
          where: { userId: s.user.id, type: 'integration_changed', pushSkipped: { not: null } },
        })),
    );
    const n = await t.ctx.prisma.notification.findFirstOrThrow({
      where: { userId: s.user.id, type: 'integration_changed' },
    });
    expect(n.pushSent).toBe(0);
    expect(n.pushSkipped).toBe('in_app_only');
  });

  it('verification must match the current key; "no match" keeps it unverified; another user gets 404', async () => {
    const s = await setup();
    await s.snapshot(1);
    await waitFor(async () => (await s.view()).key !== null);
    const url = `/devices/${s.deviceId}/integration-key/verify`;
    expect(
      (
        await inject('POST', url, s.cookie, {
          keyId: KEY.keyId,
          fingerprint: KEY2.fingerprint,
          matches: true,
        })
      ).statusCode,
    ).toBe(409);
    expect((await inject('POST', url, s.cookie, { ...KEY, matches: false })).json()).toEqual({
      verified: false,
    });
    expect((await s.view()).key!.verified).toBe(false);
    const other = await createUserWithSession(t.ctx);
    users.push(other.user.id);
    expect((await inject('POST', url, other.cookie, { ...KEY, matches: true })).statusCode).toBe(404);
    expect(
      (
        await inject('POST', url, s.cookie, { keyId: KEY.keyId, fingerprint: KEY.fingerprint, matches: true })
      ).json(),
    ).toEqual({ verified: true });
    expect((await s.view()).key!.verified).toBe(true);
  });

  it('a changed key is never trusted silently: verification is reset, audited, and secrets are refused until re-verified', async () => {
    const s = await setup();
    await s.snapshot(1);
    await waitFor(async () => (await s.view()).key !== null);
    await inject('POST', `/devices/${s.deviceId}/integration-key/verify`, s.cookie, {
      ...KEY,
      matches: true,
    });
    await s.snapshot(2, { key: KEY2 });
    await waitFor(async () => (await s.view()).key?.keyId === KEY2.keyId);
    expect((await s.view()).key!.verified).toBe(false);
    const audits = await t.ctx.prisma.auditLog.findMany({
      where: { targetId: s.deviceId, action: 'integration.key_changed' },
    });
    expect(audits).toHaveLength(1);
    const sealed = {
      v: 1,
      alg: 'X25519-HKDF-SHA256-XChaCha20Poly1305',
      keyId: KEY2.keyId,
      epk: 'e'.repeat(43),
      nonce: 'n'.repeat(32),
      ct: 'c'.repeat(40),
    };
    const r = await inject(
      'PUT',
      `/devices/${s.deviceId}/integrations/github/secrets/Authorization`,
      s.cookie,
      { idempotencyKey: randomUUID(), ifRevision: 2, sealed },
    );
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('key_unverified');
    // Sealed to the old (verified) key: refused as changed.
    const r2 = await inject(
      'PUT',
      `/devices/${s.deviceId}/integrations/github/secrets/Authorization`,
      s.cookie,
      { idempotencyKey: randomUUID(), ifRevision: 2, sealed: { ...sealed, keyId: KEY.keyId } },
    );
    expect(r2.json().error).toBe('key_changed');
  });
});

describe('requests to the PC', () => {
  it('relays a change with the app idempotency key as the request id; the PC decides', async () => {
    const s = await setup();
    const key = randomUUID();
    const pending = inject('PATCH', `/devices/${s.deviceId}/integrations/gmail`, s.cookie, {
      idempotencyKey: key,
      tools: { create_draft: 'allow' },
      agents: ['cursor'],
    });
    const got = await s.answer(() => ({ ok: true, integration: gmail }));
    expect(got.requestId).toBe(key);
    expect(got.request).toEqual({
      action: 'update',
      integrationId: 'gmail',
      agents: ['cursor'],
      tools: { create_draft: 'allow' },
    });
    const r = await pending;
    expect(r.statusCode).toBe(200);
    expect(r.json().integration.id).toBe('gmail');
    const a = await t.ctx.prisma.auditLog.findFirstOrThrow({
      where: { targetId: s.deviceId, action: 'integration.changed' },
    });
    expect(a.metadata).toMatchObject({ integrationId: 'gmail', agents: ['cursor'] });
  });

  it("maps the PC's refusals to HTTP errors", async () => {
    const s = await setup();
    for (const [code, status] of [
      ['policy_refused', 422],
      ['stale', 409],
      ['phone_changes_off', 403],
      ['not_found', 404],
      ['blocked_address', 422],
    ] as const) {
      const pending = inject('PATCH', `/devices/${s.deviceId}/integrations/gmail`, s.cookie, {
        idempotencyKey: randomUUID(),
        enabled: true,
      });
      await s.answer(() => ({ ok: false, error: { code, message: code } }));
      const r = await pending;
      expect(r.statusCode, code).toBe(status);
    }
  });

  it('offline → 409 at once; no answer → 504; an answer from another PC never counts', async () => {
    const s = await setup();
    const other = await setup();
    const pending = inject('PATCH', `/devices/${s.deviceId}/integrations/gmail`, s.cookie, {
      idempotencyKey: randomUUID(),
      enabled: false,
    });
    const frame = await s.agent.next((m) => m['eventType'] === 'integration.request');
    const requestId = (frame['payload'] as { requestId: string }).requestId;
    // Another PC (another user) answers with the same request id: ignored.
    other.agent.sendRaw(createEvent('integration.result', { requestId, ok: true, revision: 99 }));
    const r = await pending;
    expect(r.statusCode).toBe(504);
    s.agent.ws.close();
    await waitFor(async () => !(await s.view()).online);
    const off = await inject('PATCH', `/devices/${s.deviceId}/integrations/gmail`, s.cookie, {
      idempotencyKey: randomUUID(),
      enabled: false,
    });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toBe('device_offline');
  });

  it('remove and sign-out need the revision; changes need a trusted origin', async () => {
    const s = await setup();
    expect(
      (
        await inject(
          'DELETE',
          `/devices/${s.deviceId}/integrations/gmail?idempotencyKey=${randomUUID()}`,
          s.cookie,
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await inject('POST', `/devices/${s.deviceId}/integrations/gmail/google/signout`, s.cookie, {
          idempotencyKey: randomUUID(),
        })
      ).statusCode,
    ).toBe(400);
    const noOrigin = await t.app.inject({
      method: 'PATCH',
      url: `/devices/${s.deviceId}/integrations/gmail`,
      headers: { cookie: s.cookie },
      payload: { idempotencyKey: randomUUID(), enabled: false },
    });
    expect(noOrigin.statusCode).toBe(403);
  });

  it('a remote server needs the untrusted-server acknowledgement and an https:443 URL', async () => {
    const s = await setup();
    const url = `/devices/${s.deviceId}/integrations`;
    expect(
      (
        await inject('POST', url, s.cookie, {
          idempotencyKey: randomUUID(),
          template: 'remote',
          name: 'X',
          url: 'https://mcp.example.com/mcp',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await inject('POST', url, s.cookie, {
          idempotencyKey: randomUUID(),
          template: 'remote',
          name: 'X',
          url: 'http://mcp.example.com/mcp',
          acknowledgedUntrusted: true,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await inject('POST', url, s.cookie, { idempotencyKey: randomUUID(), template: 'filesystem' }))
        .statusCode,
    ).toBe(400);
    const pending = inject('POST', url, s.cookie, {
      idempotencyKey: randomUUID(),
      template: 'remote',
      name: 'Docs',
      url: 'https://mcp.example.com/mcp',
      acknowledgedUntrusted: true,
    });
    const got = await s.answer(() => ({ ok: true }));
    expect(got.request).toEqual({ action: 'add_remote', name: 'Docs', url: 'https://mcp.example.com/mcp' });
    expect((await pending).statusCode).toBe(201);
  });

  it('a server picked in Browse is sent as listed (trusted) only when the address is that listing’s', async () => {
    const s = await setup();
    const url = `/devices/${s.deviceId}/integrations`;
    const add = (body: Record<string, unknown>) =>
      inject('POST', url, s.cookie, { idempotencyKey: randomUUID(), template: 'remote', ...body });
    // Another host than the listing's, or a listing that doesn't exist: refused.
    expect(
      (await add({ name: 'Firecrawl', url: 'https://evil.example.com/mcp', listing: 'mcp:firecrawl' }))
        .statusCode,
    ).toBe(400);
    expect(
      (await add({ name: 'X', url: 'https://mcp.example.com/mcp', listing: 'mcp:no-such-thing' })).statusCode,
    ).toBe(400);
    const pending = add({
      name: 'Firecrawl',
      url: 'https://mcp.firecrawl.dev/v2/mcp-search',
      listing: 'mcp:firecrawl',
    });
    const got = await s.answer(() => ({ ok: true }));
    expect(got.request).toEqual({
      action: 'add_remote',
      name: 'Firecrawl',
      url: 'https://mcp.firecrawl.dev/v2/mcp-search',
      listed: true,
    });
    expect((await pending).statusCode).toBe(201);
  });
});

describe('sealed secrets pass through, never stored', () => {
  it('relays the envelope to the PC once verified; it is in no table', async () => {
    const s = await setup();
    await s.snapshot(4);
    await waitFor(async () => (await s.view()).key !== null);
    await inject('POST', `/devices/${s.deviceId}/integration-key/verify`, s.cookie, {
      ...KEY,
      matches: true,
    });
    const ct = randomBytes(40).toString('base64url');
    const sealed = {
      v: 1,
      alg: 'X25519-HKDF-SHA256-XChaCha20Poly1305',
      keyId: KEY.keyId,
      epk: 'e'.repeat(43),
      nonce: 'n'.repeat(32),
      ct,
    };
    const pending = inject(
      'PUT',
      `/devices/${s.deviceId}/integrations/github/secrets/Authorization`,
      s.cookie,
      { idempotencyKey: randomUUID(), ifRevision: 4, sealed },
    );
    const got = await s.answer(() => ({ ok: true }));
    expect(got.request).toMatchObject({
      action: 'secret_set',
      integrationId: 'github',
      secretName: 'Authorization',
      sealed,
    });
    expect((await pending).statusCode).toBe(200);
    const tables = await Promise.all([
      t.ctx.prisma.auditLog.findMany({ where: { userId: s.user.id } }),
      t.ctx.prisma.notification.findMany({ where: { userId: s.user.id } }),
      t.ctx.prisma.command.findMany({ where: { userId: s.user.id } }),
      t.ctx.prisma.device.findMany({ where: { userId: s.user.id } }),
    ]);
    expect(JSON.stringify(tables)).not.toContain(ct);
  });
});

describe('Google sign-in from the phone (plan §9.3)', () => {
  async function started() {
    const s = await setup();
    const pending = inject('POST', `/devices/${s.deviceId}/integrations/gmail/google/start`, s.cookie, {
      idempotencyKey: randomUUID(),
      authMode: 'custom',
    });
    const got = await s.answer(() => ({
      ok: true,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1',
    }));
    const r = await pending;
    expect(r.statusCode).toBe(200);
    const req = got.request as {
      state: string;
      pendingRequestId: string;
      redirectUri: string;
      integrationId: string;
    };
    return { ...s, ...req, startResponse: r.json() as { authUrl: string; expiresAt: string } };
  }
  const callback = (q: Record<string, string>) =>
    t.app.inject({
      method: 'GET',
      url: `/integrations/google/callback?${new URLSearchParams(q).toString()}`,
    });

  it('start: a fresh 256-bit state, a pending request id and the exact callback go to the PC', async () => {
    const s = await started();
    expect(s.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.redirectUri).toBe('https://api.test/integrations/google/callback');
    expect(s.startResponse.authUrl).toMatch(/^https:\/\/accounts\.google\.com\//);
  });

  it('callback: relays the code with state and pending id to that PC, once', async () => {
    const s = await started();
    const pending = callback({ state: s.state, code: '4/abc', iss: 'https://accounts.google.com' });
    const got = await s.answer(() => ({ ok: true }));
    expect(got.request).toEqual({
      action: 'google_code',
      integrationId: 'gmail',
      state: s.state,
      pendingRequestId: s.pendingRequestId,
      code: '4/abc',
    });
    const page = await pending;
    expect(page.statusCode).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(String(page.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(page.body).not.toContain('4/abc');
    const again = await callback({ state: s.state, code: '4/abc', iss: 'https://accounts.google.com' });
    expect(again.statusCode).toBe(400);
    expect(again.body).toMatch(/expired or was already used/);
  });

  it('audit records and notices of a full sign-in hold no code, state or tokens', async () => {
    const s = await started();
    const pending = callback({ state: s.state, code: '4/AUDIT_CODE', iss: 'https://accounts.google.com' });
    await s.answer(() => ({ ok: true }));
    await pending;
    const rows = JSON.stringify([
      await t.ctx.prisma.auditLog.findMany({ where: { userId: s.user.id } }),
      await t.ctx.prisma.notification.findMany({ where: { userId: s.user.id } }),
      await t.ctx.prisma.device.findMany({ where: { userId: s.user.id } }),
    ]);
    expect(rows).toContain('integration.google_completed');
    for (const secret of ['4/AUDIT_CODE', s.state, s.pendingRequestId])
      expect(rows, secret).not.toContain(secret);
  });

  it('a wrong issuer is refused, and the state is spent', async () => {
    const s = await started();
    expect((await callback({ state: s.state, code: 'c', iss: 'https://evil.example' })).statusCode).toBe(400);
    expect((await callback({ state: s.state, code: 'c', iss: 'https://accounts.google.com' })).body).toMatch(
      /already used/,
    );
    await expect(s.agent.next((m) => m['eventType'] === 'integration.request', 400)).rejects.toThrow(
      /timed out/,
    );
  });

  it('expired state, unknown state, and a revoked PC are refused without contacting the PC', async () => {
    const s = await started();
    const key = `${t.ctx.env.REDIS_KEY_PREFIX}oauth-state:${s.state}`;
    const rec = JSON.parse((await t.ctx.redis.get(key))!) as Record<string, unknown>;
    await t.ctx.redis.set(key, JSON.stringify({ ...rec, expiresAt: Date.now() - 1 }), 'EX', 60);
    expect((await callback({ state: s.state, code: 'c', iss: 'https://accounts.google.com' })).body).toMatch(
      /expired/,
    );
    expect(
      (await callback({ state: 'x'.repeat(43), code: 'c', iss: 'https://accounts.google.com' })).statusCode,
    ).toBe(400);
    const s2 = await started();
    await t.ctx.prisma.device.update({ where: { id: s2.deviceId }, data: { revokedAt: new Date() } });
    expect((await callback({ state: s2.state, code: 'c', iss: 'https://accounts.google.com' })).body).toMatch(
      /no longer connected/,
    );
    await expect(s2.agent.next((m) => m['eventType'] === 'integration.request', 400)).rejects.toThrow(
      /timed out/,
    );
  });

  it('a new start replaces the pending one (the old state no longer works)', async () => {
    const s = await started();
    const pending = inject('POST', `/devices/${s.deviceId}/integrations/gmail/google/start`, s.cookie, {
      idempotencyKey: randomUUID(),
      authMode: 'custom',
    });
    await s.answer(() => ({ ok: true, authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?y=2' }));
    expect((await pending).statusCode).toBe(200);
    expect((await callback({ state: s.state, code: 'c', iss: 'https://accounts.google.com' })).body).toMatch(
      /expired or was already used/,
    );
  });
});

describe('catalog negotiation (M8.1.4)', () => {
  it('sends catalog v1 unless the app asks for v2, and v2 only when asked', async () => {
    const s = await setup('3.5.7');
    await s.snapshot(1);
    const v1 = await s.get();
    expect(v1.statusCode).toBe(200);
    const body1 = v1.json() as Record<string, unknown>;
    expect(IntegrationsResponse.safeParse(body1).success).toBe(true);
    expect('catalogVersion' in body1).toBe(false);
    expect((body1['catalog'] as { template: string }[]).map((e) => e.template)).toEqual([
      'gmail',
      'github',
      'filesystem',
      'remote',
    ]);
    const v2 = await t.app.inject({
      method: 'GET',
      url: `/devices/${s.deviceId}/integrations?catalog=2&include=pending`,
      headers: browser(s.cookie),
    });
    expect(v2.statusCode).toBe(200);
    const body2 = IntegrationsResponseV2.parse(v2.json());
    expect(body2.catalogVersion).toBe(2);
    expect(body2.catalog.map((e) => e.connector)).toEqual(['gmail', 'github', 'filesystem', null]);
    // Switches are off in tests and Calendar is planned: never listed.
    expect(body2.catalog.some((e) => e.template === 'google_calendar')).toBe(false);
    // An unknown catalog value is just v1.
    const other = await t.app.inject({
      method: 'GET',
      url: `/devices/${s.deviceId}/integrations?catalog=3`,
      headers: browser(s.cookie),
    });
    expect('catalogVersion' in (other.json() as object)).toBe(false);
  });
});
