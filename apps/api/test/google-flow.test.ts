import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceAuthHeader, type IntegrationAction } from '@pocket-agent/protocol';
import { loadEnv } from '../src/env.js';
import { sha256 } from '../src/lib/crypto.js';
import { integrationRoutes } from '../src/routes/integrations.js';
import type { NotifyServices } from '../src/notifications/service.js';
import { exchangeKey } from '../src/integrations/google-broker.js';

const mocks = vi.hoisted(() => ({
  askPc: vi.fn(),
  pcOnline: vi.fn(async () => true),
  audit: vi.fn(async () => undefined),
}));
vi.mock('../src/devices/ask-pc.js', () => ({ askPc: mocks.askPc, pcOnline: mocks.pcOnline }));
vi.mock('../src/lib/audit.js', () => ({ audit: mocks.audit }));
vi.mock('../src/notifications/service.js', () => ({ notify: vi.fn(async () => undefined) }));
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.clearAllMocks();
});

async function setup() {
  const deviceId = randomUUID();
  const userId = randomUUID();
  const device = {
    id: deviceId,
    userId,
    name: 'PC',
    platform: 'windows' as 'windows' | 'macos' | 'linux',
    agentVersion: '3.5.3',
    revokedAt: null as Date | null,
    secretHash: sha256('device-secret'),
    pendingSecretHash: null,
    integrations: {
      phoneChanges: true,
      integrations: [
        {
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
          tools: [],
          status: { state: 'needs_auth', error: null, protocolVersion: null, checkedAt: null },
        },
      ],
    },
  };
  const entries = new Map<string, string>();
  const ctx = {
    env: loadEnv({
      DATABASE_URL: 'postgresql://test:test@localhost/test',
      REDIS_URL: 'redis://localhost',
      WEB_ORIGINS: 'https://app.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      GOOGLE_MCP_CLIENT_ID: 'managed-client',
      GOOGLE_MCP_CLIENT_SECRET: 'server-secret',
    }),
    now: () => new Date(),
    redis: {
      get: async (k: string) => entries.get(k) ?? null,
      getdel: async (k: string) => {
        const v = entries.get(k) ?? null;
        entries.delete(k);
        return v;
      },
      getset: async (k: string, v: string) => {
        const old = entries.get(k) ?? null;
        entries.set(k, v);
        return old;
      },
      set: async (k: string, v: string) => {
        entries.set(k, v);
        return 'OK';
      },
      del: async (k: string) => entries.delete(k),
      expire: async () => 1,
    },
    prisma: {
      authSession: {
        findUnique: async ({ where }: { where: { tokenHash: string } }) =>
          where.tokenHash === sha256('valid-mobile-session-token')
            ? {
                id: randomUUID(),
                revokedAt: null,
                expiresAt: new Date(Date.now() + 3600_000),
                user: {
                  id: userId,
                  name: 'Owner',
                  email: 'owner@example.com',
                  createdAt: new Date(),
                  avatarUrl: null,
                },
              }
            : null,
      },
      device: {
        findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
          where.id === deviceId && where.userId === userId && !device.revokedAt ? device : null,
        findUnique: async ({ where }: { where: { id: string } }) => (where.id === deviceId ? device : null),
      },
    },
  } as unknown as NotifyServices;
  const app = Fastify();
  await app.register(cookie);
  await integrationRoutes(app, ctx);
  cleanup.push(() => app.close());
  const requests: IntegrationAction[] = [];
  let exchangeTicket: string | null = null;
  mocks.askPc.mockImplementation(async (_ctx, _deviceId, _answerId, frame) => {
    const request = frame.payload.request as IntegrationAction;
    requests.push(request);
    if (request.action === 'google_code')
      exchangeTicket = await ctx.redis.get(exchangeKey(ctx, request.pendingRequestId));
    return {
      ok: true,
      revision: 1,
      ...(request.action === 'google_start'
        ? {
            authUrl: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${request.managed?.clientId ?? 'custom-client'}`,
          }
        : {}),
    };
  });
  const headers = { authorization: 'Bearer valid-mobile-session-token', 'x-pocket-agent-client': 'mobile' };
  const start = (authMode?: 'managed' | 'custom') =>
    app.inject({
      method: 'POST',
      url: `/devices/${deviceId}/integrations/gmail/google/start`,
      headers,
      payload: { idempotencyKey: randomUUID(), ...(authMode ? { authMode } : {}) },
    });
  const callback = (q: Record<string, string>) =>
    app.inject({ method: 'GET', url: `/integrations/google/callback?${new URLSearchParams(q)}` });
  return { app, ctx, device, requests, start, callback, ticket: () => exchangeTicket, headers };
}

describe('Google HTTP onboarding and device boundary', () => {
  it('starts managed OAuth explicitly, relays the callback once and exposes no tokens or client secret to the phone', async () => {
    const f = await setup();
    const start = await f.start('managed');
    expect(start.statusCode).toBe(200);
    const request = f.requests[0];
    if (request?.action !== 'google_start') throw new Error('missing start');
    expect(request.managed?.clientId).toBe('managed-client');
    expect(request.managed?.nonce.length).toBe(43);
    expect(start.body).not.toContain('server-secret');
    const query = { state: request.state, code: 'authorization-code', iss: 'https://accounts.google.com' };
    const done = await f.callback(query);
    expect(done.statusCode).toBe(200);
    expect(f.ticket()).toContain(f.device.id);
    expect(f.ticket()).not.toContain('authorization-code');
    expect(await f.ctx.redis.get(exchangeKey(f.ctx, request.pendingRequestId))).toBeNull();
    expect(done.body).not.toContain('authorization-code');
    expect((await f.callback(query)).statusCode).toBe(400);
    expect(f.requests.filter((r) => r.action === 'google_code')).toHaveLength(1);
  });

  it('keeps custom OAuth available without managed credentials', async () => {
    const f = await setup();
    delete f.ctx.env.GOOGLE_MCP_CLIENT_SECRET;
    expect((await f.start('managed')).statusCode).toBe(503);
    expect((await f.start('custom')).statusCode).toBe(200);
    expect(f.requests[0]).not.toHaveProperty('managed');
  });

  it('never sends managed sign-in for a non-Gmail connection to a PC before 3.6.0 (it would ask Gmail scopes)', async () => {
    const f = await setup();
    const mirror = f.device.integrations as { integrations: Record<string, unknown>[] };
    mirror.integrations.push({
      ...mirror.integrations[0],
      id: 'google_calendar',
      name: 'Google Calendar',
      template: 'google_calendar',
      url: 'https://calendarmcp.googleapis.com/mcp/v1',
      provider: 'google-calendar',
    });
    const start = (authMode: 'managed' | 'custom') =>
      f.app.inject({
        method: 'POST',
        url: `/devices/${f.device.id}/integrations/google_calendar/google/start`,
        headers: f.headers,
        payload: { idempotencyKey: randomUUID(), authMode },
      });
    f.device.agentVersion = '3.5.7';
    const refused = await start('managed');
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('agent_outdated');
    expect(f.requests).toHaveLength(0);
    // The PC's own (custom) client asks the connection's own scopes even on 3.5.7: still allowed.
    expect((await start('custom')).statusCode).toBe(200);
    // Gmail keeps managed sign-in on older PCs.
    expect((await f.start('managed')).statusCode).toBe(200);
    // From 3.6.0 the PC asks each connector's own scopes.
    f.device.agentVersion = '3.6.0';
    expect((await start('managed')).statusCode).toBe(200);
    const sent = f.requests.filter(
      (r) => r.action === 'google_start' && r.integrationId === 'google_calendar',
    );
    expect(sent.map((r) => (r.action === 'google_start' ? Boolean(r.managed) : null))).toEqual([false, true]);
  });

  it('keeps the legacy app on custom OAuth and rejects managed sign-in on an old PC before relaying', async () => {
    const f = await setup();
    f.device.agentVersion = '3.5.1';
    expect((await f.start('managed')).statusCode).toBe(409);
    expect(f.requests).toHaveLength(0);
    const legacy = await f.start();
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().authUrl).toContain('client_id=custom-client');
    expect(f.requests[0]).not.toHaveProperty('managed');
  });

  it('tells the app whether managed sign-in can be used with this PC', async () => {
    const f = await setup();
    const managedGoogle = async () =>
      (
        await f.app.inject({ method: 'GET', url: `/devices/${f.device.id}/integrations`, headers: f.headers })
      ).json().managedGoogle;
    expect(await managedGoogle()).toBe(true);
    f.device.platform = 'linux';
    expect(await managedGoogle()).toBe(false);
    f.device.platform = 'windows';
    f.device.agentVersion = '3.5.2';
    expect(await managedGoogle()).toBe(false);
    f.device.agentVersion = '3.5.3';
    delete f.ctx.env.GOOGLE_MCP_CLIENT_SECRET;
    expect(await managedGoogle()).toBe(false);
  });

  it.each(['macos', 'linux'] as const)(
    'refuses managed sign-in on a %s PC before relaying (no OS-level secure token storage there)',
    async (platform) => {
      const f = await setup();
      f.device.platform = platform;
      const refused = await f.start('managed');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe('not_supported');
      expect(f.requests).toHaveLength(0);
      expect((await f.start('custom')).statusCode).toBe(200);
      expect(f.requests[0]).not.toHaveProperty('managed');
    },
  );

  it.each(['cancel', 'issuer', 'revoked', 'offline'])(
    'does not finish a %s authorization',
    async (failure) => {
      const f = await setup();
      await f.start('managed');
      const request = f.requests[0];
      if (request?.action !== 'google_start') throw new Error('missing start');
      if (failure === 'revoked') f.device.revokedAt = new Date();
      if (failure === 'offline') mocks.pcOnline.mockResolvedValueOnce(false);
      const r = await f.callback({
        state: request.state,
        code: 'code',
        iss: failure === 'issuer' ? 'https://evil.example.com' : 'https://accounts.google.com',
        ...(failure === 'cancel' ? { error: 'access_denied' } : {}),
      });
      expect(r.statusCode).toBe(400);
      expect(f.requests.filter((r) => r.action === 'google_code')).toHaveLength(0);
    },
  );

  it('refuses mobile sessions, wrong device secrets and revoked devices on the token endpoint', async () => {
    const f = await setup();
    const payload = {
      grant: 'refresh',
      integrationId: 'gmail',
      clientId: 'managed-client',
      subject: 'one',
      refreshToken: 'secret',
    };
    const token = (authorization: string) =>
      f.app.inject({
        method: 'POST',
        url: '/integrations/google/token',
        headers: { authorization },
        payload,
      });
    expect((await token(f.headers.authorization)).statusCode).toBe(401);
    expect((await token(deviceAuthHeader(f.device.id, 'wrong-secret'))).statusCode).toBe(401);
    f.device.revokedAt = new Date();
    expect((await token(deviceAuthHeader(f.device.id, 'device-secret'))).statusCode).toBe(401);
  });
});
