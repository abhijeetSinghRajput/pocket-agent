import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  IntegrationRequestPayload,
  MANAGED_GOOGLE_SCOPES,
  type IntegrationAction,
  type IntegrationResultPayload,
} from '@pocket-agent/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationConfig, IntegrationsFile } from '../src/integrations/config.js';
import { checkConversion, CONVERSION_CHANGES, ConvertRefusal } from '../src/integrations/convert.js';
import { McpGateway } from '../src/integrations/gateway.js';
import type { GoogleBroker } from '../src/integrations/google-broker.js';
import { PhoneSignIns } from '../src/integrations/google-oauth.js';
import type { Resolver } from '../src/integrations/net-guard.js';
import { openIntegrations } from '../src/integrations/open.js';
import { IntegrationRemote } from '../src/integrations/remote.js';
import { mirrorOf, suggestedConnectorOf } from '../src/integrations/snapshot.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Milestone 8.2: registry connectors on the PC, and converting a custom remote server into one. Above all: the
 * owner's existing "google_calendar" connection is never migrated, recreated or duplicated automatically, and an
 * explicit conversion keeps its identity and settings.
 */

const DEVICE = '0192f7a0-0000-7000-8000-0000000000d1';
const CALLBACK = 'https://api.test/integrations/google/callback';
const CAL = 'google_calendar';
const CAL_ID = '01a25df5-2438-72ac-99fa-77bc00a791d5';
const CAL_URL = 'https://calendarmcp.googleapis.com/mcp/v1';
const fixtureText = () => readFile(new URL('./fixtures/m82-pc-integrations.json', import.meta.url), 'utf8');

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const resolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];

/** A PC whose integrations.json is the fixture, written exactly as the store writes it. */
async function pc(
  opts: {
    edit?: (f: IntegrationsFile) => void;
    googleBroker?: GoogleBroker;
  } = {},
) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-m82-'));
  const file = IntegrationsFile.parse(JSON.parse(await fixtureText()));
  opts.edit?.(file);
  await writeFile(
    path.join(home, 'integrations.json'),
    `${JSON.stringify(IntegrationsFile.parse(file), null, 2)}\n`,
  );
  const logs: string[] = [];
  const log = (_l: string, m: string) => logs.push(m);
  const opened = openIntegrations(home, {
    vaultProtector: testProtector,
    identityProtector: testProtector,
    log,
    ...(opts.googleBroker ? { googleBroker: opts.googleBroker } : {}),
  });
  const fx = httpFixture();
  const gateway = new McpGateway({
    ...opened,
    fetch: fx.fetch,
    log,
    ...(opts.googleBroker ? { googleBroker: opts.googleBroker } : {}),
  });
  const remote = new IntegrationRemote({
    ...opened,
    home,
    gateway,
    signIns: new PhoneSignIns(),
    deviceId: DEVICE,
    callbackUrl: CALLBACK,
    onChanged: () => undefined,
    log,
    fetch: fx.fetch,
    resolver,
    ...(opts.googleBroker ? { googleBroker: opts.googleBroker } : {}),
  });
  await gateway.reload();
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const ask = (
    request: IntegrationAction,
    extra: { requestId?: string; ifConnectionRevision?: number } = {},
  ): Promise<IntegrationResultPayload> =>
    remote.handle(
      IntegrationRequestPayload.parse({
        requestId: extra.requestId ?? randomUUID(),
        deviceId: DEVICE,
        ...(extra.ifConnectionRevision !== undefined
          ? { ifConnectionRevision: extra.ifConnectionRevision }
          : {}),
        request,
      }),
    );
  const fileText = () => readFile(path.join(home, 'integrations.json'), 'utf8');
  const record = async (id: string) =>
    (JSON.parse(await fileText()) as IntegrationsFile).integrations.find((i) => i.id === id);
  const vaultText = () => readFile(opened.vault.file, 'utf8').catch(() => '');
  return { home, ...opened, gateway, remote, ask, fileText, record, vaultText, logs };
}

const convert = (over: Partial<Extract<IntegrationAction, { action: 'convert_to_connector' }>> = {}) =>
  ({
    action: 'convert_to_connector',
    integrationId: CAL,
    connector: 'google-calendar',
    ...over,
  }) as IntegrationAction;

describe('the existing Google Calendar connection is untouched before conversion', () => {
  it('stays byte-identical through start, reconciliation, reload, reconnect and unrelated changes', async () => {
    const p = await pc();
    const before = await p.fileText();
    const calBefore = JSON.stringify(await p.record(CAL));
    await p.accounts.prepare();
    await p.gateway.reload();
    await p.gateway.reconnect(CAL).catch(() => undefined);
    await p.accounts.prepare(); // a second start
    expect(await p.fileText()).toBe(before);
    // An unrelated change elsewhere rewrites the file, but this record stays exactly the same.
    expect((await p.ask({ action: 'update', integrationId: 'linear_work', enabled: false })).ok).toBe(true);
    expect(JSON.stringify(await p.record(CAL))).toBe(calBefore);
    const cal = (await p.record(CAL))!;
    expect(cal.provider).toBe('remote:calendarmcp.googleapis.com');
    expect(cal.template).toBe('remote');
    expect(cal.connectionId).toBe(CAL_ID);
  });

  it('only reports a suggested connector (the app may offer to switch); the record does not change', async () => {
    const p = await pc();
    const before = await p.fileText();
    const part = p.gateway.parts().find((x) => x.config.id === CAL)!;
    expect(suggestedConnectorOf(part.config)).toBe('google-calendar');
    expect(mirrorOf(part.config, part.status, null).connection?.suggestedConnector).toBe('google-calendar');
    expect(p.gateway.parts().find((x) => x.config.id === 'linear_work')!.config).toBeDefined();
    expect(
      suggestedConnectorOf(p.gateway.parts().find((x) => x.config.id === 'linear_work')!.config),
    ).toBeNull();
    expect(await p.fileText()).toBe(before);
  });

  it('is never recreated or duplicated by adding Google Calendar from the catalog', async () => {
    const p = await pc();
    await p.vault.setGoogleClient({ clientId: 'c.apps.googleusercontent.com', clientSecret: 's' });
    const before = await p.fileText();
    const r = await p.ask({ action: 'add', template: 'google_calendar' });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('exists');
    expect(await p.fileText()).toBe(before);
  });
});

describe('converting it, explicitly', () => {
  it('changes exactly the conversion fields and keeps everything else', async () => {
    const p = await pc();
    const before = (await p.record(CAL))!;
    const r = await p.ask(convert(), { ifConnectionRevision: 3 });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const after = (await p.record(CAL))!;
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    const changed = keys
      .filter(
        (k) =>
          JSON.stringify(before[k as keyof typeof before]) !== JSON.stringify(after[k as keyof typeof after]),
      )
      .sort();
    expect(changed).toEqual([
      'accountError',
      'auth',
      'connectionRevision',
      'probe',
      'provider',
      'sensitive',
      'template',
      'trust',
    ]);
    for (const k of changed) expect(CONVERSION_CHANGES as readonly string[]).toContain(k);
    expect(after).toMatchObject({
      template: 'google_calendar',
      provider: 'google-calendar',
      trust: 'trusted',
      auth: {
        kind: 'google',
        scopes: [
          'https://www.googleapis.com/auth/calendar.events',
          'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        ],
      },
      sensitive: ['create_event', 'update_event', 'delete_event', 'respond_to_event'],
      secrets: [],
      accountError: null,
      connectionRevision: 4,
    });
    expect(after.probe).toBeUndefined();
    expect(after.oauth).toBeUndefined();
    // Identity and settings kept.
    for (const k of [
      'id',
      'connectionId',
      'name',
      'enabled',
      'agents',
      'origin',
      'createdAt',
      'tools',
      'fingerprints',
      'changedTools',
      'lastOkAt',
      'transport',
      'allowPrivateNetwork',
    ] as const) {
      expect(after[k], k).toEqual(before[k]);
    }
    expect(Object.keys(after.fingerprints)).toHaveLength(9);
    // Never a second connection.
    const all = JSON.parse(await p.fileText()) as IntegrationsFile;
    expect(all.integrations.map((i) => i.id)).toEqual([CAL, 'gmail_hm5888xb', 'linear_work']);
    expect(all.integrations.filter((i) => i.connectionId === CAL_ID)).toHaveLength(1);
    // Agents see the same server (pa_<id>) after the reconnect.
    expect(p.gateway.parts().filter((x) => x.config.id === CAL)).toHaveLength(1);
    expect(p.gateway.parts().find((x) => x.config.id === CAL)!.config.provider).toBe('google-calendar');
  });

  it('is idempotent: converting again changes nothing', async () => {
    const p = await pc();
    expect((await p.ask(convert())).ok).toBe(true);
    const once = await p.fileText();
    const again = await p.ask(convert());
    expect(again.ok).toBe(true);
    expect(await p.fileText()).toBe(once);
  });

  it('answers a replayed request with the recorded answer and does nothing again', async () => {
    const p = await pc();
    const requestId = randomUUID();
    const first = await p.ask(convert(), { requestId });
    const after = await p.fileText();
    const transact = vi.spyOn(p.store, 'transact');
    const replay = await p.ask(convert(), { requestId });
    expect(replay).toEqual(first);
    expect(transact).not.toHaveBeenCalled();
    expect(await p.fileText()).toBe(after);
  });

  it('refuses a stale revision and changes nothing', async () => {
    const p = await pc();
    const before = await p.fileText();
    const r = await p.ask(convert(), { ifConnectionRevision: 2 });
    expect(r.error?.code).toBe('stale');
    expect(await p.fileText()).toBe(before);
  });

  describe('all or nothing: any failing step leaves everything exactly as before', () => {
    /** A Calendar connection with a pasted token, OAuth tokens and a verified identity, among others. */
    async function seeded() {
      const p = await pc({
        edit: (f) => {
          f.integrations[0]!.secrets = [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }];
        },
      });
      await p.vault.setGoogleTokens('gmail_hm5888xb', { refreshToken: 'gmail-refresh', obtainedAt: 'x' });
      await p.vault.setSecret(CAL, 'Authorization', 'old-pasted-token');
      await p.vault.setOAuthTokens(CAL, { accessToken: 'a', clientId: 'c', obtainedAt: 'x' });
      await p.vault.setSecret('linear_work', 'Authorization', 'linear-token');
      const entry = (connectionId: string, provider: string) =>
        ({
          connectionId,
          provider,
          scheme: 'credential',
          subjectKey: null,
          display: null,
          kind: 'server',
          createdAt: '2026-12-10T03:17:56.408Z',
          verifiedAt: '2026-12-10T03:20:00.000Z',
        }) as never;
      await p.identities.setEntry('linear_work', entry('x', 'linear'));
      await p.identities.setEntry(CAL, entry(CAL_ID, 'remote:calendarmcp.googleapis.com'));
      await p.identities.setEntry('other', entry('y', 'linear'));
      await p.accounts.writeBackup(await p.store.read());
      return p;
    }
    /** Everything conversion may touch: file bytes, decrypted vault and identities (with their order), backup. */
    const state = async (p: Awaited<ReturnType<typeof seeded>>) => ({
      file: await p.fileText(),
      vault: JSON.stringify((await p.vault.read()).integrations),
      identities: JSON.stringify(await p.identities.entries()),
      backup: JSON.stringify((await p.backup.newest())?.entries.find((e) => e.handle === CAL)),
    });

    it('when removing the old credentials fails', async () => {
      const p = await seeded();
      const before = await state(p);
      p.vault.removeIntegration = async () => {
        throw new Error('vault locked');
      };
      const r = await p.ask(convert());
      expect(r.error?.code).toBe('failed');
      expect(await state(p)).toEqual(before);
    });

    it('when removing the old identity fails (the credentials are put back in place)', async () => {
      const p = await seeded();
      const before = await state(p);
      p.identities.removeEntry = async () => {
        throw new Error('identity store locked');
      };
      const r = await p.ask(convert());
      expect(r.error?.code).toBe('failed');
      expect(await state(p)).toEqual(before);
    });

    it('when writing the record fails', async () => {
      const p = await seeded();
      const before = await state(p);
      (p.store as unknown as { write: () => Promise<void> }).write = async () => {
        throw new Error('disk full');
      };
      const r = await p.ask(convert());
      expect(r.error?.code).toBe('failed');
      expect(await state(p)).toEqual(before);
      expect((await p.vault.read()).integrations[CAL]?.secrets?.['Authorization']).toBe('old-pasted-token');
    });

    it('when writing the metadata backup fails (the record is put back byte for byte)', async () => {
      const p = await seeded();
      const before = await state(p);
      expect(JSON.parse(before.backup)).toMatchObject({ provider: 'remote:calendarmcp.googleapis.com' });
      const real = p.store.afterWrite!;
      let calls = 0;
      p.store.afterWrite = async (f) => {
        calls++;
        if (calls === 1) throw new Error('backup disk full');
        return real(f);
      };
      const r = await p.ask(convert());
      expect(r.error?.code).toBe('failed');
      expect(await state(p)).toEqual(before);
    });

    it('a stale request touches nothing at all (refused before any removal)', async () => {
      const p = await seeded();
      const before = await state(p);
      const remove = vi.spyOn(p.vault, 'removeIntegration');
      const r = await p.ask(convert(), { ifConnectionRevision: 2 });
      expect(r.error?.code).toBe('stale');
      expect(remove).not.toHaveBeenCalled();
      expect(await state(p)).toEqual(before);
    });

    it('and when it succeeds, the old credentials and identity are gone and the backup is the new record', async () => {
      const p = await seeded();
      expect((await p.ask(convert())).ok).toBe(true);
      expect((await p.vault.read()).integrations[CAL]).toBeUndefined();
      expect(await p.identities.entry(CAL)).toBeUndefined();
      expect((await p.backup.newest())?.entries.find((e) => e.handle === CAL)).toMatchObject({
        provider: 'google-calendar',
        credentialFingerprint: null,
        subjectKey: null,
      });
    });
  });

  it('removes only this connection’s own credentials and identity (vault isolation)', async () => {
    const p = await pc({
      edit: (f) => {
        f.integrations[0]!.secrets = [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }];
      },
    });
    await p.vault.setSecret(CAL, 'Authorization', 'old-pasted-token');
    await p.vault.setOAuthTokens(CAL, { accessToken: 'a', clientId: 'c', obtainedAt: 'x' });
    await p.vault.setGoogleTokens('gmail_hm5888xb', { refreshToken: 'gmail-refresh', obtainedAt: 'x' });
    await p.vault.setSecret('linear_work', 'Authorization', 'linear-token');
    const entry = (handle: string, connectionId: string, provider: string) => ({
      connectionId,
      provider,
      scheme: 'credential' as const,
      subjectKey: null,
      display: null,
      kind: 'server' as const,
      createdAt: '2026-12-10T03:17:56.408Z',
      verifiedAt: '2026-12-10T03:20:00.000Z',
    });
    await p.identities.setEntry(CAL, entry(CAL, CAL_ID, 'remote:calendarmcp.googleapis.com') as never);
    await p.identities.setEntry('linear_work', entry('linear_work', 'x', 'linear') as never);
    const othersBefore = JSON.stringify({
      gmail: (await p.vault.read()).integrations['gmail_hm5888xb'],
      linear: (await p.vault.read()).integrations['linear_work'],
      linearId: await p.identities.entry('linear_work'),
    });
    expect((await p.ask(convert())).ok).toBe(true);
    const v = await p.vault.read();
    expect(v.integrations[CAL]).toBeUndefined();
    expect(await p.identities.entry(CAL)).toBeUndefined();
    expect(
      JSON.stringify({
        gmail: v.integrations['gmail_hm5888xb'],
        linear: v.integrations['linear_work'],
        linearId: await p.identities.entry('linear_work'),
      }),
    ).toBe(othersBefore);
  });

  it('clears the old provider’s default when it pointed to this connection', async () => {
    const p = await pc({
      edit: (f) => {
        f.providers['remote:calendarmcp.googleapis.com'] = { defaultConnectionId: CAL_ID, writesAsk: true };
      },
    });
    expect((await p.ask(convert())).ok).toBe(true);
    const f = JSON.parse(await p.fileText()) as IntegrationsFile;
    expect(f.providers['remote:calendarmcp.googleapis.com']?.defaultConnectionId).toBeNull();
    expect(f.defaultsRevision).toBe(1);
  });

  it('writes the converted record to the Milestone 7 metadata backup', async () => {
    const p = await pc();
    expect((await p.ask(convert())).ok).toBe(true);
    const slot = await p.backup.newest();
    const e = slot?.entries.find((x) => x.handle === CAL);
    expect(e).toMatchObject({ connectionId: CAL_ID, provider: 'google-calendar' });
  });

  it('stays readable by a PC rolled back to 3.5.7 (same config schema; Google sign-in keyed on auth.kind)', async () => {
    const p = await pc();
    expect((await p.ask(convert())).ok).toBe(true);
    const after = (await p.record(CAL))!;
    // config.ts is unchanged since 3.5.7 (519a432): its schema accepts the record without dropping a field.
    expect(IntegrationConfig.parse(after)).toEqual(after);
    for (const k of Object.keys(after)) expect(Object.keys(IntegrationConfig.shape), k).toContain(k);
    expect(after.auth.kind).toBe('google');
    expect(after.transport.type).toBe('http');
  });
});

describe('conversion refusals (nothing changes)', () => {
  const cases: Array<[string, Parameters<typeof pc>[0], IntegrationAction, string]> = [
    ['an unknown connector', {}, convert({ connector: 'nope' }), 'invalid'],
    [
      'a connector without Pocket Agent sign-in (Notion)',
      {},
      convert({ connector: 'notion' }),
      'not_supported',
    ],
    [
      'a lookalike host',
      {
        edit: (f) =>
          void ((f.integrations[0]!.transport as { url: string }).url =
            'https://calendarmcp.googleapis.com.evil.com/mcp/v1'),
      },
      convert(),
      'invalid',
    ],
    [
      'another path on the right host',
      {
        edit: (f) =>
          void ((f.integrations[0]!.transport as { url: string }).url =
            'https://calendarmcp.googleapis.com/mcp/v2'),
      },
      convert(),
      'invalid',
    ],
    ['a non-remote connection', {}, convert({ integrationId: 'gmail_hm5888xb' }), 'invalid'],
    [
      'a connection added on the PC',
      { edit: (f) => void (f.integrations[0]!.origin = 'cli') },
      convert(),
      'cli_only',
    ],
    [
      'an unfinished setup',
      {
        edit: (f) => {
          f.integrations[0]!.setup = {
            state: 'pending',
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          };
          f.integrations[0]!.enabled = false;
        },
      },
      convert(),
      'invalid',
    ],
    ['an unknown integration', {}, convert({ integrationId: 'nope_x' }), 'not_found'],
  ];
  it.each(cases)('refuses %s', async (_n, opts, request, code) => {
    const p = await pc(opts);
    const before = await p.fileText();
    const r = await p.ask(request);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe(code);
    expect(await p.fileText()).toBe(before);
  });

  it('lets the owner convert a connection added on the PC with the CLI', () => {
    const c = IntegrationConfig.parse({
      ...JSON.parse('{}'),
      id: CAL,
      name: 'Google Calendar',
      template: 'remote',
      transport: { type: 'http', url: CAL_URL },
      origin: 'cli',
    });
    expect(checkConversion(c, 'google-calendar', 'cli')?.id).toBe('google-calendar');
    expect(() => checkConversion(c, 'google-calendar', 'phone')).toThrow(ConvertRefusal);
  });
});

describe('registry connectors on the PC', () => {
  it('adds Google Calendar from the registry template with its own provider', async () => {
    const p = await pc({ edit: (f) => void (f.integrations = f.integrations.filter((i) => i.id !== CAL)) });
    await p.vault.setGoogleClient({ clientId: 'c.apps.googleusercontent.com', clientSecret: 's' });
    const r = await p.ask({ action: 'add', template: 'google_calendar' });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(await p.record(CAL)).toMatchObject({
      template: 'google_calendar',
      provider: 'google-calendar',
      trust: 'trusted',
      auth: { kind: 'google' },
    });
  });

  it('refuses Google Calendar and Gmail as custom servers, and still adds other servers', async () => {
    const p = await pc();
    for (const url of [CAL_URL, 'https://gmailmcp.googleapis.com/mcp/v1']) {
      const r = await p.ask({ action: 'add_remote', name: 'X', url });
      expect(r.error?.code, url).toBe('use_connector');
    }
    for (const url of ['https://mcp.notion.com/mcp', 'https://drivemcp.googleapis.com/mcp/v1']) {
      const r = await p.ask({ action: 'add_remote', name: 'Y', url });
      expect(r.ok, `${url} ${JSON.stringify(r.error)}`).toBe(true);
    }
  });

  it('asks each connector’s own managed scopes (Gmail’s unchanged)', async () => {
    const broker = vi.fn<GoogleBroker>();
    const p = await pc({ googleBroker: broker });
    expect((await p.ask(convert())).ok).toBe(true);
    const start = async (integrationId: string) => {
      const r = await p.ask({
        action: 'google_start',
        integrationId,
        state: 'S'.repeat(43),
        pendingRequestId: randomUUID(),
        redirectUri: CALLBACK,
        managed: { clientId: 'managed.apps.googleusercontent.com', nonce: 'n'.repeat(43) },
      });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      return new URL(r.authUrl!).searchParams.get('scope')!.split(' ');
    };
    expect(await start('gmail_hm5888xb')).toEqual(MANAGED_GOOGLE_SCOPES);
    expect(await start(CAL)).toEqual([
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    ]);
  });
});
