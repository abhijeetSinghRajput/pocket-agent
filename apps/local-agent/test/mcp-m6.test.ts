import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IntegrationRequestPayload, type IntegrationAction } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeServer } from '../src/integrations/auth-probe.js';
import { IntegrationConfig, type OAuthSettings } from '../src/integrations/config.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { PhoneSignIns } from '../src/integrations/google-oauth.js';
import { collectIcons, IconStore } from '../src/integrations/icon-fetch.js';
import {
  CodeSignIns,
  DeviceSignIns,
  OAuthFlowError,
  OAuthTokenSource,
  revokeTokens,
} from '../src/integrations/oauth-flows.js';
import { IntegrationRemote } from '../src/integrations/remote.js';
import { mirrorOf } from '../src/integrations/snapshot.js';
import { Upstream } from '../src/integrations/upstream.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Milestone 6 on the PC (docs/mcp-integrations-m6-plan.md): probing, generic sign-in (device flow and code
 * flow), refresh, revocation, icons, the mirror, per-PC storage. A small fake internet answers by URL.
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

type Route = (req: {
  url: string;
  method: string;
  body: string;
  headers: Headers;
}) => Response | Promise<Response>;
function fakeNet(routes: Record<string, Route>) {
  const calls: { url: string; method: string; body: string; auth: string | null }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      init?.body instanceof URLSearchParams
        ? init.body.toString()
        : typeof init?.body === 'string'
          ? init.body
          : '';
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? 'GET', body, auth: headers.get('authorization') });
    const key = Object.keys(routes).find((k) => url === k || url.startsWith(k + '?'));
    if (!key) return new Response('not found', { status: 404 });
    return routes[key]!({ url, method: init?.method ?? 'GET', body, headers });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

async function home() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-m6-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const mcpOk =
  (serverInfo: Record<string, unknown> = { name: 's', version: '1' }) =>
  () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo },
    });
const challenge =
  (prm: string, extra = '') =>
  () =>
    new Response('unauthorized', {
      status: 401,
      headers: { 'www-authenticate': `Bearer error="invalid_request", resource_metadata="${prm}"${extra}` },
    });

// ---------------------------------------------------------------- probe

describe('probe: what a server needs (plan §2.1)', () => {
  it('none: initialize works without credentials; server icons are reported', async () => {
    const net = fakeNet({
      'https://mcp.deepwiki.com/mcp': mcpOk({
        name: 'deepwiki',
        version: '1',
        icons: [{ src: 'https://x/i.png' }],
      }),
    });
    const r = await probeServer('https://mcp.deepwiki.com/mcp', net.fetch);
    expect(r).toMatchObject({ kind: 'none', serverInfo: { icons: [{ src: 'https://x/i.png' }] } });
  });

  it('GitHub: 401 + resource metadata → the shared device sign-in (no registration needed)', async () => {
    const net = fakeNet({
      'https://api.githubcopilot.com/mcp/': challenge(
        'https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/',
      ),
      'https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/': () =>
        Response.json({
          resource: 'https://api.githubcopilot.com/mcp/',
          authorization_servers: ['https://github.com/login/oauth'],
        }),
    });
    const r = await probeServer('https://api.githubcopilot.com/mcp/', net.fetch, { template: 'github' });
    expect(r.kind).toBe('oauth');
    expect(r.oauth).toMatchObject({
      method: 'device',
      connector: 'github',
      issuer: 'https://github.com/login/oauth',
      deviceEndpoint: 'https://github.com/login/device/code',
      scopes: ['repo'],
    });
  });

  const notionLike = (meta: Record<string, unknown>, prmExtra: Record<string, unknown> = {}) =>
    fakeNet({
      'https://mcp.example.com/mcp': challenge(
        'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
        ', scope="read"',
      ),
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': () =>
        Response.json({
          resource: 'https://mcp.example.com/mcp',
          authorization_servers: ['https://auth.example.com'],
          ...prmExtra,
        }),
      'https://auth.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          code_challenge_methods_supported: ['S256'],
          ...meta,
        }),
    });

  it('code flow with dynamic registration (like Notion / Linear)', async () => {
    const net = notionLike(
      {
        registration_endpoint: 'https://auth.example.com/register',
        revocation_endpoint: 'https://auth.example.com/revoke',
      },
      { resource_documentation: 'https://docs.example.com/mcp' },
    );
    const r = await probeServer('https://mcp.example.com/mcp', net.fetch);
    expect(r).toMatchObject({
      kind: 'oauth',
      signInUnavailable: null,
      serverDocs: 'https://docs.example.com/mcp',
      oauth: {
        method: 'code',
        issuer: 'https://auth.example.com',
        registrationEndpoint: 'https://auth.example.com/register',
        resource: 'https://mcp.example.com/mcp',
        scopes: ['read'],
      },
    });
  });

  it('oauth without any way to register a client (like Slack) → says so', async () => {
    const r = await probeServer('https://mcp.example.com/mcp', notionLike({}).fetch);
    expect(r.kind).toBe('oauth');
    expect(r.signInUnavailable).toMatch(/can't register/);
  });

  it('refuses metadata that does not check out → manual (never guesses)', async () => {
    expect(
      (
        await probeServer(
          'https://mcp.example.com/mcp',
          notionLike({ issuer: 'https://evil.example.com' }).fetch,
        )
      ).kind,
    ).toBe('manual');
    expect(
      (
        await probeServer(
          'https://mcp.example.com/mcp',
          notionLike({ code_challenge_methods_supported: ['plain'] }).fetch,
        )
      ).kind,
    ).toBe('manual');
    expect(
      (
        await probeServer(
          'https://mcp.example.com/mcp',
          notionLike({ token_endpoint: 'http://auth.example.com/token' }).fetch,
        )
      ).kind,
    ).toBe('manual');
    expect(
      (
        await probeServer(
          'https://mcp.example.com/mcp',
          notionLike({}, { resource: 'https://other.example.com/mcp' }).fetch,
        )
      ).kind,
    ).toBe('manual');
    expect(
      (
        await probeServer(
          'https://mcp.example.com/mcp',
          notionLike({}, { authorization_servers: ['http://auth.example.com'] }).fetch,
        )
      ).kind,
    ).toBe('manual');
  });

  it('401 without metadata → manual, NOT "needs an API key" (owner decision §10.6)', async () => {
    const net = fakeNet({ 'https://mcp.example.com/mcp': () => new Response('no', { status: 401 }) });
    const r = await probeServer('https://mcp.example.com/mcp', net.fetch);
    expect(r).toEqual({
      kind: 'manual',
      signInUnavailable: null,
      serverDocs: null,
      detectedBy: 'initialize',
    });
  });

  it('server errors and non-MCP answers → unknown', async () => {
    expect(
      (
        await probeServer(
          'https://a.example.com/mcp',
          fakeNet({ 'https://a.example.com/mcp': () => new Response('x', { status: 500 }) }).fetch,
        )
      ).kind,
    ).toBe('unknown');
    expect(
      (
        await probeServer(
          'https://a.example.com/mcp',
          fakeNet({ 'https://a.example.com/mcp': () => new Response('<html>') }).fetch,
        )
      ).kind,
    ).toBe('unknown');
    expect(
      (
        await probeServer('https://a.example.com/mcp', (async () => {
          throw new Error('blocked address');
        }) as typeof fetch)
      ).kind,
    ).toBe('unknown');
  });

  it('a server docs link that is not https is dropped', async () => {
    const r = await probeServer(
      'https://mcp.example.com/mcp',
      notionLike(
        { registration_endpoint: 'https://auth.example.com/register' },
        { resource_documentation: 'javascript:alert(1)' },
      ).fetch,
    );
    expect(r.serverDocs).toBeNull();
  });
});

// ---------------------------------------------------------------- device flow

const GH: OAuthSettings = {
  method: 'device',
  connector: 'github',
  issuer: 'https://github.com/login/oauth',
  tokenEndpoint: 'https://github.com/login/oauth/access_token',
  deviceEndpoint: 'https://github.com/login/device/code',
  resource: 'https://api.githubcopilot.com/mcp/',
  scopes: ['repo'],
};

function deviceNet(
  tokenAnswers: Array<Record<string, unknown>>,
  verificationUri = 'https://github.com/login/device',
) {
  return fakeNet({
    'https://github.com/login/device/code': () =>
      Response.json({
        device_code: 'DEV-SECRET',
        user_code: 'ABCD-1234',
        verification_uri: verificationUri,
        expires_in: 900,
        interval: 5,
      }),
    'https://github.com/login/oauth/access_token': () =>
      Response.json(tokenAnswers.shift() ?? { error: 'authorization_pending' }),
    'https://api.github.com/user': () => Response.json({ login: 'octocat' }),
  });
}

async function deviceSetup(answers: Array<Record<string, unknown>>, verificationUri?: string) {
  const vault = Vault.inHome(await home(), testProtector);
  const net = deviceNet(answers, verificationUri);
  let t = 1_000_000;
  const slept: number[] = [];
  const events: string[] = [];
  const devices = new DeviceSignIns({
    vault,
    fetch: net.fetch,
    onSignedIn: (id) => events.push(`signed-in ${id}`),
    onEnded: (id, why) => events.push(`ended ${id} ${why}`),
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  });
  const settle = () => vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 5000 });
  return { vault, net, devices, slept, events, settle };
}

describe('device flow (plan §2.6.1)', () => {
  it('waits while pending, then stores tokens + account and reports', async () => {
    const s = await deviceSetup([
      { error: 'authorization_pending' },
      {
        access_token: 'gho_A',
        token_type: 'bearer',
        scope: 'repo',
        refresh_token: 'ghr_R',
        expires_in: 28800,
        refresh_token_expires_in: 15724800,
      },
    ]);
    const start = await s.devices.start('github', GH);
    expect(start).toMatchObject({
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      interval: 5,
    });
    expect(s.devices.isPending('github')).toBe(true);
    await s.settle();
    expect(s.events).toEqual(['signed-in github']);
    expect(s.devices.isPending('github')).toBe(false);
    const t = await s.vault.getOAuthTokens('github');
    expect(t).toMatchObject({
      accessToken: 'gho_A',
      refreshToken: 'ghr_R',
      account: 'octocat',
      clientId: 'Ov23liGmlD0bNsXESjNp',
      scope: 'repo',
    });
    expect(s.slept).toEqual([5000, 5000]);
    // the device code was only ever sent to GitHub's token endpoint
    expect(
      s.net.calls.filter((c) => c.body.includes('DEV-SECRET')).every((c) => c.url === GH.tokenEndpoint),
    ).toBe(true);
  });

  it('slow_down adds 5 s for the rest of the flow', async () => {
    const s = await deviceSetup([
      { error: 'slow_down' },
      { error: 'authorization_pending' },
      { access_token: 'gho_A' },
    ]);
    await s.devices.start('github', GH);
    await s.settle();
    expect(s.slept).toEqual([5000, 10000, 10000]);
  });

  it('declined → ended, no tokens', async () => {
    const s = await deviceSetup([{ error: 'access_denied' }]);
    await s.devices.start('github', GH);
    await s.settle();
    expect(s.events).toEqual(['ended github declined']);
    expect(await s.vault.getOAuthTokens('github')).toBeUndefined();
  });

  it('never polls past the expiry', async () => {
    const s = await deviceSetup(Array.from({ length: 500 }, () => ({ error: 'authorization_pending' })));
    await s.devices.start('github', GH);
    await new Promise((r) => setTimeout(r, 300));
    expect(s.events).toEqual(['ended github expired']);
    expect(s.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(900_000);
  });

  it('refuses a verification page on any host but the verified one (anti-phishing)', async () => {
    for (const uri of [
      'https://github.com.evil.example/login/device',
      'https://evil.example/device',
      'http://github.com/login/device',
    ]) {
      const s = await deviceSetup([], uri);
      await expect(s.devices.start('github', GH)).rejects.toMatchObject({ code: 'unexpected_host' });
      expect(s.devices.isPending('github')).toBe(false);
    }
  });

  it('cancel stops polling; a second start replaces the first', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const net = deviceNet([]);
    const waiting: Array<() => void> = [];
    const devices = new DeviceSignIns({
      vault,
      fetch: net.fetch,
      onSignedIn: () => undefined,
      onEnded: () => undefined,
      sleep: () => new Promise<void>((r) => waiting.push(r)),
    });
    await devices.start('github', GH);
    await devices.start('github', GH); // replaces the first (cancelled)
    devices.cancel('github');
    waiting.forEach((w) => w());
    await new Promise((r) => setTimeout(r, 30));
    expect(net.calls.filter((c) => c.url === GH.tokenEndpoint)).toHaveLength(0);
    expect(devices.isPending('github')).toBe(false);
  });
});

describe('device flow: the account is checked before tokens are stored (Milestone 7)', () => {
  it('a refused account (duplicate / other account) ends the sign-in with nothing stored or revoked', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const net = deviceNet([{ access_token: 'gho_DUP', token_type: 'bearer', refresh_token: 'ghr_DUP' }]);
    const events: string[] = [];
    let t = 1_000_000;
    const devices = new DeviceSignIns({
      vault,
      fetch: net.fetch,
      onSignedIn: (id) => events.push(`signed-in ${id}`),
      onEnded: (id, why) => events.push(`ended ${id} ${why}`),
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      accept: async () => {
        throw new Error('This account is already connected here as Personal');
      },
    });
    await devices.start('github', GH);
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(['ended github refused']);
    expect(await vault.getOAuthTokens('github')).toBeUndefined();
    expect(net.calls.some((c) => /revoke/i.test(c.url))).toBe(false);
  });
});

// ---------------------------------------------------------------- code flow + registration

const CODE: OAuthSettings = {
  method: 'code',
  issuer: 'https://auth.example.com',
  authorizationEndpoint: 'https://auth.example.com/authorize',
  tokenEndpoint: 'https://auth.example.com/token',
  registrationEndpoint: 'https://auth.example.com/register',
  revocationEndpoint: 'https://auth.example.com/revoke',
  resource: 'https://mcp.example.com/mcp',
  scopes: ['read'],
};
const CB = 'https://pocket-agent-api.onrender.com/integrations/oauth/callback';
const state = 'S'.repeat(43);

describe('code flow with dynamic registration (plan §2.3)', () => {
  async function setup() {
    const vault = Vault.inHome(await home(), testProtector);
    let registrations = 0;
    const net = fakeNet({
      'https://auth.example.com/register': () => {
        registrations++;
        return Response.json({ client_id: `client-${registrations}` }, { status: 201 });
      },
      'https://auth.example.com/token': ({ body }) =>
        new URLSearchParams(body).get('code') === 'good'
          ? Response.json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 })
          : Response.json({ error: 'invalid_grant' }, { status: 400 }),
    });
    return { vault, net, codes: new CodeSignIns(vault, net.fetch), regs: () => registrations };
  }

  it('registers once per authorization server and reuses it; PKCE S256, resource and state in the URL', async () => {
    const s = await setup();
    const pid = randomUUID();
    const url = new URL(
      await s.codes.start('linear', CODE, { state, pendingRequestId: pid, redirectUri: CB }),
    );
    expect(url.origin + url.pathname).toBe('https://auth.example.com/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: CB,
      state,
      code_challenge_method: 'S256',
      resource: 'https://mcp.example.com/mcp',
      scope: 'read',
    });
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await s.codes.start('linear', CODE, { state, pendingRequestId: randomUUID(), redirectUri: CB });
    expect(s.regs()).toBe(1);
    expect((await s.vault.getRegistration('https://auth.example.com'))?.clientId).toBe('client-1');
  });

  it('finishes only its own pending sign-in, once; checks the issuer', async () => {
    const s = await setup();
    const pid = randomUUID();
    await s.codes.start('linear', CODE, { state, pendingRequestId: pid, redirectUri: CB });
    await expect(
      s.codes.finish('linear', CODE, { state: 'X'.repeat(43), pendingRequestId: pid, code: 'good' }),
    ).rejects.toBeInstanceOf(OAuthFlowError);
    await s.codes.start('linear', CODE, { state, pendingRequestId: pid, redirectUri: CB });
    await expect(
      s.codes.finish('linear', CODE, {
        state,
        pendingRequestId: pid,
        code: 'good',
        iss: 'https://evil.example.com',
      }),
    ).rejects.toThrow(/different service/);
    await s.codes.start('linear', CODE, { state, pendingRequestId: pid, redirectUri: CB });
    const t = await s.codes.finish('linear', CODE, {
      state,
      pendingRequestId: pid,
      code: 'good',
      iss: 'https://auth.example.com',
    });
    expect(t).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1', clientId: 'client-1' });
    await expect(
      s.codes.finish('linear', CODE, { state, pendingRequestId: pid, code: 'good' }),
    ).rejects.toThrow(/already used/);
    // the verifier went to the token endpoint only
    const tokenCall = s.net.calls.find((c) => c.url === CODE.tokenEndpoint && c.body.includes('code=good'))!;
    expect(new URLSearchParams(tokenCall.body).get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('a service that refuses registration → not_supported / oauth_failed, nothing stored', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const net = fakeNet({ 'https://auth.example.com/register': () => new Response('no', { status: 403 }) });
    const codes = new CodeSignIns(vault, net.fetch);
    await expect(
      codes.start('x', CODE, { state, pendingRequestId: randomUUID(), redirectUri: CB }),
    ).rejects.toMatchObject({ code: 'oauth_failed' });
    await expect(
      codes.start(
        'x',
        { ...CODE, registrationEndpoint: undefined },
        { state, pendingRequestId: randomUUID(), redirectUri: CB },
      ),
    ).rejects.toMatchObject({ code: 'not_supported' });
    expect(await vault.getRegistration('https://auth.example.com')).toBeUndefined();
  });
});

describe('a registration that comes with a secret (Supabase, 2026-12-15)', () => {
  /** Like Supabase: a secret is issued even for a public client, and the token endpoint refuses without it. */
  async function setup(opts: { basic?: boolean; noneAllowed?: boolean } = {}) {
    const vault = Vault.inHome(await home(), testProtector);
    let registrations = 0;
    const net = fakeNet({
      'https://auth.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: 'https://auth.example.com',
          token_endpoint_auth_methods_supported: opts.noneAllowed
            ? ['none', 'client_secret_post']
            : ['client_secret_basic', 'client_secret_post'],
        }),
      'https://auth.example.com/register': () => {
        registrations++;
        return Response.json(
          {
            client_id: `client-${registrations}`,
            client_secret: `secret-${registrations}`,
            client_secret_expires_at: 0,
            ...(opts.basic ? { token_endpoint_auth_method: 'client_secret_basic' } : {}),
          },
          { status: 201 },
        );
      },
      'https://auth.example.com/token': ({ body, headers }) => {
        const b = new URLSearchParams(body);
        const basic = headers.get('authorization');
        const secret = basic
          ? Buffer.from(basic.replace(/^Basic /, ''), 'base64')
              .toString()
              .split(':')[1]
          : b.get('client_secret');
        if (!secret?.startsWith('secret-'))
          return Response.json({ message: 'Required parameter: client_secret' }, { status: 422 });
        return Response.json({
          access_token: `at-${b.get('grant_type')}`,
          refresh_token: 'rt',
          expires_in: 60,
        });
      },
    });
    return { vault, net, codes: new CodeSignIns(vault, net.fetch), regs: () => registrations };
  }
  const signIn = async (s: Awaited<ReturnType<typeof setup>>) => {
    const pid = randomUUID();
    await s.codes.start('supabase', CODE, { state, pendingRequestId: pid, redirectUri: CB });
    return s.codes.finish('supabase', CODE, { state, pendingRequestId: pid, code: 'good' });
  };

  it('keeps the secret in the vault and sends it to the token endpoint only (in the body by default)', async () => {
    const s = await setup();
    expect(await signIn(s)).toMatchObject({ accessToken: 'at-authorization_code', clientId: 'client-1' });
    expect(await s.vault.getRegistration('https://auth.example.com')).toMatchObject({
      clientId: 'client-1',
      clientSecret: 'secret-1',
      tokenAuth: 'client_secret_post',
    });
    // Registered as the kind of client the token endpoint takes.
    const reg = s.net.calls.find((c) => c.url === CODE.registrationEndpoint)!;
    expect(JSON.parse(reg.body)).toMatchObject({ token_endpoint_auth_method: 'client_secret_post' });
    const authorize = s.net.calls.filter((c) => !c.url.startsWith(CODE.tokenEndpoint));
    expect(authorize.some((c) => c.url.includes('secret-1') || c.body.includes('secret-1'))).toBe(false);
  });

  it('client_secret_basic when the registration says so', async () => {
    const s = await setup({ basic: true });
    await signIn(s);
    const token = s.net.calls.find((c) => c.url === CODE.tokenEndpoint)!;
    expect(token.auth).toMatch(/^Basic /);
    expect(new URLSearchParams(token.body).has('client_secret')).toBe(false);
  });

  it('a refresh sends the secret too', async () => {
    const s = await setup();
    const tokens = await signIn(s);
    await s.vault.setOAuthTokens('supabase', { ...tokens, expiresAt: 1 });
    const src = new OAuthTokenSource(s.vault, 'supabase', CODE, s.net.fetch);
    expect(await src.accessToken()).toBe('at-refresh_token');
  });

  it('a registration kept from before (no secret) is made again where the token endpoint needs one', async () => {
    const s = await setup();
    await s.vault.setRegistration('https://auth.example.com', {
      clientId: 'old-public',
      redirectUri: CB,
      registeredAt: 'x',
    });
    expect(await signIn(s)).toMatchObject({ clientId: 'client-1' });
    expect(s.regs()).toBe(1);
    // ...but not where a public client is fine.
    const t = await setup({ noneAllowed: true });
    await t.vault.setRegistration('https://auth.example.com', {
      clientId: 'old-public',
      redirectUri: CB,
      registeredAt: 'x',
    });
    const pid = randomUUID();
    const url = new URL(await t.codes.start('x', CODE, { state, pendingRequestId: pid, redirectUri: CB }));
    expect(url.searchParams.get('client_id')).toBe('old-public');
    expect(t.regs()).toBe(0);
  });

  it("the server's own reason when it gives no token", async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const net = fakeNet({
      'https://auth.example.com/register': () => Response.json({ client_id: 'c' }, { status: 201 }),
      'https://auth.example.com/token': () =>
        Response.json({ message: 'Required parameter: client_secret' }, { status: 422 }),
    });
    const codes = new CodeSignIns(vault, net.fetch);
    const pid = randomUUID();
    await codes.start('x', CODE, { state, pendingRequestId: pid, redirectUri: CB });
    await expect(codes.finish('x', CODE, { state, pendingRequestId: pid, code: 'good' })).rejects.toThrow(
      /Required parameter: client_secret/,
    );
  });
});

describe('Client ID Metadata Document when registration is refused (Vercel, 2026-12-12)', () => {
  const METADATA = 'https://pocket-agent-api.onrender.com/oauth/client-metadata.json';
  const net = (cimd: boolean) =>
    fakeNet({
      'https://auth.example.com/register': () =>
        Response.json({ error: 'invalid_redirect_uri' }, { status: 400 }),
      'https://auth.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          code_challenge_methods_supported: ['S256'],
          ...(cimd ? { client_id_metadata_document_supported: true } : {}),
        }),
    });

  it("signs in as Pocket Agent's metadata document, kept for the next sign-in", async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const n = net(true);
    const codes = new CodeSignIns(vault, n.fetch);
    const url = new URL(
      await codes.start('vercel', CODE, { state, pendingRequestId: randomUUID(), redirectUri: CB }),
    );
    expect(url.searchParams.get('client_id')).toBe(METADATA);
    expect(url.searchParams.get('redirect_uri')).toBe(CB);
    expect((await vault.getRegistration('https://auth.example.com'))?.clientId).toBe(METADATA);
    // Kept: the next sign-in registers nothing (it only reads the server's metadata for its scopes).
    const registers = () => n.calls.filter((c) => c.url.endsWith('/register')).length;
    const before = registers();
    await codes.start('vercel', CODE, { state, pendingRequestId: randomUUID(), redirectUri: CB });
    expect(registers()).toBe(before);
  });

  it('a server without CIMD still says it refused, and nothing is stored', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const codes = new CodeSignIns(vault, net(false).fetch);
    await expect(
      codes.start('x', CODE, { state, pendingRequestId: randomUUID(), redirectUri: CB }),
    ).rejects.toMatchObject({ code: 'oauth_failed' });
    expect(await vault.getRegistration('https://auth.example.com')).toBeUndefined();
  });

  it('never as a metadata document on an address that is not https', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const codes = new CodeSignIns(vault, net(true).fetch);
    await expect(
      codes.start('x', CODE, { state, pendingRequestId: randomUUID(), redirectUri: 'http://127.0.0.1:5/cb' }),
    ).rejects.toMatchObject({ code: 'oauth_failed' });
  });
});

describe('code flow scopes', () => {
  const meta = (scopes: string[], grants?: string[]) =>
    fakeNet({
      'https://auth.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: 'https://auth.example.com',
          scopes_supported: scopes,
          ...(grants ? { grant_types_supported: grants } : {}),
        }),
    });
  it('adds offline_access when the server offers it, so a refresh token is issued (Vercel, Firecrawl)', async () => {
    const vault = Vault.inHome(await home(), testProtector);
    const offered = new CodeSignIns(vault, meta(['openid', 'offline_access']).fetch);
    expect(await offered.scopesFor({ ...CODE, scopes: ['openid'] })).toEqual(['openid', 'offline_access']);
    const notOffered = new CodeSignIns(vault, meta(['openid']).fetch);
    expect(await notOffered.scopesFor({ ...CODE, scopes: ['openid'] })).toEqual(['openid']);
    const noRefresh = new CodeSignIns(
      vault,
      meta(['openid', 'offline_access'], ['authorization_code']).fetch,
    );
    expect(await noRefresh.scopesFor({ ...CODE, scopes: ['openid'] })).toEqual(['openid']);
    // An empty request keeps the server's default set.
    expect(await offered.scopesFor({ ...CODE, scopes: [] })).toEqual([]);
  });
});

// ---------------------------------------------------------------- refresh, revocation, storage

describe('tokens: refresh and revocation (plan §7)', () => {
  async function setup(tokens: Record<string, unknown>, answer: () => Response | Promise<Response>) {
    const vault = Vault.inHome(await home(), testProtector);
    await vault.setOAuthTokens('github', {
      clientId: 'Ov23liGmlD0bNsXESjNp',
      obtainedAt: 'x',
      accessToken: 'old',
      ...tokens,
    } as never);
    let refreshes = 0;
    const net = fakeNet({
      'https://github.com/login/oauth/access_token': () => {
        refreshes++;
        return answer();
      },
    });
    let t = 10_000_000;
    const src = new OAuthTokenSource(vault, 'github', GH, net.fetch, () => t);
    return { vault, src, net, refreshes: () => refreshes, advance: (ms: number) => (t += ms) };
  }

  it('uses a fresh token without asking anyone', async () => {
    const s = await setup({ expiresAt: 10_000_000 + 3_600_000, refreshToken: 'r1' }, () => Response.json({}));
    expect(await s.src.accessToken()).toBe('old');
    expect(s.refreshes()).toBe(0);
  });

  it('refreshes near expiry with the client id only; rotated refresh token saved with the new access token', async () => {
    const s = await setup({ expiresAt: 10_000_000 + 60_000, refreshToken: 'r1' }, () =>
      Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 }),
    );
    expect(await s.src.accessToken()).toBe('new');
    const body = new URLSearchParams(s.net.calls[0]!.body);
    expect(Object.fromEntries(body)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'r1',
      client_id: 'Ov23liGmlD0bNsXESjNp',
    });
    expect(body.has('client_secret')).toBe(false);
    expect(await s.vault.getOAuthTokens('github')).toMatchObject({ accessToken: 'new', refreshToken: 'r2' });
  });

  it('concurrent calls share one refresh', async () => {
    const s = await setup({ expiresAt: 10_000_000, refreshToken: 'r1' }, () =>
      Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 }),
    );
    const all = await Promise.all([s.src.accessToken(), s.src.accessToken(), s.src.accessToken()]);
    expect(all).toEqual(['new', 'new', 'new']);
    expect(s.refreshes()).toBe(1);
  });

  it('a refused refresh means signed out (no retry storm); an expired refresh token is not even sent', async () => {
    const s = await setup({ expiresAt: 10_000_000, refreshToken: 'r1' }, () =>
      Response.json({ error: 'invalid_grant' }, { status: 400 }),
    );
    await expect(s.src.accessToken()).rejects.toThrow(/signed this PC out/);
    expect(s.src.lostSignIn).toBe(true);
    expect(s.refreshes()).toBe(1);
    const e = await setup({ expiresAt: 10_000_000, refreshToken: 'r1', refreshExpiresAt: 9_000_000 }, () =>
      Response.json({}),
    );
    await expect(e.src.accessToken()).rejects.toThrow(/expired/);
    expect(e.refreshes()).toBe(0);
  });

  it('two token sources of one integration share one refresh (a rotating refresh token is spent once)', async () => {
    const s = await setup({ expiresAt: 10_000_000, refreshToken: 'r1' }, () =>
      Response.json({ access_token: 'new', refresh_token: 'r2', expires_in: 28800 }),
    );
    const other = new OAuthTokenSource(s.vault, 'github', GH, s.net.fetch, () => 10_000_000);
    const all = await Promise.all([s.src.accessToken(), other.accessToken()]);
    expect(all).toEqual(['new', 'new']);
    expect(s.refreshes()).toBe(1);
  });

  it('refused because another process already rotated the refresh token: uses what it saved, stays signed in', async () => {
    const other: { vault?: Vault } = {};
    const s = await setup({ expiresAt: 10_000_000, refreshToken: 'r1' }, async () => {
      await other.vault!.setOAuthTokens('github', {
        accessToken: 'theirs',
        refreshToken: 'r9',
        expiresAt: 10_000_000 + 3_600_000,
        clientId: 'Ov23liGmlD0bNsXESjNp',
        obtainedAt: 'x',
      });
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    });
    other.vault = s.vault;
    expect(await s.src.accessToken()).toBe('theirs');
    expect(s.src.lostSignIn).toBe(false);
  });

  it('a busy or failing token endpoint does not sign the PC out', async () => {
    for (const answer of [
      () => new Response('down', { status: 503 }),
      () => Response.json({ error: 'temporarily_unavailable' }, { status: 400 }),
    ]) {
      const s = await setup({ expiresAt: 10_000_000, refreshToken: 'r1' }, answer);
      await expect(s.src.accessToken()).rejects.toThrow(/could not refresh/);
      expect(s.src.lostSignIn).toBe(false);
      expect((await s.vault.getOAuthTokens('github'))?.refreshToken).toBe('r1');
    }
  });

  it('revocation: RFC 7009 when offered; GitHub (none offered) → false, caller deletes locally', async () => {
    const net = fakeNet({ 'https://auth.example.com/revoke': () => new Response(null, { status: 200 }) });
    const t = { accessToken: 'a', refreshToken: 'r', clientId: 'c', obtainedAt: 'x' };
    expect(await revokeTokens(net.fetch, CODE, t)).toBe(true);
    expect(net.calls.map((c) => new URLSearchParams(c.body).get('token_type_hint'))).toEqual([
      'refresh_token',
      'access_token',
    ]);
    expect(await revokeTokens(net.fetch, GH, t)).toBe(false);
  });

  it('tokens are per PC: another PC home never sees them', async () => {
    const a = Vault.inHome(await home(), testProtector);
    const b = Vault.inHome(await home(), testProtector);
    await a.setOAuthTokens('github', { accessToken: 'only-a', clientId: 'c', obtainedAt: 'x' });
    expect(await b.getOAuthTokens('github')).toBeUndefined();
    await a.setOAuthTokens('github', undefined);
    expect(await a.getOAuthTokens('github')).toBeUndefined();
  });
});

// ---------------------------------------------------------------- icons

const PNG24 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAEklEQVR42mP8z8DwnwEJMI4KAAD1hwHw1ckFygAAAABJRU5ErkJggg==',
  'base64',
);

describe('server icons (plan §3.4, §11)', () => {
  it('accepts a real PNG data: icon, stores it by hash; refuses SVG, fakes and mismatches', async () => {
    const store = IconStore.inHome(await home());
    const net = fakeNet({
      'https://icons.example.com/big.png': () =>
        new Response(new Uint8Array(200 * 1024), { headers: { 'content-type': 'image/png' } }),
      'https://icons.example.com/fake.png': () =>
        new Response('<svg/>', { headers: { 'content-type': 'image/png' } }),
    });
    const refs = await collectIcons(
      [
        { src: `data:image/png;base64,${PNG24.toString('base64')}`, mimeType: 'image/png', theme: 'light' },
        { src: 'data:image/svg+xml;base64,PHN2Zz4=', theme: 'dark' },
        { src: 'https://icons.example.com/big.png', mimeType: 'image/png', theme: 'dark' },
      ],
      net.fetch,
      store,
    );
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ mimeType: 'image/png', theme: 'light', size: PNG24.length });
    expect((await store.get(refs[0]!.sha256))?.equals(PNG24)).toBe(true);
    expect(
      await collectIcons(
        [{ src: 'https://icons.example.com/fake.png', mimeType: 'image/png' }],
        net.fetch,
        store,
      ),
    ).toEqual([]);
    expect(
      await collectIcons([{ src: `data:image/jpeg;base64,${PNG24.toString('base64')}` }], net.fetch, store),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------- mirror and the request handler

describe('mirror and requests (plan §2.7)', () => {
  it('the mirror says how it connects, with no token, code or raw server text', async () => {
    const config = {
      id: 'github',
      name: 'GitHub',
      template: 'github',
      enabled: true,
      transport: { type: 'http' as const, url: 'https://api.githubcopilot.com/mcp/', headers: {} },
      secrets: [{ name: 'Authorization', target: 'header' as const, prefix: 'Bearer ' }],
      auth: { kind: 'none' as const },
      agents: 'all' as const,
      tools: {},
      sensitive: [],
      createdAt: 'x',
      origin: 'phone' as const,
      trust: 'trusted' as const,
      allowPrivateNetwork: false,
      fingerprints: {},
      changedTools: [],
      oauth: GH,
      probe: {
        kind: 'oauth' as const,
        signInUnavailable: null,
        serverDocs: null,
        checkedAt: '2026-12-07T10:00:00.000Z',
      },
    };
    const vault = {
      version: 1 as const,
      retiredKeyIds: [],
      registrations: {},
      integrations: {
        github: {
          secrets: {},
          oauth: {
            accessToken: 'gho_SECRET',
            refreshToken: 'ghr_SECRET',
            clientId: 'c',
            obtainedAt: 'x',
            account: 'octocat',
          },
        },
      },
    };
    const status = {
      state: 'ready' as const,
      authSignal: {
        status: 403,
        wwwAuthenticate: 'Bearer error="insufficient_scope", scope="repo"',
        body: 'Forbidden: insufficient scopes',
      },
    };
    const m = mirrorOf(config, status, vault, { pendingDevice: () => true, icons: () => [] });
    expect(m.connection).toEqual({
      kind: 'oauth',
      signIn: {
        method: 'device',
        host: 'github.com',
        signedIn: true,
        account: 'octocat',
        scopes: ['repo'],
        pending: true,
      },
      signInUnavailable: null,
      failure: { kind: 'insufficient_scope', scopes: ['repo'] },
      serverDocs: null,
      checkedAt: '2026-12-07T10:00:00.000Z',
      clientSource: 'shared',
    });
    const text = JSON.stringify(m);
    for (const secret of ['gho_SECRET', 'ghr_SECRET', 'Forbidden', 'DEV-SECRET'])
      expect(text).not.toContain(secret);
  });

  it('device start: the user code is answered once and never written to the request log', async () => {
    const dir = await home();
    const store = IntegrationStore.inHome(dir);
    const vault = Vault.inHome(dir, testProtector);
    const net = deviceNet([]);
    const gateway = new McpGateway({ store, vault, fetch: net.fetch });
    await store.add({
      id: 'github',
      name: 'GitHub',
      template: 'github',
      transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
      origin: 'phone',
      oauth: GH,
    });
    await gateway.reload();
    const devices = new DeviceSignIns({
      vault,
      fetch: net.fetch,
      onSignedIn: () => undefined,
      onEnded: () => undefined,
      sleep: () => new Promise(() => undefined), // waits forever: the test only looks at the answer
    });
    const remote = new IntegrationRemote({
      home: dir,
      store,
      vault,
      gateway,
      signIns: new PhoneSignIns(),
      deviceId: '0192f7a0-0000-7000-8000-000000000001',
      callbackUrl: 'https://api.example/integrations/google/callback',
      oauthCallbackUrl: CB,
      devices,
      codes: new CodeSignIns(vault, net.fetch),
      mirrorExtras: { pendingDevice: (id) => devices.isPending(id) },
      onChanged: () => undefined,
      fetch: net.fetch,
    });
    cleanups.push(async () => {
      devices.cancelAll();
      await gateway.close();
    });
    const ask = (request: IntegrationAction, ifRevision?: number) =>
      remote.handle(
        IntegrationRequestPayload.parse({
          requestId: randomUUID(),
          deviceId: '0192f7a0-0000-7000-8000-000000000001',
          ...(ifRevision !== undefined ? { ifRevision } : {}),
          request,
        }),
      );
    const a = await ask({ action: 'oauth_device_start', integrationId: 'github' });
    expect(a).toMatchObject({
      ok: true,
      device: { userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' },
    });
    expect(a.integration?.connection?.signIn).toMatchObject({ pending: true, host: 'github.com' });
    const log = await readFile(path.join(dir, 'integration-requests.json'), 'utf8');
    expect(log).not.toContain('ABCD-1234');
    expect(log).not.toContain('DEV-SECRET');
    // sign-out needs the current revision, deletes the tokens
    await vault.setOAuthTokens('github', { accessToken: 'gho_X', clientId: 'c', obtainedAt: 'x' });
    expect(await ask({ action: 'oauth_signout', integrationId: 'github' })).toMatchObject({
      ok: false,
      error: { code: 'invalid' },
    });
    const ok = await ask({ action: 'oauth_signout', integrationId: 'github' }, await store.revision());
    expect(ok.ok).toBe(true);
    expect(await vault.getOAuthTokens('github')).toBeUndefined();
    expect(devices.isPending('github')).toBe(false);
  });
});

describe('after signing in (found in the live test)', () => {
  const config = () =>
    IntegrationConfig.parse({
      id: 'gh',
      name: 'GitHub',
      template: 'github',
      transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
    });
  const counting = (status: number) => {
    const seen = { n: 0 };
    const fetch = async () => {
      seen.n++;
      return new Response('bad credentials', {
        status,
        headers: status === 401 ? { 'www-authenticate': 'Bearer error="invalid_token"' } : {},
      });
    };
    return { seen, fetch };
  };

  it('a reconnect for new credentials forgets the old 401, so the app no longer says "Sign in again"', async () => {
    const net = counting(401);
    const up = new Upstream(config(), {
      secrets: async () => ({}),
      onElicitation: async () => ({ action: 'decline' }),
      fetch: net.fetch,
    });
    await up.test();
    expect(up.status().authSignal?.status).toBe(401);
    await up.restart();
    expect(up.status().authSignal).toBeUndefined();
    expect(up.status().state).toBe('idle');
    await up.close();
  });

  it('a sign-in found after the server was added sends its token (Firecrawl, 2026-12-11)', async () => {
    const dir = await home();
    const store = IntegrationStore.inHome(dir);
    const vault = Vault.inHome(dir, testProtector);
    const seen: (string | null)[] = [];
    const net = fakeNet({
      'https://mcp.example.com/mcp': ({ headers }) => {
        seen.push(headers.get('authorization'));
        return headers.get('authorization') === 'Bearer fresh'
          ? mcpOk()()
          : new Response('unauthorized', { status: 401 });
      },
    });
    const gateway = new McpGateway({ store, vault, fetch: net.fetch });
    cleanups.push(() => gateway.close());
    // Added first (its upstream made with no sign-in), then the probe finds OAuth and the user signs in.
    await store.add({
      id: 'fc',
      name: 'FC',
      template: 'remote',
      transport: { type: 'http', url: 'https://mcp.example.com/mcp' },
      origin: 'phone',
    });
    await gateway.reload();
    await store.update('fc', (c) => {
      c.oauth = {
        method: 'code',
        issuer: 'https://auth.example.com',
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        resource: 'https://mcp.example.com/mcp',
        scopes: [],
      };
    });
    await vault.setOAuthTokens('fc', { clientId: 'c', obtainedAt: 'x', accessToken: 'fresh' } as never);
    await gateway.reload();
    await gateway.reconnect('fc');
    const s = await gateway.test('fc');
    expect(seen[0]).toBe('Bearer fresh');
    expect(s.state).not.toBe('needs_auth');
  });

  it('Test connection tries the server now, even while an earlier failure is backing off', async () => {
    const net = counting(503);
    const up = new Upstream(config(), {
      secrets: async () => ({}),
      onElicitation: async () => ({ action: 'decline' }),
      fetch: net.fetch,
    });
    const first = await up.test();
    expect(first.retryAt).toBeGreaterThan(Date.now());
    const before = net.seen.n;
    const second = await up.test();
    expect(net.seen.n).toBeGreaterThan(before);
    expect(second.error ?? '').not.toMatch(/retrying in/);
    await up.close();
  });
});
