import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import {
  IntegrationRequestPayload,
  type IntegrationAction,
  type IntegrationResultPayload,
} from '@pocket-agent/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubAccount } from '../src/integrations/account-verify.js';
import { freshIds, newHandle, uuidv7, type VerifiedAccount } from '../src/integrations/accounts.js';
import { GMAIL_SENSITIVE } from '../src/integrations/catalog.js';
import type { IntegrationInput } from '../src/integrations/config.js';
import { ALLOW_ONCE, McpGateway, type ApprovalRequest } from '../src/integrations/gateway.js';
import { PhoneSignIns } from '../src/integrations/google-oauth.js';
import { MetaBackup } from '../src/integrations/meta-backup.js';
import { openIntegrations, type OpenedIntegrations } from '../src/integrations/open.js';
import { NEW_TOOLS_ASK, onceChoice } from '../src/integrations/policy.js';
import { IntegrationRemote } from '../src/integrations/remote.js';
import { buildSnapshot, validMirrors } from '../src/integrations/snapshot.js';
import * as Released from './fixtures/released-3.3.1/config.js';
import { httpFixture, type HttpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Milestone 7 on the PC (docs/mcp-integrations-m7-multi-account-plan.md): several accounts per provider.
 * Ids, migration, the 24-hour setup rule, verified-identity duplicates, the multi-account write gate, the
 * default account for reading, credential isolation, the two-slot rollback backup and 3.4.0 → 3.3.1 → 3.4.0.
 */

// Many tests here write several files per step (store, vault, identities, two backup slots): room for a busy PC.
vi.setConfig({ testTimeout: 20_000 });

const DEVICE = '0192f7a0-0000-7000-8000-0000000000d1';
const CALLBACK = 'https://api.test/integrations/google/callback';
const CLIENT = { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' };
const HOUR = 3600_000;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function newHome(): Promise<string> {
  const h = await mkdtemp(path.join(os.tmpdir(), 'pa-accounts-'));
  cleanups.push(() => rm(h, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return h;
}

function open(home: string, extra: Parameters<typeof openIntegrations>[1] = {}): OpenedIntegrations {
  return openIntegrations(home, {
    vaultProtector: testProtector,
    identityProtector: testProtector,
    ...extra,
  });
}

/** A Gmail-like connection served by the fixture (token in a header, so no Google sign-in is needed). */
const mail = (id: string, host: string, extra: Partial<IntegrationInput> = {}): IntegrationInput => ({
  id,
  name: 'Gmail',
  template: 'gmail',
  provider: 'gmail',
  transport: { type: 'http', url: `https://${host}/mcp`, headers: {} },
  secrets: [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }],
  sensitive: GMAIL_SENSITIVE,
  ...extra,
});

const oidc = (subject: string, display: string | null = null): VerifiedAccount => ({
  scheme: 'oidc',
  issuer: 'https://accounts.google.com',
  subject,
  display,
  kind: 'email',
});

/** One fixture server behind several hosts; every request records host + Authorization. */
function servers(): {
  fx: HttpFixture;
  seen: Array<{ host: string; auth: string | null }>;
  fetch: typeof fetch;
} {
  const fx = httpFixture();
  const seen: Array<{ host: string; auth: string | null }> = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ host: new URL(req.url).host, auth: req.headers.get('authorization') });
    return fx.fetch(req);
  }) as typeof fetch;
  return { fx, seen, fetch: f };
}

interface Asked {
  req: ApprovalRequest;
}

function approver(asked: Asked[], answer: 'allow' | 'deny' = 'allow') {
  return {
    decide: async (req: ApprovalRequest) => {
      asked.push({ req });
      if (answer === 'deny') return null;
      return req.kind === 'tool' ? ALLOW_ONCE : (onceChoice(req.choices)?.value ?? null);
    },
  };
}

/** Two finished Gmail accounts (Personal default, Work) with their own tokens. */
async function twoAccounts(home: string, f: typeof fetch, asked: Asked[] = []) {
  const o = open(home);
  await o.store.add(mail('gmail', 'a.example', { label: 'Personal', tools: { create_draft: 'allow' } }));
  await o.store.add(mail('gmail_k3m9q2xw', 'b.example', { label: 'Work', tools: { create_draft: 'allow' } }));
  await o.vault.setSecret('gmail', 'Authorization', 'tok-personal');
  await o.vault.setSecret('gmail_k3m9q2xw', 'Authorization', 'tok-work');
  const personal = await o.store.require('gmail');
  const work = await o.store.require('gmail_k3m9q2xw');
  await o.accounts.accept(personal, oidc('sub-personal', 'me@example.com'));
  await o.accounts.accept(work, oidc('sub-work', 'me.work@example.com'));
  await o.store.transact((file) => {
    file.providers['gmail'] = { defaultConnectionId: personal.connectionId!, writesAsk: true };
    file.defaultsRevision += 1;
  });
  const gateway = new McpGateway({
    store: o.store,
    vault: o.vault,
    accounts: o.accounts,
    fetch: f,
    approver: approver(asked),
  });
  cleanups.push(() => gateway.close());
  await gateway.reload();
  return { o, gateway, personal, work };
}

const toolAsks = (asked: Asked[]) => asked.filter((a) => a.req.kind === 'tool');

// ---------------------------------------------------------------- ids

describe('ids (§3.1)', () => {
  it('connection ids are UUIDv7, handles short and random, both never handed out twice', () => {
    const id = uuidv7();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const h = newHandle('gmail');
    expect(h).toMatch(/^gmail_[0-9a-hjkmnp-tv-z]{8}$/);
    expect(newHandle('remote:mcp.example.com')).toMatch(/^remote_/);
    // Claude's 64-character tool names: mcp__pa_ + handle + __ + Gmail's longest tool (29).
    expect(`mcp__pa_${newHandle('google-drive')}__apply_sensitive_message_label`.length).toBeLessThanOrEqual(
      64,
    );
  });

  it('10,000 fresh ids never repeat; ids and handles stay unique across 200 stored add/remove cycles', async () => {
    const live = { integrations: [], retired: { connectionIds: [] as string[], handles: [] as string[] } };
    const ids = new Set<string>();
    const handles = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const n = freshIds('gmail', live);
      ids.add(n.connectionId);
      handles.add(n.handle);
    }
    expect(ids.size).toBe(10_000);
    expect(handles.size).toBe(10_000);
    ids.clear();
    handles.clear();
    const o = open(await newHome());
    for (let i = 0; i < 200; i++) {
      const file = await o.store.read();
      const next = freshIds('gmail', file);
      expect(ids.has(next.connectionId)).toBe(false);
      expect(handles.has(next.handle)).toBe(false);
      ids.add(next.connectionId);
      handles.add(next.handle);
      // Record as used and retired, as a remove would.
      await o.store.transact((f) => {
        f.retired.connectionIds.push(next.connectionId);
        f.retired.handles.push(next.handle);
      });
    }
    const file = await o.store.read();
    expect(new Set(file.retired.connectionIds).size).toBe(200);
  }, 60_000);

  it('retired ids of one file never leak into another read in the same process (regression)', async () => {
    const a = open(await newHome());
    await a.store.add(mail('gmail', 'a.example'));
    await a.accounts.remove('gmail');
    expect((await a.store.read()).retired.handles).toEqual(['gmail']);
    const b = open(await newHome());
    expect((await b.store.read()).retired).toEqual({ connectionIds: [], handles: [] });
    await b.store.add(mail('gmail', 'a.example'));
    expect((await b.store.read()).providers).toEqual({});
  });

  it('a connection id can never change through an ordinary update', async () => {
    const o = open(await newHome());
    await o.store.add(mail('gmail', 'a.example'));
    await expect(
      o.store.update('gmail', (c) => {
        c.connectionId = randomUUID();
      }),
    ).rejects.toThrow(/cannot change/);
  });
});

// ---------------------------------------------------------------- migration, pending setups

describe('migration of older files (§4.1)', () => {
  it('assigns ids and providers, never touches credentials, keeps a one-time copy, is idempotent', async () => {
    const home = await newHome();
    // A file as PC agent 3.3.1 wrote it.
    const legacy = Released.IntegrationsFile.parse({
      revision: 4,
      integrations: [
        Released.IntegrationConfig.parse(
          mail('gmail', 'a.example', { provider: undefined, tools: { create_draft: 'allow' } }),
        ),
        Released.IntegrationConfig.parse({
          id: 'github',
          name: 'GitHub',
          template: 'github',
          transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: {} },
        }),
      ],
    });
    await writeFile(path.join(home, 'integrations.json'), JSON.stringify(legacy));
    const o = open(home);
    await o.vault.setSecret('gmail', 'Authorization', 'tok-personal');
    const vaultBefore = await readFile(path.join(home, 'integrations.vault'), 'utf8');
    const report = await o.accounts.prepare();
    expect(report.migrated.sort()).toEqual(['github', 'gmail']);
    const file = await o.store.read();
    expect(file.integrations.map((c) => [c.id, c.provider])).toEqual([
      ['gmail', 'gmail'],
      ['github', 'github'],
    ]);
    for (const c of file.integrations) expect(c.connectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(file.integrations[0]!.tools).toEqual({ create_draft: 'allow' });
    expect(await readFile(path.join(home, 'integrations.vault'), 'utf8')).toBe(vaultBefore);
    expect(JSON.parse(await readFile(path.join(home, 'integrations.json.pre-3.4'), 'utf8')).revision).toBe(4);
    // A second run changes nothing.
    const again = await o.accounts.prepare();
    expect(again.migrated).toEqual([]);
    expect((await o.store.read()).integrations).toEqual(file.integrations);
    expect(await o.backup.newest()).not.toBeNull();
  });
});

describe('unfinished setups (§4.4)', () => {
  async function withPending(home: string, expiresAt: string | null, enabled = false) {
    const o = open(home);
    await o.store.add(mail('gmail', 'a.example', { label: 'Personal' }));
    await o.store.add(
      mail('gmail_p3nd1ngx', 'b.example', {
        enabled,
        setup: { state: 'pending', createdAt: new Date().toISOString(), expiresAt },
      }),
    );
    await o.vault.setSecret('gmail_p3nd1ngx', 'Authorization', 'tok-pending');
    return o;
  }

  it('never reach agents: not offered, not listed, not callable — even if marked enabled', async () => {
    const home = await newHome();
    const { fetch: f } = servers();
    const o = await withPending(home, new Date(Date.now() + HOUR).toISOString(), true);
    const gateway = new McpGateway({ store: o.store, vault: o.vault, accounts: o.accounts, fetch: f });
    cleanups.push(() => gateway.close());
    await gateway.reload();
    // prepare() stored it disabled again
    expect((await o.store.require('gmail_p3nd1ngx')).enabled).toBe(false);
    expect(gateway.forAgent('claude-code').map((c) => c.id)).toEqual(['gmail']);
    const list = (await gateway.handleBridge('gmail_p3nd1ngx', 'claude-code', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as { error?: { message: string } };
    expect(list.error?.message).toMatch(/not set up/);
    const call = await gateway.callTool('gmail_p3nd1ngx', 'claude-code', 'search_threads', {});
    expect(call.isError).toBe(true);
    // A rolled-back 3.3.1 reads it as off.
    const old = Released.IntegrationsFile.parse(JSON.parse(await readFile(o.store.file, 'utf8')));
    expect(old.integrations.find((c) => c.id === 'gmail_p3nd1ngx')?.enabled).toBe(false);
  });

  it('are removed before anything is loaded once 24 hours have passed (also after the PC was off)', async () => {
    const home = await newHome();
    // Created two days ago; the PC was off since.
    const o = await withPending(home, new Date(Date.now() - 24 * HOUR).toISOString());
    const cid = (await o.store.require('gmail_p3nd1ngx')).connectionId!;
    // A fresh process starts: its first reload cleans up before loading.
    const fresh = open(home);
    const gateway = new McpGateway({ store: fresh.store, vault: fresh.vault, accounts: fresh.accounts });
    cleanups.push(() => gateway.close());
    await gateway.reload();
    expect(gateway.parts().map((p) => p.config.id)).toEqual(['gmail']);
    const file = await fresh.store.read();
    expect(file.retired.connectionIds).toContain(cid);
    expect(file.retired.handles).toContain('gmail_p3nd1ngx');
    expect((await fresh.vault.read()).integrations['gmail_p3nd1ngx']).toBeUndefined();
    expect((await fresh.vault.read()).integrations['gmail']).toBeUndefined(); // never had a secret
  });

  it('a pending record without a readable expiry is treated as expired (fail closed)', async () => {
    const home = await newHome();
    const o = await withPending(home, null);
    await o.accounts.prepare();
    expect((await o.store.list()).map((c) => c.id)).toEqual(['gmail']);
  });
});

// ---------------------------------------------------------------- write gate, default, isolation

describe('multi-account write gate, enforced by the PC (§8.4)', () => {
  it('with 2+ accounts a write asks even when set to Allow, and shows which account', async () => {
    const s = servers();
    const asked: Asked[] = [];
    const { gateway } = await twoAccounts(await newHome(), s.fetch, asked);
    const r = await gateway.callTool('gmail_k3m9q2xw', 'claude-code', 'create_draft', {
      to: 'x@example.com',
    });
    expect(r.isError).toBeFalsy();
    const ask = toolAsks(asked);
    expect(ask).toHaveLength(1);
    expect(ask[0]!.req.integrationName).toBe('Gmail · Work');
    expect(ask[0]!.req.account).toMatchObject({
      label: 'Work',
      identity: 'me.work@example.com',
      providerConnections: 2,
    });
  });

  it('a denied write never runs', async () => {
    const s = servers();
    const asked: Asked[] = [];
    const { o } = await twoAccounts(await newHome(), s.fetch, asked);
    const deny = new McpGateway({
      store: o.store,
      vault: o.vault,
      accounts: o.accounts,
      fetch: s.fetch,
      approver: approver(asked, 'deny'),
    });
    cleanups.push(() => deny.close());
    await deny.reload();
    const r = await deny.callTool('gmail', 'claude-code', 'create_draft', { to: 'x@example.com' });
    expect(r.isError).toBe(true);
    expect(s.fx.executed).not.toContain('create_draft');
  });

  it('reads stay as set; one account: as set; gate turned off on the PC: as set', async () => {
    const s = servers();
    const asked: Asked[] = [];
    const { o, gateway } = await twoAccounts(await newHome(), s.fetch, asked);
    await o.store.update('gmail', (c) => {
      c.tools['search_threads'] = 'allow';
    });
    await gateway.reload();
    await gateway.callTool('gmail', 'claude-code', 'search_threads', {});
    expect(toolAsks(asked)).toHaveLength(0);
    // Gate off for Gmail (CLI only): an allowed write runs without asking.
    await o.store.transact((f) => {
      f.providers['gmail']!.writesAsk = false;
    });
    await gateway.reload();
    await gateway.callTool('gmail', 'claude-code', 'create_draft', { to: 'x' });
    expect(toolAsks(asked)).toHaveLength(0);
    // Back on, and the other account removed: one account, as set.
    await o.store.transact((f) => {
      f.providers['gmail']!.writesAsk = true;
    });
    await o.accounts.remove('gmail_k3m9q2xw');
    await gateway.reload();
    await gateway.callTool('gmail', 'claude-code', 'create_draft', { to: 'x' });
    expect(toolAsks(asked)).toHaveLength(0);
  });

  it('sensitive tools always ask, even if a file says Allow and the gate is off', async () => {
    const s = servers();
    const asked: Asked[] = [];
    const { o, gateway } = await twoAccounts(await newHome(), s.fetch, asked);
    await o.store.transact((f) => {
      f.integrations[0]!.tools['send_message'] = 'allow';
      f.providers['gmail']!.writesAsk = false;
    });
    await gateway.reload();
    await gateway.callTool('gmail', 'claude-code', 'send_message', { to: 'x@example.com' });
    const ask = toolAsks(asked);
    expect(ask).toHaveLength(1);
    expect(ask[0]!.req.account?.identity).toBe('me@example.com');
  });
});

describe('what agents see (§8.2, §8.3)', () => {
  it('account in instructions, tool descriptions and results; default named; rules for reading only', async () => {
    const s = servers();
    const { gateway } = await twoAccounts(await newHome(), s.fetch);
    const init = (await gateway.handleBridge('gmail_k3m9q2xw', 'claude-code', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    })) as { result: { instructions: string } };
    const text = init.result.instructions;
    expect(text).toContain('Gmail account "Work" (me.work@example.com)');
    expect(text).toContain('pa_gmail ("Personal", me@example.com, default for reading)');
    expect(text).toMatch(/only reads, you may use the default for reading/);
    expect(text).toMatch(/ask the user/);
    expect(text).toMatch(/Never send, reply, forward, change or delete/);
    const list = (await gateway.handleBridge('gmail', 'claude-code', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    })) as { result: { tools: Array<{ name: string; description?: string }> } };
    expect(list.result.tools.find((t) => t.name === 'create_draft')?.description).toBe(
      '[Gmail · Personal · me@example.com — default for reading] Draft',
    );
    const r = await gateway.callTool('gmail_k3m9q2xw', 'claude-code', 'create_draft', { to: 'x' });
    expect(r.content.at(-1)).toEqual({ type: 'text', text: '(Gmail account: Work, me.work@example.com)' });
  });

  it('with one account nothing changes for agents', async () => {
    const s = servers();
    const o = open(await newHome());
    await o.store.add(mail('gmail', 'a.example', { label: 'Personal' }));
    const gateway = new McpGateway({ store: o.store, vault: o.vault, accounts: o.accounts, fetch: s.fetch });
    cleanups.push(() => gateway.close());
    await gateway.reload();
    const init = (await gateway.handleBridge('gmail', 'claude-code', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    })) as { result: { instructions: string } };
    expect(init.result.instructions).toMatch(/^Gmail, connected through Pocket Agent/);
  });
});

describe('credential isolation (§10)', () => {
  it("a call on one account only ever presents that account's token", async () => {
    const s = servers();
    const asked: Asked[] = [];
    const { gateway } = await twoAccounts(await newHome(), s.fetch, asked);
    await gateway.callTool('gmail_k3m9q2xw', 'claude-code', 'create_draft', { to: 'x' });
    await gateway.callTool('gmail', 'claude-code', 'create_draft', { to: 'y' });
    const byHost = (h: string) => [...new Set(s.seen.filter((x) => x.host === h).map((x) => x.auth))];
    expect(byHost('b.example')).toEqual(['Bearer tok-work']);
    expect(byHost('a.example')).toEqual(['Bearer tok-personal']);
  });
});

// ---------------------------------------------------------------- requests from the phone

async function phone(home: string, now?: () => number) {
  const s = servers();
  let sub = 'sub-1';
  let email = 'one@example.com';
  let refresh = 0;
  const calls: string[] = [];
  const idToken = () => {
    const b = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
    return `${b({ alg: 'RS256' })}.${b({ iss: 'https://accounts.google.com', aud: CLIENT.clientId, exp: Date.now() / 1000 + 3600, sub, email, email_verified: true })}.sig`;
  };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input instanceof Request ? input.url : input));
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      refresh += 1;
      return Response.json({
        access_token: `ya29.${refresh}`,
        refresh_token: `1//r${refresh}`,
        expires_in: 3600,
        id_token: idToken(),
      });
    }
    return s.fetch(input, init);
  }) as typeof fetch;
  const o = open(home, { fetch: f, ...(now ? { now } : {}) });
  await o.vault.setGoogleClient(CLIENT);
  const gateway = new McpGateway({ store: o.store, vault: o.vault, accounts: o.accounts, fetch: f });
  await gateway.reload();
  const remote = new IntegrationRemote({
    home,
    store: o.store,
    vault: o.vault,
    gateway,
    signIns: new PhoneSignIns(),
    deviceId: DEVICE,
    callbackUrl: CALLBACK,
    onChanged: () => undefined,
    fetch: f,
    accounts: o.accounts,
    ...(now ? { now } : {}),
  });
  cleanups.push(() => gateway.close());
  const ask = (
    request: IntegrationAction,
    extra: { ifRevision?: number; ifConnectionRevision?: number; requestId?: string } = {},
  ): Promise<IntegrationResultPayload> =>
    remote.handle(
      IntegrationRequestPayload.parse({
        requestId: extra.requestId ?? randomUUID(),
        deviceId: DEVICE,
        ...extra,
        request,
      }),
    );
  /** A full Google sign-in from the phone for one connection, as account `s`. */
  const signIn = async (integrationId: string, as: { sub: string; email: string }) => {
    sub = as.sub;
    email = as.email;
    const state = randomUUID().replace(/-/g, '').padEnd(43, 'A').slice(0, 43);
    const pendingRequestId = randomUUID();
    const start = await ask({
      action: 'google_start',
      integrationId,
      state,
      pendingRequestId,
      redirectUri: CALLBACK,
    });
    expect(start.ok).toBe(true);
    return ask({ action: 'google_code', integrationId, state, pendingRequestId, code: 'code' });
  };
  return { o, gateway, remote, ask, signIn, calls };
}

const code = (a: IntegrationResultPayload) => (a.ok ? 'ok' : a.error?.code);

describe('adding another Gmail account from the phone', () => {
  it('pending → verified sign-in → usable with optional label; duplicates refused by verified id, not email', async () => {
    const home = await newHome();
    const p = await phone(home);
    expect(code(await p.ask({ action: 'add', template: 'gmail' }))).toBe('ok');
    expect(code(await p.signIn('gmail', { sub: 'sub-1', email: 'one@example.com' }))).toBe('ok');
    // Older apps: a second plain add is refused, never a silent duplicate.
    expect(code(await p.ask({ action: 'add', template: 'gmail' }))).toBe('exists');

    const added = await p.ask({ action: 'add', template: 'gmail', connection: {} });
    expect(added.ok).toBe(true);
    const second = added.integration!;
    expect(second.setup?.state).toBe('pending');
    expect(second.enabled).toBe(false);
    expect(second.id).toMatch(/^gmail_/);
    // Finishing before signing in is refused.
    expect(code(await p.ask({ action: 'complete_setup', integrationId: second.id, label: 'Work' }))).toBe(
      'setup_incomplete',
    );
    // Same Google account (same sub) even with another display address: duplicate. Tokens not stored.
    expect(code(await p.signIn(second.id, { sub: 'sub-1', email: 'alias@example.com' }))).toBe(
      'duplicate_account',
    );
    expect((await p.o.vault.read()).integrations[second.id]?.google).toBeUndefined();
    expect((await p.o.store.require(second.id)).accountError).toBe('duplicate_account');
    // Another account with the same email text: a different account (sub decides).
    expect(code(await p.signIn(second.id, { sub: 'sub-2', email: 'one@example.com' }))).toBe('ok');
    expect(code(await p.ask({ action: 'update', integrationId: second.id, label: 'personal' }))).toBe('ok');
    const done = await p.o.store.require(second.id);
    expect(done.setup?.state).toBe('complete');
    expect(done.enabled).toBe(true);
    // Nothing was ever revoked.
    expect(p.calls.some((u) => /revoke/i.test(u))).toBe(false);
  });

  it('reconnect must be the same account; the other connection is untouched', async () => {
    const home = await newHome();
    const p = await phone(home);
    await p.ask({ action: 'add', template: 'gmail' });
    await p.signIn('gmail', { sub: 'sub-1', email: 'one@example.com' });
    const before = (await p.o.vault.read()).integrations['gmail']!.google!.refreshToken;
    expect(code(await p.signIn('gmail', { sub: 'sub-9', email: 'nine@example.com' }))).toBe(
      'account_mismatch',
    );
    expect((await p.o.vault.read()).integrations['gmail']!.google!.refreshToken).toBe(before);
    // Sign out keeps the binding: signing in again with another account is still refused.
    const rev = (await p.o.store.require('gmail')).connectionRevision!;
    expect(
      code(await p.ask({ action: 'google_signout', integrationId: 'gmail' }, { ifConnectionRevision: rev })),
    ).toBe('ok');
    expect(code(await p.signIn('gmail', { sub: 'sub-9', email: 'nine@example.com' }))).toBe(
      'account_mismatch',
    );
    expect(code(await p.signIn('gmail', { sub: 'sub-1', email: 'one@example.com' }))).toBe('ok');
  });

  it('labels: unique per provider (case-insensitive), never on PC-added connections', async () => {
    const home = await newHome();
    const p = await phone(home);
    await p.o.store.add(mail('cli_mail', 'c.example', { label: 'Home', origin: 'cli' }));
    await p.ask({ action: 'add', template: 'gmail' });
    expect(code(await p.ask({ action: 'update', integrationId: 'gmail', label: 'home' }))).toBe(
      'label_taken',
    );
    expect(code(await p.ask({ action: 'update', integrationId: 'cli_mail', label: 'Other' }))).toBe(
      'cli_only',
    );
    expect(code(await p.ask({ action: 'update', integrationId: 'gmail', label: 'Personal' }))).toBe('ok');
  });

  it('a late sign-in after 24 hours is refused and the setup removed', async () => {
    const home = await newHome();
    let t = Date.now();
    const p = await phone(home, () => t);
    const added = (await p.ask({ action: 'add', template: 'gmail', connection: {} })).integration!;
    t += 25 * HOUR;
    expect(
      code(
        await p
          .signIn(added.id, { sub: 'sub-1', email: 'one@example.com' })
          .catch(() => ({ ok: false, error: { code: 'setup_expired' } }) as IntegrationResultPayload),
      ),
    ).toBe('setup_expired');
    expect((await p.o.store.list()).some((c) => c.id === added.id)).toBe(false);
    expect((await p.o.vault.read()).integrations[added.id]).toBeUndefined();
  });
});

describe('copy once, defaults, revisions, removal', () => {
  async function two(home: string) {
    const p = await phone(home);
    await p.o.store.add(
      mail('gmail', 'a.example', {
        label: 'Personal',
        origin: 'phone',
        tools: { create_draft: 'allow', send_message: 'ask' },
      }),
    );
    await p.o.store.transact((f) => {
      f.integrations[0]!.tools['send_message'] = 'allow'; // an old file: sensitive Allow (clamped on use)
    });
    await p.o.accounts.accept(await p.o.store.require('gmail'), oidc('sub-1', 'one@example.com'));
    await p.gateway.reload();
    const b = (await p.ask({ action: 'add', template: 'gmail', connection: {} })).integration!;
    return { p, a: await p.o.store.require('gmail'), b };
  }

  it('settings are copied once during setup, clamped, never linked afterwards', async () => {
    const { p, a, b } = await two(await newHome());
    const copy = {
      action: 'copy_policies' as const,
      integrationId: b.id,
      fromIntegrationId: 'gmail',
      fromConnectionId: a.connectionId!,
    };
    expect(code(await p.ask(copy))).toBe('ok');
    const copied = await p.o.store.require(b.id);
    // A new account (3.7.0+) keeps its Ask-by-default marker; the copied settings are explicit.
    expect(copied.tools).toEqual({ [NEW_TOOLS_ASK]: 'ask', create_draft: 'allow', send_message: 'ask' });
    expect(copied.copiedFrom?.connectionId).toBe(a.connectionId);
    expect(code(await p.ask(copy))).toBe('invalid'); // only once
    await p.o.store.update('gmail', (c) => {
      c.tools['create_draft'] = 'off';
    });
    expect((await p.o.store.require(b.id)).tools['create_draft']).toBe('allow');
  });

  it('default account: compare-and-set, finished connections only, cleared when removed, never promoted', async () => {
    const { p, a, b } = await two(await newHome());
    const rev = (await p.o.store.read()).defaultsRevision;
    expect(
      code(
        await p.ask({
          action: 'set_default',
          provider: 'gmail',
          connectionId: b.connectionId!,
          ifDefaultsRevision: rev,
        }),
      ),
    ).toBe('setup_incomplete');
    expect(
      code(
        await p.ask({
          action: 'set_default',
          provider: 'gmail',
          connectionId: a.connectionId!,
          ifDefaultsRevision: rev + 5,
        }),
      ),
    ).toBe('stale');
    expect(
      code(
        await p.ask({
          action: 'set_default',
          provider: 'gmail',
          connectionId: a.connectionId!,
          ifDefaultsRevision: rev,
        }),
      ),
    ).toBe('ok');
    expect((await p.o.store.read()).providers['gmail']?.defaultConnectionId).toBe(a.connectionId);
    const ar = (await p.o.store.require('gmail')).connectionRevision!;
    expect(
      code(
        await p.ask(
          { action: 'remove', integrationId: 'gmail', connectionId: a.connectionId! },
          { ifConnectionRevision: ar },
        ),
      ),
    ).toBe('ok');
    const file = await p.o.store.read();
    expect(file.providers['gmail']?.defaultConnectionId).toBeNull();
    expect(file.retired.connectionIds).toContain(a.connectionId);
    // The other account is untouched.
    expect(file.integrations.map((c) => c.id)).toEqual([b.id]);
  });

  it('the mirror always carries the stored revision: Test, label, default, sign-out, PC-side change, remove (live bug)', async () => {
    const { p, a } = await two(await newHome());
    await p.o.vault.setSecret(a.id, 'Authorization', 'tok-personal');
    await p.gateway.reload();
    const snap = () => buildSnapshot({ store: p.o.store, vault: p.o.vault, gateway: p.gateway });
    // What the app reads for this connection, and what the PC checks against.
    const mirrored = async () => (await snap()).integrations.find((x) => x.id === a.id)?.connectionRevision;
    const stored = async () => (await p.o.store.require(a.id)).connectionRevision;
    const inSync = async () => {
      const m = await mirrored();
      expect(m).toBe(await stored());
      return m!;
    };

    // Test: writes "last worked" (revision +1).
    const r0 = await inSync();
    expect(code(await p.ask({ action: 'test', integrationId: a.id }))).toBe('ok');
    const r1 = await inSync();
    expect(r1).toBeGreaterThan(r0);
    // Label, sent with the mirrored revision.
    expect(
      code(
        await p.ask({ action: 'update', integrationId: a.id, label: 'Home' }, { ifConnectionRevision: r1 }),
      ),
    ).toBe('ok');
    const r2 = await inSync();
    // Default account: its own revision, mirrored from the file too.
    const before = await snap();
    expect(
      code(
        await p.ask({
          action: 'set_default',
          provider: 'gmail',
          connectionId: a.connectionId!,
          ifDefaultsRevision: before.defaultsRevision!,
        }),
      ),
    ).toBe('ok');
    expect((await snap()).defaultsRevision).toBe((await p.o.store.read()).defaultsRevision);
    // Sign-out (a touch: revision +1, no reload of the gateway).
    const r3 = await inSync();
    const out = await p.ask({ action: 'google_signout', integrationId: a.id }, { ifConnectionRevision: r3 });
    expect(code(out)).toBe('ok');
    const r4 = await inSync();
    // The PC's direct answer to the app carries the same (stored) revision.
    expect(out.integration?.connectionRevision).toBe(r4);
    expect(r4).toBeGreaterThan(r3);
    // A change made on the PC itself (CLI, another process): the gateway hasn't reloaded, the mirror still matches.
    await p.o.store.update(a.id, (c) => {
      c.lastOkAt = new Date().toISOString();
    });
    const r5 = await inSync();
    expect(r5).toBeGreaterThan(r4);
    // Removal with the mirrored revision.
    expect(code(await p.ask({ action: 'remove', integrationId: a.id }, { ifConnectionRevision: r5 }))).toBe(
      'ok',
    );
    expect((await snap()).integrations.some((x) => x.id === a.id)).toBe(false);
    expect(r2).toBeGreaterThan(r1);
  });

  it('per-connection revisions: a change to one account never stales the other; replays do nothing twice', async () => {
    const { p, a, b } = await two(await newHome());
    const bRev = (await p.o.store.require(b.id)).connectionRevision!;
    expect(code(await p.ask({ action: 'update', integrationId: 'gmail', label: 'Home' }))).toBe('ok');
    const requestId = randomUUID();
    const first = await p.ask(
      { action: 'update', integrationId: b.id, label: 'Work' },
      { ifConnectionRevision: bRev, requestId },
    );
    expect(first.ok).toBe(true);
    const fileRev = (await p.o.store.read()).revision;
    const again = await p.ask(
      { action: 'update', integrationId: b.id, label: 'Work' },
      { ifConnectionRevision: bRev, requestId },
    );
    expect(again).toEqual(first);
    expect((await p.o.store.read()).revision).toBe(fileRev);
    // The same old revision with a new request: stale.
    expect(
      code(
        await p.ask(
          { action: 'update', integrationId: b.id, label: 'Office' },
          { ifConnectionRevision: bRev },
        ),
      ),
    ).toBe('stale');
    // A connection id that doesn't match the handle is refused.
    expect(code(await p.ask({ action: 'test', integrationId: b.id, connectionId: a.connectionId! }))).toBe(
      'invalid',
    );
  });
});

describe('GitHub identity', () => {
  it('numeric user id decides; a renamed login is the same account', async () => {
    let login = 'old-name';
    const f = (async () =>
      Response.json({
        id: 4242,
        login,
        name: 'Example Account',
        email: 'account@example.com',
        avatar_url: 'https://avatars.githubusercontent.com/u/4242',
      })) as unknown as typeof fetch;
    const first = await githubAccount(f, 'gho_1');
    login = 'new-name';
    const renamed = await githubAccount(f, 'gho_2');
    expect(first.subject).toBe('4242');
    expect(renamed.subject).toBe('4242');
    expect(renamed.display).toBe('new-name');
    const o = open(await newHome());
    const gh = (id: string): IntegrationInput => ({
      id,
      name: 'GitHub',
      template: 'github',
      provider: 'github',
      transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: {} },
      secrets: [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }],
    });
    await o.store.add(gh('github'));
    await o.store.add({
      ...gh('github_x7k2m9q4'),
      setup: {
        state: 'pending',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + HOUR).toISOString(),
      },
      enabled: false,
    });
    await o.accounts.accept(await o.store.require('github'), first);
    expect((await o.accounts.identityOf(await o.store.require('github')))?.profile).toEqual({
      name: 'Example Account',
      email: 'account@example.com',
      avatarUrl: 'https://avatars.githubusercontent.com/u/4242',
    });
    await expect(o.accounts.accept(await o.store.require('github_x7k2m9q4'), renamed)).rejects.toMatchObject({
      code: 'duplicate_account',
    });
    const unreachable = await githubAccount(
      (async () => new Response('', { status: 401 })) as unknown as typeof fetch,
      'bad',
    );
    expect(unreachable.subject).toBeNull();
  });

  it('the same account may be connected to two different providers', async () => {
    const o = open(await newHome());
    await o.store.add(mail('gmail', 'a.example'));
    await o.store.add({ ...mail('drive', 'd.example'), template: 'custom', provider: 'google-drive' });
    await o.accounts.accept(await o.store.require('gmail'), oidc('sub-1'));
    await expect(o.accounts.accept(await o.store.require('drive'), oidc('sub-1'))).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------- snapshot

describe('the mirror for the app (§3.4)', () => {
  it('one malformed entry never blanks the list: it is sent without account details, or left out', () => {
    const base = {
      id: 'gmail',
      name: 'Gmail',
      template: 'gmail',
      origin: 'phone',
      trust: 'trusted',
      enabled: true,
      transport: 'http',
      url: null,
      agents: 'all',
      auth: 'none',
      google: null,
      secrets: [],
      status: { state: 'idle', error: null, protocolVersion: null, checkedAt: null },
      tools: [],
    } as unknown as IntegrationMirror;
    const good = { ...base, id: 'gmail', connectionId: uuidv7(), label: 'Personal' } as IntegrationMirror;
    const badLabel = {
      ...base,
      id: 'gmail_bad',
      connectionId: uuidv7(),
      label: 'me@example.com',
    } as IntegrationMirror;
    const broken = { ...base, id: 'Not An Id' } as IntegrationMirror;
    const out = validMirrors([good, badLabel, broken]);
    expect(out.map((m) => m.id)).toEqual(['gmail', 'gmail_bad']);
    expect(out[1]).not.toHaveProperty('label');
    expect(out[0]!.label).toBe('Personal');
  });

  it('snapshot carries ids, labels, identities, setup, defaults — never a token or a raw subject', async () => {
    const s = servers();
    const { o, gateway } = await twoAccounts(await newHome(), s.fetch);
    const snap = await buildSnapshot({ store: o.store, vault: o.vault, gateway });
    const work = snap.integrations.find((i) => i.id === 'gmail_k3m9q2xw')!;
    expect(work).toMatchObject({
      name: 'Gmail · Work',
      label: 'Work',
      provider: 'gmail',
      identity: { display: 'me.work@example.com', verified: true },
    });
    expect(snap.providers?.['gmail']?.writesAsk).toBe(true);
    const text = JSON.stringify(snap);
    for (const secret of ['tok-work', 'tok-personal', 'sub-work', 'sub-personal'])
      expect(text).not.toContain(secret);
  });
});

// ---------------------------------------------------------------- rollback backup

describe('two-slot rollback backup (§9.5)', () => {
  const body = (label: string) => ({
    integrationsRevision: 1,
    writtenAt: new Date().toISOString(),
    entries: [
      {
        handle: 'gmail',
        connectionId: uuidv7(),
        provider: 'gmail',
        label,
        createdAt: 'x',
        setup: null,
        credentialFingerprint: null,
        subjectKey: null,
      },
    ],
    providers: {},
    defaultsRevision: 0,
    retired: { connectionIds: [], handles: [] },
  });

  it('alternates slots; a crash at any step leaves a valid slot (the previous generation, or the new one)', async () => {
    const home = await newHome();
    const key = async () => Buffer.alloc(32, 7);
    const ok = new MetaBackup(home, key);
    await ok.write(body('one')); // a, gen 1
    await ok.write(body('two')); // b, gen 2
    expect((await ok.valid()).map((v) => [v.slot, v.body.generation])).toEqual([
      ['b', 2],
      ['a', 1],
    ]);
    for (const step of ['temp-written', 'temp-flushed'] as const) {
      const crashing = new MetaBackup(home, key, (s) => {
        if (s === step) throw new Error(`crash at ${s}`);
      });
      await expect(crashing.write(body('three'))).rejects.toThrow(/crash/);
      const newest = await ok.newest();
      expect(newest?.generation).toBe(2);
      expect(newest?.entries[0]!.label).toBe('two');
    }
    // Crash right after the rename: the new generation is complete and valid.
    const late = new MetaBackup(home, key, (s) => {
      if (s === 'renamed') throw new Error('crash after rename');
    });
    await expect(late.write(body('three'))).rejects.toThrow();
    expect((await ok.newest())?.entries[0]!.label).toBe('three');
    // A torn slot (half written by something else) is ignored; the other stays usable.
    const newestSlot = (await ok.valid())[0]!.slot;
    const raw = await readFile(ok.file(newestSlot), 'utf8');
    await writeFile(ok.file(newestSlot), raw.slice(0, raw.length / 2));
    expect((await ok.newest())?.entries[0]!.label).toBe('two');
  });

  it('a tampered slot, a slot signed with another key, or one with extra fields is ignored', async () => {
    const home = await newHome();
    const key = async () => Buffer.alloc(32, 7);
    const b = new MetaBackup(home, key);
    await b.write(body('one'));
    await b.write(body('two'));
    const fileB = b.file('b');
    const raw = await readFile(fileB, 'utf8');
    await writeFile(fileB, raw.replace('"two"', '"evil"'));
    expect((await b.newest())?.entries[0]!.label).toBe('one');
    await writeFile(fileB, raw);
    expect(await new MetaBackup(home, async () => Buffer.alloc(32, 8)).valid()).toEqual([]);
    const extra = JSON.parse(raw) as Record<string, unknown>;
    extra['injected'] = true;
    await writeFile(fileB, JSON.stringify(extra));
    expect((await b.newest())?.entries[0]!.label).toBe('one');
  });
});

describe('rollback 3.4.0 → 3.3.1 → 3.4.0 (§9.3, §9.5)', () => {
  /** What PC agent 3.3.1 does to integrations.json on its next write: parse with its schema, rewrite. */
  async function writtenBy331(file: string, change?: (f: Released.IntegrationsFile) => void) {
    const old = Released.IntegrationsFile.parse(JSON.parse(await readFile(file, 'utf8')));
    change?.(old);
    old.revision += 1;
    await writeFile(file, JSON.stringify(old, null, 2));
  }

  async function setup() {
    const home = await newHome();
    const s = servers();
    const { o, personal, work } = await twoAccounts(home, s.fetch);
    // An unfinished third account.
    await o.store.add(
      mail('gmail_p3nd1ngx', 'c.example', {
        enabled: false,
        setup: {
          state: 'pending',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + HOUR).toISOString(),
        },
      }),
    );
    const before = await o.store.read();
    const vault = await readFile(path.join(home, 'integrations.vault'), 'utf8');
    return { home, o, personal, work, before, vault, fetch: s.fetch };
  }

  const verifierFor = (subjects: Record<string, string | null>) => async (c: { id: string }) => {
    const sub = subjects[c.id];
    return sub === undefined ? null : sub === null ? null : oidc(sub);
  };

  it('3.3.1 reads the 3.4.0 file: every finished account runs on its own handle; the pending one stays off', async () => {
    const { o } = await setup();
    const old = Released.IntegrationsFile.parse(JSON.parse(await readFile(o.store.file, 'utf8')));
    expect(old.integrations.map((c) => [c.id, c.enabled])).toEqual([
      ['gmail', true],
      ['gmail_k3m9q2xw', true],
      ['gmail_p3nd1ngx', false],
    ]);
    expect(old.integrations[0]).not.toHaveProperty('connectionId');
  });

  it('nothing changed under 3.3.1: ids, labels, default and pending state all come back; tokens unchanged', async () => {
    const { home, o, personal, work, vault } = await setup();
    await writtenBy331(o.store.file);
    expect((await readFile(o.store.file, 'utf8')).includes('connectionId')).toBe(false);
    const up = open(home);
    const report = await up.accounts.prepare();
    expect(report.restored.sort()).toEqual(['gmail', 'gmail_k3m9q2xw', 'gmail_p3nd1ngx']);
    const file = await up.store.read();
    const byId = Object.fromEntries(file.integrations.map((c) => [c.id, c]));
    expect(byId['gmail']).toMatchObject({ connectionId: personal.connectionId, label: 'Personal' });
    expect(byId['gmail_k3m9q2xw']).toMatchObject({ connectionId: work.connectionId, label: 'Work' });
    expect(byId['gmail_p3nd1ngx']!.setup?.state).toBe('pending');
    expect(byId['gmail_p3nd1ngx']!.enabled).toBe(false);
    expect(file.providers['gmail']?.defaultConnectionId).toBe(personal.connectionId);
    expect(await readFile(path.join(home, 'integrations.vault'), 'utf8')).toBe(vault);
  });

  it('another account signed in under 3.3.1: label withheld, then the account check decides', async () => {
    const { home, o, work } = await setup();
    await o.vault.setSecret('gmail_k3m9q2xw', 'Authorization', 'tok-someone-else');
    await writtenBy331(o.store.file);
    const up = open(home);
    up.accounts.deps.verifier = verifierFor({ gmail_k3m9q2xw: 'sub-stranger' });
    const report = await up.accounts.prepare();
    expect(report.awaitingVerification).toEqual(['gmail_k3m9q2xw']);
    const waiting = await up.store.require('gmail_k3m9q2xw');
    expect(waiting.label).toBeNull();
    expect(waiting.connectionId).toBe(work.connectionId);
    expect(await up.accounts.verify(waiting)).toBe('replaced');
    const after = await up.store.require('gmail_k3m9q2xw');
    expect(after.label).toBeNull(); // "Work" never lands on another account
    expect(after.connectionId).not.toBe(work.connectionId);
    expect((await up.store.read()).retired.connectionIds).toContain(work.connectionId);
    // The token stays with its handle.
    expect((await up.vault.read()).integrations['gmail_k3m9q2xw']?.secrets['Authorization']).toBe(
      'tok-someone-else',
    );
  });

  it('token rotated under 3.3.1 (same account): restored after the account check, default included', async () => {
    const { home, o, personal } = await setup();
    await o.vault.setSecret('gmail', 'Authorization', 'tok-personal-rotated');
    await writtenBy331(o.store.file);
    const up = open(home);
    up.accounts.deps.verifier = verifierFor({ gmail: 'sub-personal' });
    await up.accounts.prepare();
    const waiting = await up.store.require('gmail');
    expect(waiting.label).toBeNull();
    expect((await up.store.read()).providers['gmail']?.defaultConnectionId ?? null).toBeNull(); // suspended
    expect(await up.accounts.verify(waiting)).toBe('restored');
    expect(await up.store.require('gmail')).toMatchObject({
      label: 'Personal',
      connectionId: personal.connectionId,
    });
    expect((await up.store.read()).providers['gmail']?.defaultConnectionId).toBe(personal.connectionId);
  });

  it('offline after the upgrade: stays "checking", no label, no default, retried later', async () => {
    const { home, o } = await setup();
    await o.vault.setSecret('gmail', 'Authorization', 'tok-personal-rotated');
    await writtenBy331(o.store.file);
    const up = open(home);
    up.accounts.deps.verifier = async () => null;
    await up.accounts.prepare();
    expect(await up.accounts.verify(await up.store.require('gmail'))).toBe('unavailable');
    const c = await up.store.require('gmail');
    expect(c.label).toBeNull();
    expect(c.pendingRestore?.label).toBe('Personal');
  });

  it('removed and re-added with the same handle under 3.3.1: a new connection, old id retired', async () => {
    const { home, o, work } = await setup();
    await writtenBy331(o.store.file, (f) => {
      const i = f.integrations.findIndex((c) => c.id === 'gmail_k3m9q2xw');
      f.integrations[i] = { ...f.integrations[i]!, createdAt: new Date(Date.now() + 1000).toISOString() };
    });
    const up = open(home);
    const report = await up.accounts.prepare();
    expect(report.renewed).toEqual(['gmail_k3m9q2xw']);
    const c = await up.store.require('gmail_k3m9q2xw');
    expect(c.connectionId).not.toBe(work.connectionId);
    expect(c.label ?? null).toBeNull();
    expect((await up.store.read()).retired.connectionIds).toContain(work.connectionId);
  });

  it('removed under 3.3.1: its ids are retired from the backup', async () => {
    const { home, o, work } = await setup();
    await writtenBy331(o.store.file, (f) => {
      f.integrations = f.integrations.filter((c) => c.id !== 'gmail_k3m9q2xw');
    });
    const up = open(home);
    await up.accounts.prepare();
    const file = await up.store.read();
    expect(file.retired.connectionIds).toContain(work.connectionId);
    expect(file.retired.handles).toContain('gmail_k3m9q2xw');
  });

  it('both backup slots corrupt: no metadata restored, nothing guessed, tokens still on their handles', async () => {
    const { home, o, vault } = await setup();
    await writtenBy331(o.store.file);
    await writeFile(path.join(home, 'integration-meta.a.json'), '{"broken":');
    await writeFile(path.join(home, 'integration-meta.b.json'), 'garbage');
    const up = open(home);
    await up.accounts.prepare();
    for (const c of await up.store.list()) expect(c.label ?? null).toBeNull();
    expect(await readFile(path.join(home, 'integrations.vault'), 'utf8')).toBe(vault);
    // Still every account under its own handle with its own token.
    const secrets = (await up.vault.read()).integrations;
    expect(secrets['gmail']?.secrets['Authorization']).toBe('tok-personal');
    expect(secrets['gmail_k3m9q2xw']?.secrets['Authorization']).toBe('tok-work');
  });

  it('an unreadable identities file (another user/PC): nothing restored, new keys, accounts keep running', async () => {
    const { home, o } = await setup();
    await writtenBy331(o.store.file);
    await writeFile(path.join(home, 'integration-identities.vault'), 'T1:not-decryptable');
    const up = open(home);
    await up.accounts.prepare();
    expect((await up.store.list()).map((c) => c.label ?? null)).toEqual([null, null, null]);
    expect(await up.identities.read()).toBeTruthy();
  });
});
