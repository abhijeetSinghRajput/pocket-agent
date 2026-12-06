import { createHash, randomUUID } from 'node:crypto';
import { createEvent, IntegrationsResponse, type IntegrationMirror } from '@pocket-agent/protocol';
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

/** Milestone 6 on the server (docs/mcp-integrations-m6-plan.md): v2 gate, sign-in relay, icons. */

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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAEklEQVR42mP8z8DwnwEJMI4KAAD1hwHw1ckFygAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_SHA = createHash('sha256').update(PNG).digest('hex');

const github = (over: Partial<IntegrationMirror> = {}): IntegrationMirror => ({
  id: 'github',
  name: 'GitHub',
  template: 'github',
  origin: 'phone',
  trust: 'trusted',
  enabled: true,
  transport: 'http',
  url: 'https://api.githubcopilot.com/mcp/',
  agents: 'all',
  auth: 'none',
  google: null,
  secrets: [{ name: 'Authorization', set: false }],
  status: { state: 'needs_auth', error: null, protocolVersion: null, checkedAt: null },
  tools: [],
  connection: {
    kind: 'oauth',
    signIn: {
      method: 'device',
      host: 'github.com',
      signedIn: false,
      account: null,
      scopes: ['repo'],
      pending: false,
    },
    signInUnavailable: null,
    failure: null,
    serverDocs: null,
    checkedAt: '2026-12-07T10:00:00.000Z',
  },
  ...over,
});

async function setup(agentVersion = '3.2.0') {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  await agent.send(
    createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'TEST-PC' }),
  );
  const features = (await agent
    .next((m) => m['eventType'] === 'server.features', 3000)
    .catch(() => null)) as {
    payload: { features: string[] };
  } | null;
  const snapshot = (integrations: IntegrationMirror[], revision = 1) =>
    agent.sendRaw(
      createEvent('integrations.snapshot', { revision, integrations, key: KEY, phoneChanges: true }),
    );
  const view = async (cookie = u.cookie) =>
    IntegrationsResponse.parse(
      (
        await t.app.inject({
          method: 'GET',
          url: `/devices/${d.deviceId}/integrations`,
          headers: browser(cookie),
        })
      ).json(),
    );
  const answer = async (result: (req: Record<string, unknown>) => Record<string, unknown>) => {
    const frame = await agent.next((m) => m['eventType'] === 'integration.request', 5000);
    const payload = frame['payload'] as {
      requestId: string;
      request: Record<string, unknown>;
      ifRevision?: number;
    };
    agent.sendRaw(
      createEvent('integration.result', {
        requestId: payload.requestId,
        revision: 2,
        ...result(payload.request),
      }),
    );
    return payload;
  };
  return { ...u, ...d, agent, features: features?.payload.features ?? null, snapshot, view, answer };
}

const post = (url: string, cookie: string, payload: Record<string, unknown>) =>
  t.app.inject({ method: 'POST', url, headers: browser(cookie), payload });

describe('version gate', () => {
  it('3.2.0 PCs are told about v2; 3.1.0 PCs only v1 and get agent_outdated for M6 actions', async () => {
    const v2 = await setup('3.2.0');
    expect(v2.features).toEqual(['integrations.v1', 'integrations.v2']);
    const v1 = await setup('3.1.0');
    expect(v1.features).toEqual(['integrations.v1']);
    for (const path of ['oauth/device', 'oauth/start', 'probe', 'oauth/cancel']) {
      const r = await post(`/devices/${v1.deviceId}/integrations/github/${path}`, v1.cookie, {
        idempotencyKey: randomUUID(),
      });
      expect(r.statusCode, path).toBe(409);
      expect(r.json().error).toBe('agent_outdated');
    }
  });

  it('a 3.2.0 snapshot with connection and icons is stored and shown', async () => {
    const s = await setup();
    s.snapshot([
      github({ icons: [{ sha256: PNG_SHA, mimeType: 'image/png', theme: 'light', size: PNG.length }] }),
    ]);
    await waitFor(async () => Boolean((await s.view()).integrations[0]?.connection));
    const v = await s.view();
    expect(v.integrations[0]!.connection!.signIn).toMatchObject({ method: 'device', host: 'github.com' });
    expect(v.integrations[0]!.icons![0]!.sha256).toBe(PNG_SHA);
  });
});

describe('device sign-in relay', () => {
  it('returns the PC code to the app, uncached; the PC got only the action', async () => {
    const s = await setup();
    const pending = post(`/devices/${s.deviceId}/integrations/github/oauth/device`, s.cookie, {
      idempotencyKey: randomUUID(),
    });
    const got = await s.answer(() => ({
      ok: true,
      integration: github(),
      device: {
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        expiresAt: '2026-12-07T10:15:00.000Z',
        interval: 5,
      },
    }));
    expect(got.request).toEqual({ action: 'oauth_device_start', integrationId: 'github' });
    const r = await pending;
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json().device).toMatchObject({
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
    });
    // the code is not kept: not in audit metadata
    const audits = await t.ctx.prisma.auditLog.findMany({ where: { userId: s.user.id } });
    expect(JSON.stringify(audits)).not.toContain('ABCD-1234');
    expect(audits.some((a) => a.action === 'integration.signin_started')).toBe(true);
  });

  it('sign-out needs the revision; cancel and probe are relayed', async () => {
    const s = await setup();
    const bad = await post(`/devices/${s.deviceId}/integrations/github/oauth/signout`, s.cookie, {
      idempotencyKey: randomUUID(),
    });
    expect(bad.statusCode).toBe(400);
    for (const [path, action, body] of [
      ['oauth/signout', 'oauth_signout', { idempotencyKey: randomUUID(), ifRevision: 4 }],
      ['oauth/cancel', 'oauth_cancel', { idempotencyKey: randomUUID() }],
      ['probe', 'probe', { idempotencyKey: randomUUID() }],
    ] as const) {
      const pending = post(`/devices/${s.deviceId}/integrations/github/${path}`, s.cookie, body);
      const got = await s.answer(() => ({ ok: true, integration: github() }));
      expect(got.request).toEqual({ action, integrationId: 'github' });
      if (action === 'oauth_signout') expect(got.ifRevision).toBe(4);
      expect((await pending).statusCode).toBe(200);
    }
  });

  it('the PC refusing an unexpected verification host reaches the app as unexpected_host', async () => {
    const s = await setup();
    const pending = post(`/devices/${s.deviceId}/integrations/github/oauth/device`, s.cookie, {
      idempotencyKey: randomUUID(),
    });
    await s.answer(() => ({
      ok: false,
      error: { code: 'unexpected_host', message: 'The sign-in page is on an unexpected address' },
    }));
    const r = await pending;
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('unexpected_host');
  });
});

describe('browser sign-in with any provider (generic callback)', () => {
  async function started() {
    const s = await setup();
    const pending = post(`/devices/${s.deviceId}/integrations/linear/oauth/start`, s.cookie, {
      idempotencyKey: randomUUID(),
    });
    const got = await s.answer(() => ({ ok: true, authUrl: 'https://mcp.linear.app/authorize?x=1' }));
    const r = await pending;
    expect(r.statusCode).toBe(200);
    return {
      ...s,
      req: got.request as { action: string; state: string; pendingRequestId: string; redirectUri: string },
    };
  }
  const callback = (path: 'oauth' | 'google', q: Record<string, string>) =>
    t.app.inject({
      method: 'GET',
      url: `/integrations/${path}/callback?${new URLSearchParams(q).toString()}`,
    });

  it('start sends oauth_start with a fresh state and the generic callback', async () => {
    const s = await started();
    expect(s.req.action).toBe('oauth_start');
    expect(s.req.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.req.redirectUri).toBe('https://api.test/integrations/oauth/callback');
  });

  it('callback relays code and iss to that PC once; the page is hardened', async () => {
    const s = await started();
    const pending = callback('oauth', {
      state: s.req.state,
      code: 'the-code',
      iss: 'https://mcp.linear.app',
    });
    const got = await s.answer(() => ({ ok: true }));
    expect(got.request).toEqual({
      action: 'oauth_code',
      integrationId: 'linear',
      state: s.req.state,
      pendingRequestId: s.req.pendingRequestId,
      code: 'the-code',
      iss: 'https://mcp.linear.app',
    });
    const page = await pending;
    expect(page.statusCode).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.body).not.toContain('the-code');
    const again = await callback('oauth', { state: s.req.state, code: 'the-code' });
    expect(again.statusCode).toBe(400);
  });

  it('a state from one flow is refused on the other flow callback (and spent)', async () => {
    const s = await started();
    const onGoogle = await callback('google', {
      state: s.req.state,
      code: 'c',
      iss: 'https://accounts.google.com',
    });
    expect(onGoogle.statusCode).toBe(400);
    const after = await callback('oauth', { state: s.req.state, code: 'c' });
    expect(after.statusCode).toBe(400);
  });

  it('the provider declining → a clear page, nothing relayed', async () => {
    const s = await started();
    const r = await callback('oauth', { state: s.req.state, error: 'access_denied' });
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('Sign-in was cancelled');
  });
});

describe('server icons', () => {
  it('stores a valid icon from a 3.2.0 PC and serves it to its owner only, with fixed headers', async () => {
    const s = await setup();
    s.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: PNG_SHA,
        mimeType: 'image/png',
        data: PNG.toString('base64'),
      }),
    );
    await waitFor(async () =>
      Boolean(await t.ctx.prisma.integrationIcon.findFirst({ where: { deviceId: s.deviceId } })),
    );
    const r = await t.app.inject({
      method: 'GET',
      url: `/integration-icons/${PNG_SHA}`,
      headers: browser(s.cookie),
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'");
    expect(r.headers['cache-control']).toContain('immutable');
    expect(Buffer.from(r.rawPayload).equals(PNG)).toBe(true);
    const other = await setup();
    expect(
      (
        await t.app.inject({
          method: 'GET',
          url: `/integration-icons/${PNG_SHA}`,
          headers: browser(other.cookie),
        })
      ).statusCode,
    ).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/integration-icons/${PNG_SHA}` })).statusCode).toBe(
      401,
    );
  });

  it('refuses wrong hashes, fake images, wrong types and old PCs', async () => {
    const s = await setup();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    const svgSha = createHash('sha256').update(svg).digest('hex');
    s.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: 'f'.repeat(64),
        mimeType: 'image/png',
        data: PNG.toString('base64'),
      }),
    );
    s.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: svgSha,
        mimeType: 'image/png',
        data: svg.toString('base64'),
      }),
    );
    s.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: PNG_SHA,
        mimeType: 'image/jpeg',
        data: PNG.toString('base64'),
      }),
    );
    const old = await setup('3.1.0');
    old.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: PNG_SHA,
        mimeType: 'image/png',
        data: PNG.toString('base64'),
      }),
    );
    await new Promise((r) => setTimeout(r, 500));
    expect(
      await t.ctx.prisma.integrationIcon.count({ where: { deviceId: { in: [s.deviceId, old.deviceId] } } }),
    ).toBe(0);
  });

  it('icons go with their PC', async () => {
    const s = await setup();
    s.agent.sendRaw(
      createEvent('integration.icon', {
        sha256: PNG_SHA,
        mimeType: 'image/png',
        data: PNG.toString('base64'),
      }),
    );
    await waitFor(async () =>
      Boolean(await t.ctx.prisma.integrationIcon.findFirst({ where: { deviceId: s.deviceId } })),
    );
    await t.ctx.prisma.device.delete({ where: { id: s.deviceId } });
    expect(await t.ctx.prisma.integrationIcon.count({ where: { deviceId: s.deviceId } })).toBe(0);
  });
});
