import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IntegrationRequestPayload,
  managedGoogleSupported,
  type IntegrationAction,
  type ManagedGoogleResult,
} from '@pocket-agent/protocol';
import { createGoogleBroker, type GoogleBroker } from '../src/integrations/google-broker.js';
import { GoogleTokenSource, PhoneSignIns } from '../src/integrations/google-oauth.js';
import { openIntegrations } from '../src/integrations/open.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { IntegrationRemote } from '../src/integrations/remote.js';
import { testProtector } from './fixtures/test-protector.js';
import { httpFixture } from './fixtures/mcp-http-server.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const callback = 'https://api.example.com/integrations/google/callback';
const clientId = 'managed.apps.googleusercontent.com';
const result = (subject: string): ManagedGoogleResult => ({
  clientId,
  accessToken: `access-${subject}`,
  refreshToken: `refresh-${subject}`,
  expiresAt: Date.now() + 3600_000,
  scope: 'openid email profile https://www.googleapis.com/auth/gmail.modify',
  identity: { subject, email: `${subject}@example.com`, name: subject },
});

async function setup(opts: { managed?: boolean } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-managed-google-'));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const broker = vi.fn<GoogleBroker>(async () => result('one'));
  // A PC without OS-level secure storage has no broker (see managedGoogleSupported).
  const googleBroker = opts.managed === false ? undefined : broker;
  const opened = openIntegrations(home, {
    vaultProtector: testProtector,
    identityProtector: testProtector,
    ...(googleBroker ? { googleBroker } : {}),
  });
  const gateway = new McpGateway({
    ...opened,
    fetch: httpFixture().fetch,
    ...(googleBroker ? { googleBroker } : {}),
  });
  cleanup.push(() => gateway.close());
  await gateway.reload();
  const deviceId = randomUUID();
  const remote = new IntegrationRemote({
    ...opened,
    home,
    gateway,
    ...(googleBroker ? { googleBroker } : {}),
    deviceId,
    callbackUrl: callback,
    signIns: new PhoneSignIns(),
    onChanged: () => undefined,
  });
  const send = (request: IntegrationAction) =>
    remote.handle(
      IntegrationRequestPayload.parse({
        requestId: randomUUID(),
        deviceId,
        request,
      }),
    );
  return { ...opened, broker, send };
}

describe('managed Google on the PC', () => {
  it('offers managed sign-in only where refresh tokens get OS-level secure storage', () => {
    expect(managedGoogleSupported('windows')).toBe(true);
    expect(managedGoogleSupported('macos')).toBe(false);
    expect(managedGoogleSupported('linux')).toBe(false);
  });

  it('refuses managed sign-in without a broker but keeps the custom client working', async () => {
    const f = await setup({ managed: false });
    await f.vault.setGoogleClient({
      clientId: 'custom.apps.googleusercontent.com',
      clientSecret: 'custom-secret',
    });
    const added = await f.send({ action: 'add', template: 'gmail' });
    expect(added.ok, JSON.stringify(added.error)).toBe(true);
    const id = added.integration!.id;
    const start = (managed?: { clientId: string; nonce: string }) =>
      f.send({
        action: 'google_start',
        integrationId: id,
        state: randomBytes(32).toString('base64url'),
        pendingRequestId: randomUUID(),
        redirectUri: callback,
        ...(managed ? { managed } : {}),
      });
    const refused = await start({ clientId, nonce: 'n'.repeat(43) });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe('not_configured');
    expect(f.broker).not.toHaveBeenCalled();
    expect(await f.vault.getGoogleTokens(id)).toBeUndefined();
    const custom = await start();
    expect(custom.ok, JSON.stringify(custom.error)).toBe(true);
    expect(new URL(custom.authUrl!).searchParams.get('client_id')).toBe('custom.apps.googleusercontent.com');
  });

  it('connects two accounts without a custom client or required label and protects reconnect identity', async () => {
    const f = await setup();
    const connect = async (subject: string, existing?: string, label?: string) => {
      const added = existing
        ? null
        : await f.send({ action: 'add', template: 'gmail', connection: { ...(label ? { label } : {}) } });
      if (added) expect(added.ok, JSON.stringify(added.error)).toBe(true);
      const id = existing ?? added!.integration!.id;
      const state = randomBytes(32).toString('base64url');
      const pendingRequestId = randomUUID();
      const start = await f.send({
        action: 'google_start',
        integrationId: id,
        state,
        pendingRequestId,
        redirectUri: callback,
        managed: { clientId, nonce: 'n'.repeat(43) },
      });
      expect(start.ok).toBe(true);
      const url = new URL(start.authUrl!);
      expect(url.searchParams.get('client_id')).toBe(clientId);
      expect(url.searchParams.get('nonce')).toBe('n'.repeat(43));
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      f.broker.mockResolvedValueOnce(result(subject));
      const done = await f.send({
        action: 'google_code',
        integrationId: id,
        state,
        pendingRequestId,
        code: 'code',
      });
      return { id, done };
    };
    const a = await connect('one');
    expect(a.done.ok).toBe(true);
    expect((await f.store.require(a.id)).setup?.state).toBe('complete');
    expect((await f.store.require(a.id)).label).toBeNull();
    expect((await f.store.require(a.id)).enabled).toBe(true);
    const b = await connect('two', undefined, 'Work');
    expect(b.done.ok).toBe(true);
    expect((await f.store.require(b.id)).label).toBe('Work');
    expect(await f.vault.getGoogleClient()).toBeUndefined();
    expect((await f.vault.getGoogleTokens(a.id))?.refreshToken).toBe('refresh-one');
    expect((await f.vault.getGoogleTokens(b.id))?.refreshToken).toBe('refresh-two');
    expect(await readFile(f.vault.file, 'utf8')).not.toContain('refresh-one');
    const wrong = await connect('three', a.id);
    expect(wrong.done.ok).toBe(false);
    expect((await f.vault.getGoogleTokens(a.id))?.refreshToken).toBe('refresh-one');
    const duplicate = await connect('one');
    expect(duplicate.done.ok).toBe(false);
  });

  it('refreshes once for concurrent calls, persists rotation, and never touches another account', async () => {
    const f = await setup();
    const tokens = {
      refreshToken: 'old',
      expiresAt: 0,
      obtainedAt: new Date().toISOString(),
      managed: { clientId, subject: 'one' },
    };
    await f.vault.setGoogleTokens('gmail_one', tokens);
    await f.vault.setGoogleTokens('gmail_two', {
      ...tokens,
      refreshToken: 'other',
      managed: { clientId, subject: 'two' },
    });
    const source = new GoogleTokenSource(f.vault, 'gmail_one', fetch, Date.now, f.broker);
    expect(await Promise.all([source.accessToken(), source.accessToken()])).toEqual([
      'access-one',
      'access-one',
    ]);
    expect(f.broker).toHaveBeenCalledTimes(1);
    expect((await f.vault.getGoogleTokens('gmail_one'))?.refreshToken).toBe('refresh-one');
    expect((await f.vault.getGoogleTokens('gmail_two'))?.refreshToken).toBe('other');
    await source.invalidate();
    f.broker.mockResolvedValueOnce(result('wrong'));
    await expect(source.accessToken()).rejects.toThrow('original account');
    expect((await f.vault.getGoogleTokens('gmail_one'))?.refreshToken).toBe('refresh-one');
  });

  it('never exchanges an expired, replayed or mismatched sign-in', () => {
    let now = 0;
    const signs = new PhoneSignIns(() => now);
    const state = randomBytes(32).toString('base64url');
    const opts = {
      state,
      pendingRequestId: randomUUID(),
      redirectUri: callback,
      managed: { clientId, nonce: 'n'.repeat(43) },
    };
    signs.start('gmail', { clientId }, [], opts);
    expect(signs.take('other', state, opts.pendingRequestId)).toBeNull();
    expect(signs.take('gmail', 'wrong', opts.pendingRequestId)).toBeNull();
    expect(signs.take('gmail', state, opts.pendingRequestId)?.managed?.clientId).toBe(clientId);
    expect(signs.take('gmail', state, opts.pendingRequestId)).toBeNull();
    signs.start('gmail', { clientId }, [], opts);
    now = 600_001;
    expect(signs.take('gmail', state, opts.pendingRequestId)).toBeNull();
  });

  it('uses authenticated HTTPS and sanitizes errors from the broker', async () => {
    const net = vi.fn<typeof fetch>(async () =>
      Response.json({ error: 'upstream', message: 'secret-leak' }, { status: 502 }),
    );
    const broker = createGoogleBroker('https://api.example.com', 'pc', 'device-secret', net);
    const request = {
      grant: 'refresh' as const,
      integrationId: 'gmail',
      clientId,
      subject: 'one',
      refreshToken: 'token',
    };
    await expect(broker(request)).rejects.toThrow('Google connection could not be completed');
    expect(net.mock.calls[0]![1]!.redirect).toBe('error');
    expect(net.mock.calls[0]![1]!.headers).toMatchObject({
      authorization: 'PocketAgent-Device pc:device-secret',
    });
    await expect(createGoogleBroker('http://api.example.com', 'pc', 'secret', net)(request)).rejects.toThrow(
      'HTTPS',
    );
    expect(net).toHaveBeenCalledTimes(1);
  });
});
