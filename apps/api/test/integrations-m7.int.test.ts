import { randomUUID } from 'node:crypto';
import { createEvent, IntegrationsResponse, type IntegrationMirror } from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redisKey } from '../src/context.js';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  type TestApp,
} from './helpers.js';

/**
 * Milestone 7 on the server (docs/mcp-integrations-m7-multi-account-plan.md): several connections per provider.
 * The PC is faked; nothing here needs a 3.4.0 PC to exist.
 */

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
const PERSONAL = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a01';
const WORK = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a02';
const PENDING = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a03';
const EXPIRED = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a04';
const GITHUB = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a05';

const gmail = (over: Partial<IntegrationMirror>): IntegrationMirror => ({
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
  google: { signedIn: true, email: 'personal@example.com' },
  secrets: [],
  status: { state: 'ready', error: null, protocolVersion: '2026-07-28', checkedAt: null },
  tools: [],
  ...over,
});

const hour = 3600_000;
const mirrors = (): IntegrationMirror[] => [
  gmail({
    connectionId: PERSONAL,
    provider: 'gmail',
    label: 'Personal',
    identity: { display: 'personal@example.com', kind: 'email', verified: true },
    setup: { state: 'complete', expiresAt: null },
    connectionRevision: 4,
  }),
  gmail({
    id: 'gmail_7k2m9q4x',
    name: 'Gmail · Work',
    google: { signedIn: true, email: 'work@example.com' },
    connectionId: WORK,
    provider: 'gmail',
    label: 'Work',
    identity: { display: 'work@example.com', kind: 'email', verified: true },
    setup: { state: 'complete', expiresAt: null },
    connectionRevision: 2,
  }),
  gmail({
    id: 'gmail_q9w8e7r6',
    google: { signedIn: false, email: null },
    connectionId: PENDING,
    provider: 'gmail',
    label: null,
    setup: { state: 'pending', expiresAt: new Date(Date.now() + 5 * hour).toISOString() },
    connectionRevision: 0,
  }),
  gmail({
    id: 'gmail_z1x2c3v4',
    connectionId: EXPIRED,
    provider: 'gmail',
    label: null,
    setup: { state: 'pending', expiresAt: new Date(Date.now() - hour).toISOString() },
  }),
  gmail({
    id: 'github',
    name: 'GitHub',
    template: 'github',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: 'none',
    google: null,
    origin: 'cli',
    connectionId: GITHUB,
    provider: 'github',
    label: 'Mine',
    setup: { state: 'complete', expiresAt: null },
  }),
];

async function setup(agentVersion = '3.4.0') {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  await agent.send(
    createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'TEST-PC' }),
  );
  const features = (await agent
    .next((m) => m['eventType'] === 'server.features', 3000)
    .catch(() => null)) as { payload: { features: string[] } } | null;
  const snapshot = async (integrations: IntegrationMirror[], extra: Record<string, unknown> = {}) => {
    agent.sendRaw(
      createEvent('integrations.snapshot', {
        revision: 7,
        integrations,
        key: KEY,
        phoneChanges: true,
        ...extra,
      }),
    );
    // Stored once the next read sees it.
    for (let i = 0; i < 50; i++) {
      const dev = await t.ctx.prisma.device.findUnique({ where: { id: d.deviceId } });
      if (dev?.integrationsRevision === 7) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('snapshot not stored');
  };
  const view = async (query = '') =>
    IntegrationsResponse.parse(
      (
        await t.app.inject({
          method: 'GET',
          url: `/devices/${d.deviceId}/integrations${query}`,
          headers: browser(u.cookie),
        })
      ).json(),
    );
  /** Waits for the next request to the PC and answers it. */
  const answer = async (result: Record<string, unknown> = { ok: true }) => {
    const frame = await agent.next((m) => m['eventType'] === 'integration.request', 5000);
    const payload = frame['payload'] as {
      requestId: string;
      request: Record<string, unknown>;
      ifRevision?: number;
      ifConnectionRevision?: number;
    };
    agent.sendRaw(
      createEvent('integration.result', { requestId: payload.requestId, revision: 8, ...result }),
    );
    return payload;
  };
  return { ...u, ...d, agent, features: features?.payload.features ?? null, snapshot, view, answer };
}

const call = (method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: browser(cookie), ...(payload ? { payload } : {}) });

/** Runs a request the PC answers, returning the HTTP response and what the PC received. */
async function withPc(
  s: Awaited<ReturnType<typeof setup>>,
  send: () => ReturnType<typeof call>,
  result?: Record<string, unknown>,
) {
  const [res, pc] = await Promise.all([send(), s.answer(result)]);
  return { res, pc };
}

describe('version gate and feature flag', () => {
  it('3.4.0 PCs are told about v3; 3.3.1 PCs are not (no change for existing users)', async () => {
    expect((await setup('3.4.0')).features).toEqual([
      'integrations.v1',
      'integrations.v2',
      'integrations.v3',
      'chat-grants',
    ]);
    expect((await setup('3.3.1')).features).toEqual(['integrations.v1', 'integrations.v2']);
  });

  it('a 3.3.1 PC: multiAccount false, every M7 action not_supported before reaching the PC', async () => {
    const s = await setup('3.3.1');
    await s.snapshot([gmail({})]);
    expect((await s.view()).multiAccount).toBe(false);
    const base = `/devices/${s.deviceId}`;
    const refused = [
      await call('POST', `${base}/integrations`, s.cookie, {
        idempotencyKey: randomUUID(),
        template: 'gmail',
        connection: { label: 'Work' },
      }),
      await call('PATCH', `${base}/integrations/gmail`, s.cookie, {
        idempotencyKey: randomUUID(),
        label: 'Work',
      }),
      await call('POST', `${base}/integrations/gmail/complete`, s.cookie, {
        idempotencyKey: randomUUID(),
        label: 'Work',
      }),
      await call('POST', `${base}/integrations/gmail/copy-policies`, s.cookie, {
        idempotencyKey: randomUUID(),
        from: PERSONAL,
      }),
      await call('PUT', `${base}/integration-defaults/gmail`, s.cookie, {
        idempotencyKey: randomUUID(),
        connectionId: null,
        ifDefaultsRevision: 0,
      }),
    ];
    for (const r of refused) {
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('not_supported');
    }
  });

  it('a 3.3.1 PC never receives a connection id or a per-connection revision', async () => {
    const s = await setup('3.3.1');
    await s.snapshot([gmail({})]);
    const { res, pc } = await withPc(s, () =>
      call('POST', `/devices/${s.deviceId}/integrations/gmail/test`, s.cookie, {
        idempotencyKey: randomUUID(),
        ifConnectionRevision: 3,
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(pc.request).toEqual({ action: 'test', integrationId: 'gmail' });
    expect(pc).not.toHaveProperty('ifConnectionRevision');
    // A remove with only a connection revision can't be checked by this PC: refused before it is sent.
    const r = await call(
      'DELETE',
      `/devices/${s.deviceId}/integrations/gmail?idempotencyKey=${randomUUID()}&ifConnectionRevision=3`,
      s.cookie,
    );
    expect(r.statusCode).toBe(400);
  });
});

describe('the app view', () => {
  it('stores providers and defaults; hides pending connections from apps that do not ask for them', async () => {
    const s = await setup();
    await s.snapshot(mirrors(), {
      providers: { gmail: { defaultConnectionId: PERSONAL, writesAsk: true } },
      defaultsRevision: 3,
    });
    const plain = await s.view();
    expect(plain.multiAccount).toBe(true);
    expect(plain.providers?.gmail).toEqual({ defaultConnectionId: PERSONAL, writesAsk: true });
    expect(plain.defaultsRevision).toBe(3);
    expect(plain.integrations.map((i) => i.connectionId)).toEqual([PERSONAL, WORK, GITHUB]);
    const withPending = await s.view('?include=pending');
    expect(withPending.integrations.map((i) => i.connectionId)).toEqual([PERSONAL, WORK, PENDING, GITHUB]);
    expect(plain.catalog.find((c) => c.template === 'gmail')?.capabilities?.multiple).toBe(true);
    expect(plain.catalog.find((c) => c.template === 'filesystem')?.capabilities?.addFromPhone).toBe(false);
  });

  it('an expired setup is hidden and refused even while the PC has not removed it (PC offline)', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    s.agent.ws.close();
    expect((await s.view('?include=pending')).integrations.map((i) => i.connectionId)).not.toContain(EXPIRED);
    for (const ref of [EXPIRED, 'gmail_z1x2c3v4']) {
      const r = await call('POST', `/devices/${s.deviceId}/integrations/${ref}/test`, s.cookie, {
        idempotencyKey: randomUUID(),
      });
      expect(r.statusCode, ref).toBe(410);
      expect(r.json().error).toBe('setup_expired');
    }
  });
});

describe('routing by connection', () => {
  it('a connection id route reaches the PC with handle + connection id and the connection revision', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const { res, pc } = await withPc(s, () =>
      call(
        'DELETE',
        `/devices/${s.deviceId}/integrations/${WORK}?idempotencyKey=${randomUUID()}&ifConnectionRevision=2`,
        s.cookie,
      ),
    );
    expect(res.statusCode).toBe(200);
    expect(pc.request).toEqual({ action: 'remove', integrationId: 'gmail_7k2m9q4x', connectionId: WORK });
    expect(pc.ifConnectionRevision).toBe(2);
    expect(pc).not.toHaveProperty('ifRevision');
  });

  it('a handle route still works (older apps) and gains the connection id for a 3.4.0 PC', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const { pc } = await withPc(s, () =>
      call('POST', `/devices/${s.deviceId}/integrations/gmail/test`, s.cookie, {
        idempotencyKey: randomUUID(),
      }),
    );
    expect(pc.request).toEqual({ action: 'test', integrationId: 'gmail', connectionId: PERSONAL });
  });

  it('an unknown connection id is not_found without asking the PC', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const r = await call('POST', `/devices/${s.deviceId}/integrations/${randomUUID()}/test`, s.cookie, {
      idempotencyKey: randomUUID(),
    });
    expect(r.statusCode).toBe(404);
  });

  it("another user's connection id is not found", async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const other = await createUserWithSession(t.ctx);
    users.push(other.user.id);
    const r = await call('POST', `/devices/${s.deviceId}/integrations/${WORK}/test`, other.cookie, {
      idempotencyKey: randomUUID(),
    });
    expect(r.statusCode).toBe(404);
  });

  it('the PC answering stale for one connection maps to 409 stale', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const { res } = await withPc(
      s,
      () =>
        call('POST', `/devices/${s.deviceId}/integrations/${WORK}/oauth/signout`, s.cookie, {
          idempotencyKey: randomUUID(),
          ifConnectionRevision: 1,
        }),
      { ok: false, error: { code: 'stale', message: 'changed' } },
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('stale');
  });
});

describe('add another account, label, finish, copy once', () => {
  it('add with a connection is forwarded; duplicate account maps to 409', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const { res, pc } = await withPc(
      s,
      () =>
        call('POST', `/devices/${s.deviceId}/integrations`, s.cookie, {
          idempotencyKey: randomUUID(),
          template: 'gmail',
          connection: { label: 'College' },
        }),
      { ok: false, error: { code: 'duplicate_account', message: 'Already connected as Personal' } },
    );
    expect(pc.request).toEqual({ action: 'add', template: 'gmail', connection: { label: 'College' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('duplicate_account');
  });

  it('a label with an email is refused before the PC; a PC-added connection label is read-only (D7)', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const bad = await call('PATCH', `/devices/${s.deviceId}/integrations/${WORK}`, s.cookie, {
      idempotencyKey: randomUUID(),
      label: 'me@example.com',
    });
    expect(bad.statusCode).toBe(400);
    const cli = await call('PATCH', `/devices/${s.deviceId}/integrations/${GITHUB}`, s.cookie, {
      idempotencyKey: randomUUID(),
      label: 'Other',
    });
    expect(cli.statusCode).toBe(403);
    expect(cli.json().error).toBe('cli_only');
  });

  it('finish setup: taken labels refused (case-insensitive); else forwarded', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const taken = await call('POST', `/devices/${s.deviceId}/integrations/${PENDING}/complete`, s.cookie, {
      idempotencyKey: randomUUID(),
      label: 'work',
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe('label_taken');
    const { res, pc } = await withPc(s, () =>
      call('POST', `/devices/${s.deviceId}/integrations/${PENDING}/complete`, s.cookie, {
        idempotencyKey: randomUUID(),
        label: 'College',
        ifConnectionRevision: 0,
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(pc.request).toEqual({
      action: 'complete_setup',
      integrationId: 'gmail_q9w8e7r6',
      connectionId: PENDING,
      label: 'College',
    });
    expect(pc.ifConnectionRevision).toBe(0);
  });

  it('copy settings: only into a pending connection, from a finished one of the same provider', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const copy = (to: string, from: string) =>
      call('POST', `/devices/${s.deviceId}/integrations/${to}/copy-policies`, s.cookie, {
        idempotencyKey: randomUUID(),
        from,
      });
    expect((await copy(WORK, PERSONAL)).statusCode).toBe(400); // not pending
    expect((await copy(PENDING, GITHUB)).statusCode).toBe(400); // other provider
    expect((await copy(PENDING, PENDING)).statusCode).toBe(400); // itself
    expect((await copy(PENDING, EXPIRED)).statusCode).toBe(410);
    const { res, pc } = await withPc(s, () => copy(PENDING, WORK));
    expect(res.statusCode).toBe(200);
    expect(pc.request).toEqual({
      action: 'copy_policies',
      integrationId: 'gmail_q9w8e7r6',
      connectionId: PENDING,
      fromIntegrationId: 'gmail_7k2m9q4x',
      fromConnectionId: WORK,
    });
  });
});

describe('default account for reading (D10)', () => {
  it('only a finished connection of that provider; compare-and-set revision forwarded', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const put = (provider: string, connectionId: string | null) =>
      call('PUT', `/devices/${s.deviceId}/integration-defaults/${encodeURIComponent(provider)}`, s.cookie, {
        idempotencyKey: randomUUID(),
        connectionId,
        ifDefaultsRevision: 3,
      });
    expect((await put('gmail', GITHUB)).statusCode).toBe(404);
    expect((await put('gmail', PENDING)).json().error).toBe('setup_incomplete');
    expect((await put('filesystem', null)).json().error).toBe('not_supported');
    expect((await put('Not A Provider', null)).statusCode).toBe(404);
    const { res, pc } = await withPc(s, () => put('gmail', WORK));
    expect(res.statusCode).toBe(200);
    expect(pc.request).toEqual({
      action: 'set_default',
      provider: 'gmail',
      connectionId: WORK,
      ifDefaultsRevision: 3,
    });
    const cleared = await withPc(s, () => put('gmail', null));
    expect(cleared.pc.request).toMatchObject({ connectionId: null });
  });
});

describe('sign-in per connection', () => {
  it('sign-ins on two accounts at once both stay valid (state is per connection)', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    const start = (ref: string) =>
      withPc(
        s,
        () =>
          call('POST', `/devices/${s.deviceId}/integrations/${ref}/google/start`, s.cookie, {
            idempotencyKey: randomUUID(),
          }),
        { ok: true, authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' },
      );
    const a = await start(WORK);
    const b = await start(PENDING);
    expect(a.res.statusCode).toBe(200);
    expect(b.res.statusCode).toBe(200);
    expect(a.pc.request).toMatchObject({ action: 'google_start', connectionId: WORK });
    const states = [a.pc.request['state'], b.pc.request['state']] as string[];
    for (const state of states)
      expect(
        await t.ctx.redis.get(redisKey(t.ctx, 'oauth-state', state)),
        'both states still valid',
      ).toBeTruthy();
    // The callback relays the code to the right connection.
    const [cb, pc] = await Promise.all([
      t.app.inject({
        method: 'GET',
        url: `/integrations/google/callback?state=${states[1]}&code=abc&iss=${encodeURIComponent('https://accounts.google.com')}`,
      }),
      s.answer(),
    ]);
    expect(cb.statusCode).toBe(200);
    expect(pc.request).toMatchObject({
      action: 'google_code',
      integrationId: 'gmail_q9w8e7r6',
      connectionId: PENDING,
    });
  });
});

describe('audit privacy (plan §5.2)', () => {
  it('records connection ids and labels, never the account email', async () => {
    const s = await setup();
    await s.snapshot(mirrors());
    await withPc(s, () =>
      call('PATCH', `/devices/${s.deviceId}/integrations/${WORK}`, s.cookie, {
        idempotencyKey: randomUUID(),
        label: 'Office',
      }),
    );
    await withPc(s, () =>
      call('PUT', `/devices/${s.deviceId}/integration-defaults/gmail`, s.cookie, {
        idempotencyKey: randomUUID(),
        connectionId: WORK,
        ifDefaultsRevision: 0,
      }),
    );
    const audits = await t.ctx.prisma.auditLog.findMany({ where: { userId: s.user.id } });
    const changed = audits.find((a) => a.action === 'integration.changed');
    expect(changed?.metadata).toMatchObject({ connectionId: WORK, label: 'Office' });
    expect(audits.find((a) => a.action === 'integration.default_changed')?.metadata).toEqual({
      provider: 'gmail',
      connectionId: WORK,
    });
    const text = JSON.stringify(audits);
    for (const email of ['work@example.com', 'personal@example.com']) expect(text).not.toContain(email);
    const notices = JSON.stringify(
      await t.ctx.prisma.notification.findMany({ where: { userId: s.user.id } }),
    );
    for (const email of ['work@example.com', 'personal@example.com']) expect(notices).not.toContain(email);
  });
});
