import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAUTH_BINDING_COOKIE_ATTRIBUTES } from '@pocket-agent/core';
import { deviceAuthHeader, type IntegrationAction } from '@pocket-agent/protocol';
import { loadEnv } from '../src/env.js';
import { sha256 } from '../src/lib/crypto.js';
import { integrationRoutes } from '../src/routes/integrations.js';
import type { NotifyServices } from '../src/notifications/service.js';
import { exchangeKey } from '../src/integrations/google-broker.js';
import { sha256Hex } from '../src/integrations/oauth-binding.js';

/**
 * Bound completion (M8.1 security addendum v3), the M8.4 acceptance gate T1–T10. Every check runs on the server:
 * the fake app and the fake PC here check nothing. Each browser has its own cookie jar.
 */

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

const COOKIE = '__Host-pa_oauth';
const random256 = () => randomBytes(32).toString('base64url');
type Kind = 'managed' | 'custom' | 'oauth';
const KINDS: Kind[] = ['managed', 'custom', 'oauth'];

const mirrorEntry = (id: string, name: string, over: Record<string, unknown>) => ({
  id,
  name,
  origin: 'phone',
  trust: 'trusted',
  enabled: true,
  transport: 'http',
  agents: 'all',
  secrets: [],
  tools: [],
  status: { state: 'needs_auth', error: null, protocolVersion: null, checkedAt: null },
  ...over,
});

async function setup(opts: { required?: boolean } = {}) {
  const deviceId = randomUUID();
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const device = {
    id: deviceId,
    userId,
    name: 'Desk PC',
    platform: 'windows' as const,
    agentVersion: '3.6.0',
    revokedAt: null as Date | null,
    secretHash: sha256('device-secret-0123456789'),
    pendingSecretHash: null,
    integrations: {
      phoneChanges: true,
      integrations: [
        mirrorEntry('gmail', 'Gmail', {
          template: 'gmail',
          url: 'https://gmailmcp.googleapis.com/mcp/v1',
          auth: 'google',
          google: { signedIn: false, email: null },
        }),
        mirrorEntry('linear', 'Linear', {
          template: 'remote',
          url: 'https://mcp.linear.app/mcp',
          auth: 'none',
          google: null,
        }),
      ],
    },
  };
  const entries = new Map<string, string>();
  const sessions: Record<string, string> = {
    [sha256('owner-session-token-0001')]: userId,
    [sha256('other-session-token-0002')]: otherUserId,
  };
  const ctx = {
    env: loadEnv({
      DATABASE_URL: 'postgresql://test:test@localhost/test',
      REDIS_URL: 'redis://localhost',
      WEB_ORIGINS: 'https://app.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      GOOGLE_MCP_CLIENT_ID: 'managed-client',
      GOOGLE_MCP_CLIENT_SECRET: 'server-secret',
      OAUTH_BOUND_COMPLETION_REQUIRED: opts.required ? 'true' : 'false',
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
        findUnique: async ({ where }: { where: { tokenHash: string } }) => {
          const id = sessions[where.tokenHash];
          return id
            ? {
                id: randomUUID(),
                revokedAt: null,
                expiresAt: new Date(Date.now() + 3600_000),
                user: { id, name: 'U', email: 'u@example.com', createdAt: new Date(), avatarUrl: null },
              }
            : null;
        },
      },
      user: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === userId ? { email: 'owner@example.com' } : null,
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
  const ticketsAtCode: Array<string | null> = [];
  mocks.askPc.mockImplementation(async (_ctx, _deviceId, _answerId, frame) => {
    const request = frame.payload.request as IntegrationAction;
    requests.push(request);
    if (request.action === 'google_code')
      ticketsAtCode.push(await ctx.redis.get(exchangeKey(ctx, request.pendingRequestId)));
    const authUrl =
      request.action === 'google_start'
        ? 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x'
        : request.action === 'oauth_start'
          ? 'https://mcp.linear.app/authorize?client_id=y'
          : undefined;
    return { ok: true, revision: 1, ...(authUrl ? { authUrl } : {}) };
  });

  const bearer = (who: 'owner' | 'other' = 'owner') => ({
    authorization: `Bearer ${who}-session-token-000${who === 'owner' ? 1 : 2}`,
    'x-pocket-agent-client': 'mobile',
  });
  const cookieHeader = (value: string | null) => (value ? { cookie: `${COOKIE}=${value}` } : {});

  /** The app starts a sign-in (with a completion secret unless `secret: null`). */
  const start = async (kind: Kind, secret: string | null = random256()) => {
    const path = kind === 'oauth' ? 'linear/oauth/start' : 'gmail/google/start';
    const res = await app.inject({
      method: 'POST',
      url: `/devices/${deviceId}/integrations/${path}`,
      headers: bearer(),
      payload: {
        idempotencyKey: randomUUID(),
        ...(kind === 'oauth' ? {} : { authMode: kind }),
        ...(secret ? { completionHash: sha256Hex(secret) } : {}),
      },
    });
    const req = requests.at(-1) as { state: string } | undefined;
    return { res, secret, state: req?.state ?? '' };
  };
  const launch = async (launchUrl: string) => {
    const u = new URL(launchUrl);
    const res = await app.inject({ method: 'GET', url: `${u.pathname}${u.search}` });
    const set = String(res.headers['set-cookie'] ?? '');
    const value = set.startsWith(`${COOKIE}=`) ? set.slice(COOKIE.length + 1).split(';')[0]! : null;
    return { res, set, cookie: value };
  };
  const callback = (kind: Kind, state: string, browserCookie: string | null, code = 'the-code') =>
    app.inject({
      method: 'GET',
      url: `/integrations/${kind === 'oauth' ? 'oauth' : 'google'}/callback?${new URLSearchParams({
        state,
        code,
        iss: kind === 'oauth' ? 'https://mcp.linear.app' : 'https://accounts.google.com',
      })}`,
      headers: cookieHeader(browserCookie),
    });
  const confirmIdOf = (body: string) => /name="confirm" value="([^"]+)"/.exec(body)?.[1] ?? '';
  const confirm = (confirmId: string, browserCookie: string | null, action = 'confirm') =>
    app.inject({
      method: 'POST',
      url: '/integrations/oauth/confirm',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...cookieHeader(browserCookie) },
      payload: new URLSearchParams({ confirm: confirmId, action }).toString(),
    });
  const complete = (handle: string, completionSecret: string, who: 'owner' | 'other' = 'owner') =>
    app.inject({
      method: 'POST',
      url: '/integrations/oauth/complete',
      headers: bearer(who),
      payload: { handle, completionSecret },
    });
  const handleOf = (location: unknown) =>
    new URL(String(location).replace(/^pocketagent:\/\//, 'https://x/')).searchParams.get('handle') ?? '';

  /** Start → launch → provider → callback → confirm, in one browser; returns what the app holds. */
  const toHandle = async (kind: Kind) => {
    const s = await start(kind);
    const l = await launch(s.res.json().launchUrl);
    const cb = await callback(kind, s.state, l.cookie);
    const c = await confirm(confirmIdOf(cb.body), l.cookie);
    return { ...s, cookie: l.cookie, handle: handleOf(c.headers.location) };
  };
  const codesRelayed = () => requests.filter((r) => r.action === 'google_code' || r.action === 'oauth_code');

  return {
    app,
    ctx,
    device,
    entries,
    requests,
    ticketsAtCode,
    start,
    launch,
    callback,
    confirm,
    confirmIdOf,
    complete,
    handleOf,
    toHandle,
    codesRelayed,
  };
}

describe.each(KINDS)('bound completion (%s)', (kind) => {
  it('T1: the starting app, in the launching browser, completes; the PC gets the code only then, once', async () => {
    const f = await setup();
    const s = await f.start(kind);
    expect(s.res.statusCode).toBe(200);
    expect(s.res.headers['cache-control']).toBe('no-store');
    const body = s.res.json() as { launchUrl?: string; authUrl?: string };
    // The app never sees the provider's URL, only a one-time Pocket Agent link.
    expect(body.authUrl).toBeUndefined();
    expect(body.launchUrl).toMatch(
      /^https:\/\/api\.example\.com\/integrations\/oauth\/launch\?t=[A-Za-z0-9_-]{43}$/,
    );

    const l = await f.launch(body.launchUrl!);
    expect(l.res.statusCode).toBe(302);
    expect(String(l.res.headers.location)).toMatch(/^https:\/\/(accounts\.google\.com|mcp\.linear\.app)\//);
    expect(l.res.headers['cache-control']).toBe('no-store');
    expect(l.res.headers['referrer-policy']).toBe('no-referrer');
    // Host-only (__Host-, no Domain), HttpOnly, Secure, SameSite=Lax (a top-level GET callback), short-lived.
    expect(l.set).toBe(`${COOKIE}=${l.cookie}; ${OAUTH_BINDING_COOKIE_ATTRIBUTES}`);
    expect(l.set).not.toMatch(/domain=/i);

    const cb = await f.callback(kind, s.state, l.cookie);
    expect(cb.statusCode).toBe(200);
    // Layer 3: whose account and which PC, before anything is connected; nothing relayed yet.
    expect(cb.body).toContain('o•••@example.com');
    expect(cb.body).toContain('Desk PC');
    expect(cb.body).not.toContain('the-code');
    expect(cb.headers['referrer-policy']).toBe('no-referrer');
    expect(cb.headers['cache-control']).toBe('no-store');
    expect(String(cb.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(String(cb.headers['content-security-policy'])).toContain("form-action 'self' pocketagent:");
    expect(String(cb.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(cb.body).not.toMatch(/<script|src=|https?:\/\/(?!www\.w3)/);
    expect(f.codesRelayed()).toHaveLength(0);

    const c = await f.confirm(f.confirmIdOf(cb.body), l.cookie);
    expect(c.statusCode).toBe(303);
    expect(String(c.headers.location)).toMatch(
      /^pocketagent:\/\/integrations\/oauth-return\?handle=[A-Za-z0-9_-]{43}$/,
    );
    expect(c.headers['referrer-policy']).toBe('no-referrer');
    expect(String(c.headers['set-cookie'])).toContain('Max-Age=0');
    expect(f.codesRelayed()).toHaveLength(0);

    const done = await f.complete(f.handleOf(c.headers.location), s.secret!);
    expect(done.statusCode).toBe(200);
    expect(done.headers['cache-control']).toBe('no-store');
    expect(f.codesRelayed()).toHaveLength(1);
    expect(f.codesRelayed()[0]).toMatchObject({ code: 'the-code', state: s.state });
    if (kind === 'managed') {
      // The managed exchange ticket exists only while the completed code is being exchanged.
      expect(f.ticketsAtCode[0]).toContain(f.device.id);
      expect(f.ticketsAtCode[0]).not.toContain('the-code');
    }
    expect([...f.entries.keys()].filter((k) => k.includes('google-exchange'))).toHaveLength(0);
    // Nothing the browser or the app saw lingers in a reply.
    expect(done.body).not.toContain('the-code');
  });

  it('T2: a forwarded consent URL finished in another browser (no cookie) connects nothing', async () => {
    const f = await setup();
    const s = await f.start(kind);
    await f.launch(s.res.json().launchUrl); // the attacker's browser
    const victim = await f.callback(kind, s.state, null);
    expect(victim.statusCode).toBe(400);
    expect(victim.body).toContain('different browser');
    expect(f.confirmIdOf(victim.body)).toBe('');
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T3: a different browser’s binding cookie is refused, and the state is spent', async () => {
    const f = await setup();
    const a = await f.start(kind);
    const la = await f.launch(a.res.json().launchUrl);
    const b = await f.start(kind);
    const lb = await f.launch(b.res.json().launchUrl);
    expect((await f.callback(kind, a.state, lb.cookie)).statusCode).toBe(400);
    expect((await f.callback(kind, a.state, la.cookie)).statusCode).toBe(400);
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T4: the launch link works once and only while young', async () => {
    const f = await setup();
    const s = await f.start(kind);
    const url = s.res.json().launchUrl as string;
    expect((await f.launch(url)).res.statusCode).toBe(302);
    const again = await f.launch(url);
    expect(again.res.statusCode).toBe(400);
    expect(again.cookie).toBeNull();
    // Expired (older than 60 s), even if the store still held it.
    const t = await f.start(kind);
    const [key, raw] = [...f.entries].find(([k]) => k.includes('oauth-launch'))!;
    f.entries.set(key, JSON.stringify({ ...JSON.parse(raw), expiresAt: Date.now() - 1 }));
    const old = await f.launch(t.res.json().launchUrl);
    expect(old.res.statusCode).toBe(400);
    expect(old.cookie).toBeNull();
  });

  it('T5: the confirmation needs the same browser; cancel keeps nothing', async () => {
    const f = await setup();
    const s = await f.start(kind);
    const l = await f.launch(s.res.json().launchUrl);
    const cb = await f.callback(kind, s.state, l.cookie);
    const id = f.confirmIdOf(cb.body);
    const elsewhere = await f.confirm(id, random256());
    expect(elsewhere.statusCode).toBe(400);
    expect(elsewhere.headers.location).toBeUndefined();
    // Single use: the right browser can't reuse a refused confirmation either.
    expect((await f.confirm(id, l.cookie)).statusCode).toBe(400);

    const s2 = await f.start(kind);
    const l2 = await f.launch(s2.res.json().launchUrl);
    const cb2 = await f.callback(kind, s2.state, l2.cookie);
    const cancelled = await f.confirm(f.confirmIdOf(cb2.body), l2.cookie, 'cancel');
    expect(cancelled.statusCode).toBe(400);
    expect(cancelled.body).toContain('Cancelled');
    expect(cancelled.headers.location).toBeUndefined();
    expect(
      [...f.entries.keys()].filter((k) => k.includes('oauth-handle') || k.includes('oauth-confirm')),
    ).toEqual([]);
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T6: another account cannot complete the handle (K1), and the attempt spends it', async () => {
    const f = await setup();
    const h = await f.toHandle(kind);
    const other = await f.complete(h.handle, h.secret!, 'other');
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe('signin_refused');
    expect((await f.complete(h.handle, h.secret!)).statusCode).toBe(410);
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T7: a mismatched completion secret is refused (K2), and the attempt spends the handle', async () => {
    const f = await setup();
    const h = await f.toHandle(kind);
    const wrong = await f.complete(h.handle, random256());
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toBe('signin_refused');
    // Refusals are audited with the reason only (never the handle, secret or code).
    const refused = mocks.audit.mock.calls.find(
      (c) =>
        (c as unknown[])[1] && ((c as unknown[])[1] as { action: string }).action === 'integration.refused',
    ) as unknown[] | undefined;
    expect(refused?.[1]).toMatchObject({ metadata: { request: 'signin_complete', reason: 'wrong_secret' } });
    expect(JSON.stringify(refused)).not.toContain(h.handle);
    expect(JSON.stringify(refused)).not.toContain(h.secret!);
    expect((await f.complete(h.handle, h.secret!)).statusCode).toBe(410);
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T8: a handle completes once and only while young (K3)', async () => {
    const f = await setup();
    const h = await f.toHandle(kind);
    expect((await f.complete(h.handle, h.secret!)).statusCode).toBe(200);
    const replay = await f.complete(h.handle, h.secret!);
    expect(replay.statusCode).toBe(410);
    expect(replay.json().error).toBe('signin_expired');
    expect(f.codesRelayed()).toHaveLength(1);

    const g = await setup();
    const old = await g.toHandle(kind);
    const [key, raw] = [...g.entries].find(([k]) => k.includes('oauth-handle'))!;
    g.entries.set(key, JSON.stringify({ ...JSON.parse(raw), createdAt: Date.now() - 121_000 }));
    expect((await g.complete(old.handle, old.secret!)).statusCode).toBe(410);
    expect((await g.complete(random256(), old.secret!)).statusCode).toBe(410);
    expect(g.codesRelayed()).toHaveLength(0);
  });

  it('T9: a PC revoked before completion gets nothing (K4)', async () => {
    const f = await setup();
    const h = await f.toHandle(kind);
    f.device.revokedAt = new Date();
    const r = await f.complete(h.handle, h.secret!);
    expect(r.statusCode).toBe(403);
    expect(f.codesRelayed()).toHaveLength(0);
  });

  it('T10: once required, an app without a completion secret is told to update; nothing is started', async () => {
    const f = await setup({ required: true });
    const r = await f.start(kind, null);
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json().error).toBe('app_outdated');
    expect(f.requests).toHaveLength(0);
    // With a secret the same server starts it bound.
    expect((await f.start(kind)).res.json().launchUrl).toBeDefined();
  });
});

describe('bound completion: legacy and edge cases', () => {
  it.each(KINDS)('while not required, an older app (%s) keeps the callback flow unchanged', async (kind) => {
    const f = await setup();
    const s = await f.start(kind, null);
    expect(s.res.json().authUrl).toMatch(/^https:\/\//);
    expect(s.res.json().launchUrl).toBeUndefined();
    const cb = await f.callback(kind, s.state, null);
    expect(cb.statusCode).toBe(200);
    expect(f.codesRelayed()).toHaveLength(1);
  });

  it('a malformed or unknown launch token sets no cookie', async () => {
    const f = await setup();
    for (const t of ['', 'x', random256(), `${random256()}&t=2`]) {
      const r = await f.app.inject({
        method: 'GET',
        url: `/integrations/oauth/launch?t=${encodeURIComponent(t)}`,
      });
      expect(r.statusCode).toBe(400);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
  });

  it('the completion request is validated before anything is looked up', async () => {
    const f = await setup();
    for (const payload of [{}, { handle: 'short', completionSecret: random256() }, { handle: random256() }]) {
      const r = await f.app.inject({
        method: 'POST',
        url: '/integrations/oauth/complete',
        headers: { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' },
        payload,
      });
      expect(r.statusCode).toBe(400);
    }
    const anon = await f.app.inject({
      method: 'POST',
      url: '/integrations/oauth/complete',
      headers: { 'x-pocket-agent-client': 'mobile' },
      payload: { handle: random256(), completionSecret: random256() },
    });
    expect(anon.statusCode).toBe(401);
  });

  it('the PC’s broker request may not name another connector than the server knows the connection as', async () => {
    const f = await setup();
    const r = await f.app.inject({
      method: 'POST',
      url: '/integrations/google/token',
      headers: { authorization: deviceAuthHeader(f.device.id, 'device-secret-0123456789') },
      payload: {
        grant: 'refresh',
        integrationId: 'gmail',
        clientId: 'managed-client',
        subject: 's',
        refreshToken: 'r',
        connector: 'google-calendar',
      },
    });
    expect(r.json()).toMatchObject({ error: 'connector_mismatch' });
    expect(r.statusCode).toBe(409);
  });
});
