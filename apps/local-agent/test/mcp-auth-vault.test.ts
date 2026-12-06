import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { GMAIL_SCOPES } from '../src/integrations/catalog.js';
import { McpGateway } from '../src/integrations/gateway.js';
import {
  buildAuthUrl,
  exchangeCode,
  GOOGLE_TOKEN_URL,
  GoogleTokenSource,
  NeedsAuthError,
  parseRedirect,
  waitForLoopbackCode,
} from '../src/integrations/google-oauth.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { platformProtector, Vault } from '../src/integrations/vault.js';
import { dpapiProtect, dpapiUnprotect } from '../src/secret-store.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'pa-vault-'));
  dirs.push(d);
  return d;
}

const client = {
  clientId: 'cid.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-test-secret',
  redirectUri: 'http://localhost:8765/oauth/callback',
};

describe('integration vault', () => {
  it('stores secrets encrypted: the file never contains them in plain text', async () => {
    const v = Vault.inHome(await tmp(), testProtector);
    await v.setSecret('gh', 'Authorization', 'ghp_plaintext_token_123');
    await v.setGoogleClient(client);
    const raw = await readFile(v.file, 'utf8');
    expect(raw).not.toContain('ghp_plaintext_token_123');
    expect(raw).not.toContain('GOCSPX-test-secret');
    expect(await v.getSecrets('gh')).toEqual({ Authorization: 'ghp_plaintext_token_123' });
    expect(await v.getGoogleClient()).toEqual(client);
  });

  it('keeps every concurrent update', async () => {
    const v = Vault.inHome(await tmp(), testProtector);
    await Promise.all(Array.from({ length: 10 }, (_, i) => v.setSecret('srv', `K${i}`, `v${i}`)));
    expect(Object.keys(await v.getSecrets('srv'))).toHaveLength(10);
  });

  it('sees changes made by another process (for example the CLI)', async () => {
    const home = await tmp();
    const agent = Vault.inHome(home, testProtector);
    const cli = Vault.inHome(home, testProtector);
    expect(await agent.getSecrets('x')).toEqual({});
    await cli.setSecret('x', 'TOKEN', 'abcd-1234');
    expect(await agent.getSecrets('x')).toEqual({ TOKEN: 'abcd-1234' });
  });

  it('forgets an integration, and refuses to guess when it cannot decrypt', async () => {
    const home = await tmp();
    const v = Vault.inHome(home, testProtector);
    await v.setSecret('a', 'K', 'v');
    await v.setGoogleTokens('a', { refreshToken: 'r', obtainedAt: 'now' });
    await v.removeIntegration('a');
    expect(await v.getSecrets('a')).toEqual({});
    expect(await v.getGoogleTokens('a')).toBeUndefined();
    await writeFile(v.file, 'garbage');
    await expect(Vault.inHome(home, testProtector).read()).rejects.toThrow(/could not be decrypted/);
    await v.reset();
    expect(await Vault.inHome(home, testProtector).getSecrets('a')).toEqual({});
  });

  it.runIf(process.platform === 'win32')(
    'uses Windows DPAPI with its own entropy',
    async () => {
      const home = await tmp();
      const v = Vault.inHome(home, platformProtector('win32'));
      await v.setSecret('real', 'TOKEN', 'dpapi-secret-ü-✓');
      const blob = await readFile(v.file, 'utf8');
      expect(blob).not.toContain('dpapi-secret');
      expect(await Vault.inHome(home, platformProtector('win32')).getSecrets('real')).toEqual({
        TOKEN: 'dpapi-secret-ü-✓',
      });
      // The device credential's entropy cannot open it.
      await expect(dpapiUnprotect(blob, 'Pocket Agent-device-secret-v1')).rejects.toThrow();
      expect(await dpapiUnprotect(await dpapiProtect('abc', 'e1'), 'e1')).toBe('abc');
    },
    30_000,
  );
});

describe('Google sign-in on the PC', () => {
  it('builds a PKCE consent URL asking for offline access', () => {
    const p = buildAuthUrl(client, GMAIL_SCOPES);
    const u = new URL(p.url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('client_id')).toBe(client.clientId);
    expect(u.searchParams.get('redirect_uri')).toBe(client.redirectUri);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).not.toBe(p.verifier);
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('scope')).toBe(GMAIL_SCOPES.join(' '));
    expect(u.searchParams.get('state')).toBe(p.state);
    expect(p.url).not.toContain(client.clientSecret);
    expect(buildAuthUrl(client, GMAIL_SCOPES).state).not.toBe(p.state);
  });

  it('accepts only the redirect for its own request', () => {
    const p = buildAuthUrl(client, GMAIL_SCOPES);
    expect(parseRedirect(`${client.redirectUri}?state=${p.state}&code=4/abc`, p.state)).toBe('4/abc');
    expect(() => parseRedirect(`${client.redirectUri}?state=other&code=4/abc`, p.state)).toThrow(
      /state mismatch/,
    );
    expect(() =>
      parseRedirect(`${client.redirectUri}?error=access_denied&state=${p.state}`, p.state),
    ).toThrow(/cancelled/);
    expect(() => parseRedirect(`${client.redirectUri}?error=admin_policy_enforced`, p.state)).toThrow(
      /administrator blocks/,
    );
    expect(() => parseRedirect(`${client.redirectUri}?state=${p.state}`, p.state)).toThrow(
      /no authorization code/,
    );
    expect(() => parseRedirect('not a url', p.state)).toThrow();
  });

  it('exchanges the code on the PC with the verifier and secret, only with Google', async () => {
    const seen: Array<{ url: string; body: URLSearchParams }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, body: new URLSearchParams(init.body as URLSearchParams) });
      return Response.json({ access_token: 'ya29.a', refresh_token: '1//r', expires_in: 3600, scope: 's' });
    }) as unknown as typeof fetch;
    const p = buildAuthUrl(client, GMAIL_SCOPES);
    const t = await exchangeCode(client, p, '4/code', fake, 1_000);
    expect(t).toMatchObject({ refreshToken: '1//r', accessToken: 'ya29.a', expiresAt: 1_000 + 3_600_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GOOGLE_TOKEN_URL);
    expect(Object.fromEntries(seen[0]!.body)).toMatchObject({
      grant_type: 'authorization_code',
      code: '4/code',
      code_verifier: p.verifier,
      client_secret: client.clientSecret,
      redirect_uri: client.redirectUri,
    });
    const noRefresh = (async () =>
      Response.json({ access_token: 'x', expires_in: 1 })) as unknown as typeof fetch;
    await expect(exchangeCode(client, p, 'c', noRefresh)).rejects.toThrow(/refresh token/);
  });

  it('refreshes directly with Google only when the token is about to expire, once for concurrent callers', async () => {
    const v = Vault.inHome(await tmp(), testProtector);
    await v.setGoogleClient(client);
    let now = 1_000_000;
    await v.setGoogleTokens('gmail', {
      refreshToken: '1//r',
      accessToken: 'old',
      expiresAt: now + 10 * 60_000,
      obtainedAt: 'x',
    });
    let calls = 0;
    const fake = (async (_url: string, init: RequestInit) => {
      calls++;
      const body = new URLSearchParams(init.body as URLSearchParams);
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('1//r');
      await new Promise((r) => setTimeout(r, 20));
      return Response.json({ access_token: `new${calls}`, expires_in: 3600, refresh_token: '1//rotated' });
    }) as unknown as typeof fetch;
    const src = new GoogleTokenSource(v, 'gmail', fake, () => now);
    expect(await src.accessToken()).toBe('old');
    expect(calls).toBe(0);
    now += 9 * 60_000; // within the refresh margin
    const [a, b] = await Promise.all([src.accessToken(), src.accessToken()]);
    expect([a, b]).toEqual(['new1', 'new1']);
    expect(calls).toBe(1);
    expect((await v.getGoogleTokens('gmail'))?.refreshToken).toBe('1//rotated');
  });

  it('a revoked sign-in means "needs sign-in", never a crash', async () => {
    const v = Vault.inHome(await tmp(), testProtector);
    await v.setGoogleClient(client);
    const src = new GoogleTokenSource(v, 'gmail', fetch);
    await expect(src.accessToken()).rejects.toBeInstanceOf(NeedsAuthError);
    await v.setGoogleTokens('gmail', { refreshToken: 'revoked', obtainedAt: 'x' });
    const fake = (async () =>
      Response.json(
        { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
        { status: 400 },
      )) as unknown as typeof fetch;
    await expect(new GoogleTokenSource(v, 'gmail', fake).accessToken()).rejects.toBeInstanceOf(
      NeedsAuthError,
    );
  });

  it('receives the redirect on a loopback listener and checks state', async () => {
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const pending = { redirectUri: `http://127.0.0.1:${port}/oauth/callback`, state: 'st-1' };
    const loop = waitForLoopbackCode(pending, 5_000);
    await new Promise((r) => setTimeout(r, 50));
    const get = (p: string) =>
      new Promise<number>((resolve, reject) => {
        request({ host: '127.0.0.1', port, path: p }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
          .on('error', reject)
          .end();
      });
    expect(await get('/other')).toBe(404);
    expect(await get('/oauth/callback?state=wrong&code=x')).toBe(400);
    expect(await get('/oauth/callback?state=st-1&code=4/good')).toBe(200);
    expect(await loop.code).toBe('4/good');
    expect(() => waitForLoopbackCode({ redirectUri: 'https://example.com/cb', state: 's' })).toThrow(
      /loopback/,
    );
  });
});

describe('Google integrations through the gateway', () => {
  it('sends the access token, refreshes once after a 401, and keeps tokens out of errors', async () => {
    const home = await tmp();
    const store = IntegrationStore.inHome(home);
    const vault = Vault.inHome(home, testProtector);
    await store.add({
      id: 'gmail',
      name: 'Gmail',
      transport: { type: 'http', url: 'https://gmail.example.test/mcp' },
      auth: { kind: 'google', scopes: GMAIL_SCOPES },
    });
    await vault.setGoogleClient(client);
    // A token the server no longer accepts, but not expired by the clock.
    await vault.setGoogleTokens('gmail', {
      refreshToken: '1//r',
      accessToken: 'stale-token',
      expiresAt: Date.now() + 3_600_000,
      obtainedAt: 'x',
    });
    const fx = httpFixture();
    fx.requiredToken = 'fresh-token';
    let refreshes = 0;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === GOOGLE_TOKEN_URL) {
        refreshes++;
        return Response.json({ access_token: 'fresh-token', expires_in: 3600 });
      }
      return fx.fetch(input, init);
    }) as typeof fetch;
    const gateway = new McpGateway({ store, vault, fetch: fetchFn });
    await gateway.reload();
    try {
      const status = await gateway.test('gmail');
      expect(status.state).toBe('ready');
      expect(refreshes).toBe(1);
      expect(fx.authHeaders).toContain('Bearer stale-token');
      expect(fx.authHeaders.at(-1)).toBe('Bearer fresh-token');
      expect((await gateway.list())[0]).toMatchObject({ auth: 'google', signedIn: true });

      // Signed out at Google: the integration says it needs sign-in, and no token leaks.
      fx.requiredToken = 'something-else';
      await vault.setGoogleTokens('gmail', {
        refreshToken: '1//r',
        accessToken: 'fresh-token',
        expiresAt: Date.now() + 3_600_000,
        obtainedAt: 'x',
      });
      const g2 = new McpGateway({
        store,
        vault,
        fetch: (async (input: string | URL | Request, init?: RequestInit) =>
          String(input) === GOOGLE_TOKEN_URL
            ? Response.json({ error: 'invalid_grant' }, { status: 400 })
            : fx.fetch(input, init)) as typeof fetch,
      });
      await g2.reload();
      const s2 = await g2.test('gmail');
      expect(s2.state).toBe('needs_auth');
      expect(JSON.stringify(s2)).not.toContain('fresh-token');
      const r = await g2.callTool('gmail', 'codex', 'search_threads', {});
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toMatch(/fresh-token|1\/\/r/);
      await g2.close();
    } finally {
      await gateway.close();
    }
  });
});
