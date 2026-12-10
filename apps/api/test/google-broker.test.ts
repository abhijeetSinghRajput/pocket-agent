import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/context.js';
import {
  codeHash,
  exchangeKey,
  googleBroker,
  type GoogleExchangeTicket,
  type ManagedGrantRules,
} from '../src/integrations/google-broker.js';
import { connectorById, type ManagedStrategy } from '@pocket-agent/core';

const rulesFor = (id: string): ManagedGrantRules => {
  const def = connectorById(id)!;
  return { name: def.name, strategy: def.auth.find((s): s is ManagedStrategy => s.kind === 'managed')! };
};
const gmail = rulesFor('gmail');
const calendar = rulesFor('google-calendar');
const CAL =
  'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly';

const device = { id: 'pc-one', userId: 'owner' };
const clientId = 'managed.apps.googleusercontent.com';
const scope = 'openid email profile https://www.googleapis.com/auth/gmail.modify';
function setup() {
  const records = new Map<string, string>();
  const ctx = {
    env: {
      REDIS_KEY_PREFIX: 'test:',
      PUBLIC_API_URL: 'https://api.example.com',
      GOOGLE_MCP_CLIENT_ID: clientId,
      GOOGLE_MCP_CLIENT_SECRET: 'server-only-secret',
    },
    redis: {
      get: async (k: string) => records.get(k) ?? null,
      getdel: async (k: string) => {
        const value = records.get(k) ?? null;
        records.delete(k);
        return value;
      },
    },
  } as unknown as AppContext;
  const request = {
    grant: 'code' as const,
    integrationId: 'gmail_one',
    pendingRequestId: randomUUID(),
    code: 'single-use-code',
    verifier: 'v'.repeat(43),
  };
  const ticket: GoogleExchangeTicket = {
    deviceId: device.id,
    userId: device.userId,
    integrationId: request.integrationId,
    clientId,
    nonce: 'nonce',
    codeHash: codeHash(request.code),
  };
  records.set(exchangeKey(ctx, request.pendingRequestId), JSON.stringify(ticket));
  const fetchFn = vi.fn<typeof fetch>(async () =>
    Response.json({
      access_token: 'access',
      refresh_token: 'refresh',
      expires_in: 3600,
      scope,
      id_token: 'signed-id-token',
    }),
  );
  const verify = vi.fn(async () => ({
    iss: 'https://accounts.google.com',
    aud: clientId,
    iat: 1,
    exp: 9999999999,
    sub: 'subject-one',
    email: 'one@example.com',
    email_verified: true,
    nonce: 'nonce',
  }));
  return { ctx, records, request, fetchFn, verify, deps: { fetch: fetchFn, verify } };
}

describe('managed Google broker', () => {
  it('exchanges only a callback-authorized code, uses the backend secret, and consumes the ticket once', async () => {
    const f = setup();
    const result = await googleBroker(f.ctx, device, f.request, gmail, f.deps);
    expect(result.identity.subject).toBe('subject-one');
    expect(JSON.stringify(result)).not.toContain('server-only-secret');
    const body = f.fetchFn.mock.calls[0]![1]!.body as URLSearchParams;
    expect(body.get('client_secret')).toBe('server-only-secret');
    expect(body.get('code_verifier')).toBe(f.request.verifier);
    expect(body.get('redirect_uri')).toBe('https://api.example.com/integrations/google/callback');
    await expect(googleBroker(f.ctx, device, f.request, gmail, f.deps)).rejects.toMatchObject({
      code: 'invalid_transaction',
    });
    expect(f.fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(['device', 'user', 'connection', 'code'])(
    'rejects the wrong %s without consuming another connection’s ticket',
    async (wrong) => {
      const f = setup();
      const d = {
        ...device,
        ...(wrong === 'device' ? { id: 'other' } : {}),
        ...(wrong === 'user' ? { userId: 'other' } : {}),
      };
      const r = {
        ...f.request,
        ...(wrong === 'connection' ? { integrationId: 'gmail_two' } : {}),
        ...(wrong === 'code' ? { code: 'other' } : {}),
      };
      await expect(googleBroker(f.ctx, d, r, gmail, f.deps)).rejects.toMatchObject({
        code: 'invalid_transaction',
      });
      expect(f.fetchFn).not.toHaveBeenCalled();
      expect(f.records.size).toBe(1);
    },
  );

  it('rejects nonce mismatch and partial Gmail consent', async () => {
    const f = setup();
    f.verify.mockResolvedValueOnce({ ...(await f.verify()), nonce: 'wrong' });
    await expect(googleBroker(f.ctx, device, f.request, gmail, f.deps)).rejects.toMatchObject({
      code: 'oauth_failed',
    });
    const g = setup();
    g.fetchFn.mockResolvedValueOnce(
      Response.json({
        access_token: 'access',
        refresh_token: 'refresh',
        expires_in: 3600,
        id_token: 'id',
        scope: 'openid email',
      }),
    );
    await expect(googleBroker(g.ctx, device, g.request, gmail, g.deps)).rejects.toMatchObject({
      code: 'missing_scope',
    });
  });

  it('refreshes the original client/account and returns rotated tokens', async () => {
    const f = setup();
    const r = {
      grant: 'refresh' as const,
      integrationId: 'gmail_one',
      clientId,
      subject: 'subject-one',
      refreshToken: 'original',
    };
    expect((await googleBroker(f.ctx, device, r, gmail, f.deps)).refreshToken).toBe('refresh');
    await expect(
      googleBroker(f.ctx, device, { ...r, subject: 'other' }, gmail, f.deps),
    ).rejects.toMatchObject({
      code: 'oauth_failed',
    });
    await expect(
      googleBroker(f.ctx, device, { ...r, clientId: 'other' }, gmail, f.deps),
    ).rejects.toMatchObject({
      code: 'needs_auth',
    });
  });

  it('reports revocation without returning upstream secrets', async () => {
    const f = setup();
    f.fetchFn.mockResolvedValueOnce(
      Response.json({ error: 'invalid_grant', error_description: 'leaked-token' }, { status: 400 }),
    );
    await expect(googleBroker(f.ctx, device, f.request, gmail, f.deps)).rejects.toMatchObject({
      code: 'needs_auth',
    });
    const g = setup();
    g.fetchFn.mockResolvedValueOnce(Response.json({ error: 'server-only-secret' }, { status: 500 }));
    await expect(googleBroker(g.ctx, device, g.request, gmail, g.deps)).rejects.toThrow(
      'Google could not complete authorization',
    );
  });

  it('verifies refresh responses without an ID token using Google userinfo', async () => {
    const f = setup();
    f.fetchFn.mockResolvedValueOnce(Response.json({ access_token: 'fresh', expires_in: 3600 }));
    f.fetchFn.mockResolvedValueOnce(
      Response.json({ sub: 'subject-one', email: 'one@example.com', email_verified: true }),
    );
    const r = await googleBroker(
      f.ctx,
      device,
      {
        grant: 'refresh',
        integrationId: 'gmail_one',
        clientId,
        subject: 'subject-one',
        refreshToken: 'original',
      },
      gmail,
      f.deps,
    );
    expect(r.accessToken).toBe('fresh');
    expect(r.refreshToken).toBeUndefined();
    expect(f.fetchFn.mock.calls[1]![0]).toBe('https://openidconnect.googleapis.com/v1/userinfo');
    expect(f.verify).not.toHaveBeenCalled();
  });

  it('requires server credentials and HTTPS', async () => {
    const f = setup();
    delete f.ctx.env.GOOGLE_MCP_CLIENT_SECRET;
    await expect(googleBroker(f.ctx, device, f.request, gmail, f.deps)).rejects.toMatchObject({
      code: 'not_configured',
    });
    const g = setup();
    g.ctx.env.PUBLIC_API_URL = 'http://api.example.com';
    await expect(googleBroker(g.ctx, device, g.request, gmail, g.deps)).rejects.toMatchObject({
      code: 'not_configured',
    });
  });

  it.each([200, 502])('sanitizes malformed upstream JSON with status %s', async (status) => {
    const f = setup();
    f.fetchFn.mockResolvedValueOnce(Response.json(null, { status }));
    await expect(googleBroker(f.ctx, device, f.request, gmail, f.deps)).rejects.toMatchObject({
      code: 'oauth_failed',
    });
  });

  describe('per-connector scopes (M8.4)', () => {
    const grant = (scope: string) =>
      Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, id_token: 'id', scope });

    it('accepts Calendar with its own scopes, Google’s long identity names included', async () => {
      const f = setup();
      f.fetchFn.mockResolvedValueOnce(
        grant(
          `openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile ${CAL}`,
        ),
      );
      await expect(googleBroker(f.ctx, device, f.request, calendar, f.deps)).resolves.toMatchObject({
        accessToken: 'a',
      });
    });

    it('refuses Calendar without its required scopes, naming Calendar', async () => {
      const f = setup();
      f.fetchFn.mockResolvedValueOnce(grant(`openid email profile ${scope}`));
      await expect(googleBroker(f.ctx, device, f.request, calendar, f.deps)).rejects.toMatchObject({
        code: 'missing_scope',
        message: expect.stringContaining('Google Calendar'),
      });
    });

    it('never returns a token with more access than the connector allows', async () => {
      const f = setup();
      f.fetchFn.mockResolvedValueOnce(
        grant(`openid email profile ${CAL} https://www.googleapis.com/auth/gmail.modify`),
      );
      await expect(googleBroker(f.ctx, device, f.request, calendar, f.deps)).rejects.toMatchObject({
        code: 'scope_not_allowed',
      });
      const g = setup();
      g.fetchFn.mockResolvedValueOnce(grant(`${scope} https://www.googleapis.com/auth/drive`));
      await expect(googleBroker(g.ctx, device, g.request, gmail, g.deps)).rejects.toMatchObject({
        code: 'scope_not_allowed',
      });
    });

    it('applies the same rules to refreshes', async () => {
      const f = setup();
      f.fetchFn.mockResolvedValueOnce(
        Response.json({ access_token: 'a', expires_in: 3600, id_token: 'id', scope }),
      );
      await expect(
        googleBroker(
          f.ctx,
          device,
          { grant: 'refresh', integrationId: 'cal', clientId, subject: 'subject-one', refreshToken: 'r' },
          calendar,
          f.deps,
        ),
      ).rejects.toMatchObject({ code: 'missing_scope' });
    });
  });
});
