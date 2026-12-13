import type { IntegrationMirror } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import {
  capabilitiesFor,
  composeName,
  findConnection,
  gatedPolicy,
  googleSignInMode,
  groupConnections,
  isReadOnlyTool,
  labelProblem,
  neverConnected,
  providerOf,
  pushIntegrationName,
  rollupStatus,
  scrubEmails,
  accountErrorText,
  setupExpired,
  setupTimeLeft,
  suggestLabel,
} from '../src/integration-accounts.js';

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const A = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a01';
const B = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a02';
const C = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a03';
const D = '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a04';

function mirror(over: Partial<IntegrationMirror>): IntegrationMirror {
  return {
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
    google: { signedIn: true, email: 'p@example.com' },
    secrets: [],
    status: { state: 'ready', error: null, protocolVersion: null, checkedAt: null },
    tools: [],
    ...over,
  };
}

const personal = mirror({ connectionId: A, provider: 'gmail', label: 'Personal' });
const work = mirror({
  id: 'gmail_7k2m9q4x',
  name: 'Gmail · Work',
  connectionId: B,
  provider: 'gmail',
  label: 'Work',
  status: { state: 'error', error: 'boom', protocolVersion: null, checkedAt: null },
});
const pending = mirror({
  id: 'gmail_q9w8e7r6',
  connectionId: C,
  provider: 'gmail',
  label: null,
  google: { signedIn: false, email: null },
  setup: { state: 'pending', expiresAt: '2026-12-08T10:00:00.000Z' },
});
const expired = mirror({
  id: 'gmail_z1x2c3v4',
  connectionId: D,
  provider: 'gmail',
  setup: { state: 'pending', expiresAt: '2026-12-07T11:59:59.000Z' },
});
const github = mirror({
  id: 'github',
  name: 'GitHub',
  template: 'github',
  url: 'https://api.githubcopilot.com/mcp/',
  auth: 'none',
  google: null,
  origin: 'cli',
});

describe('providerOf', () => {
  it('uses what the PC reported, else derives it like the PC migration', () => {
    expect(providerOf(work)).toBe('gmail');
    expect(providerOf(github)).toBe('github');
    expect(providerOf(mirror({ id: 'files', template: 'filesystem', url: null }))).toBe('filesystem');
    expect(providerOf(mirror({ id: 'dw', template: 'remote', url: 'https://mcp.deepwiki.com/mcp' }))).toBe(
      'deepwiki',
    );
    expect(providerOf(mirror({ id: 'x', template: 'remote', url: 'https://mcp.example.com/mcp' }))).toBe(
      'remote:mcp.example.com',
    );
    expect(providerOf(mirror({ id: 'my_tool', template: 'custom', url: null }))).toBe('custom-my-tool');
  });
});

describe('groupConnections', () => {
  const groups = groupConnections([work, github, pending, personal, expired], {
    providers: { gmail: { defaultConnectionId: A, writesAsk: true } },
    now: NOW,
  });
  const gmail = groups.find((g) => g.provider === 'gmail')!;

  it('one group per provider, sorted by name', () => {
    expect(groups.map((g) => g.name)).toEqual(['GitHub', 'Gmail']);
  });

  it('default first, then by label, then pending; expired setups left out', () => {
    expect(gmail.connections.map((c) => c.connectionId)).toEqual([A, B, C]);
    expect(gmail.activeCount).toBe(2);
    expect(gmail.pendingCount).toBe(1);
    expect(gmail.countText).toBe('2 accounts');
    expect(gmail.defaultConnectionId).toBe(A);
  });

  it('worst status of finished connections wins; pending never counts', () => {
    expect(gmail.status.tone).toBe('danger');
    expect(gmail.status.label).toBe('Error (1 of 2)');
  });

  it('PC-managed flag and the write gate default (on)', () => {
    expect(groups.find((g) => g.provider === 'github')!.cliManaged).toBe(true);
    expect(groups.find((g) => g.provider === 'github')!.writesAsk).toBe(true);
  });

  it('older PCs (no connection fields) still group by template', () => {
    const old = groupConnections([mirror({}), github], { now: NOW });
    expect(old.map((g) => [g.provider, g.activeCount])).toEqual([
      ['github', 1],
      ['gmail', 1],
    ]);
  });
});

describe('a connection never signed in is not an account (cancelled sign-in, live 2026-12-13)', () => {
  const fresh = mirror({ google: { signedIn: false, email: null } });

  it('a Google connection added but never signed in', () => {
    expect(neverConnected(fresh)).toBe(true);
    const [g] = groupConnections([fresh], { now: NOW });
    expect(g!.activeCount).toBe(0);
    expect(g!.countText).toBe('Not set up yet');
    expect(g!.connections).toHaveLength(1);
  });

  it('signed in, or one that worked before (tools, a last good connection), still counts', () => {
    expect(neverConnected(mirror({}))).toBe(false);
    const tool = { name: 't', policy: 'ask' as const, sensitive: false, readOnly: true, changed: false };
    expect(neverConnected(mirror({ google: { signedIn: false, email: null }, tools: [tool] }))).toBe(false);
    expect(
      neverConnected(
        mirror({ google: { signedIn: false, email: null }, lastOkAt: new Date(NOW).toISOString() }),
      ),
    ).toBe(false);
  });

  it('a server with its own sign-in, never signed in and no key; a key set counts', () => {
    const signIn = {
      method: 'browser' as const,
      host: 'mcp.notion.com',
      signedIn: false,
      account: null,
      scopes: [],
      pending: false,
    };
    const conn = {
      kind: 'oauth' as const,
      signIn,
      signInUnavailable: null,
      failure: null,
      serverDocs: null,
      checkedAt: null,
    };
    const notion = mirror({
      auth: 'none' as never,
      google: undefined,
      connection: conn as never,
      template: 'remote',
    });
    expect(neverConnected(notion)).toBe(true);
    expect(neverConnected({ ...notion, secrets: [{ name: 'Authorization', set: true }] })).toBe(false);
  });
});

describe('rollupStatus', () => {
  it('empty, all fine, mixed', () => {
    expect(rollupStatus([]).label).toBe('Not set up yet');
    expect(rollupStatus([{ label: 'Connected', tone: 'success', hint: null }]).label).toBe('Connected');
    expect(
      rollupStatus([
        { label: 'Connected', tone: 'success', hint: null },
        { label: 'Needs sign-in', tone: 'warning', hint: null },
      ]).tone,
    ).toBe('warning');
  });
});

describe('setup expiry', () => {
  it('pending past expiresAt, or without a readable one, is expired', () => {
    expect(setupExpired(pending, NOW)).toBe(false);
    expect(setupExpired(expired, NOW)).toBe(true);
    expect(setupExpired({ setup: { state: 'pending', expiresAt: null } }, NOW)).toBe(true);
    expect(setupExpired(personal, NOW)).toBe(false);
  });
});

describe('labels', () => {
  it('unique per provider ignoring case; never an email', () => {
    expect(labelProblem('work', ['Work'])).toMatch(/already/);
    expect(labelProblem('  College   2 ', ['Work'])).toBeNull();
    expect(labelProblem('me@example.com')).toMatch(/@/);
    expect(labelProblem('')).toMatch(/name/);
    expect(labelProblem('x'.repeat(41))).toMatch(/40/);
  });
  it('suggestion from the identity', () => {
    expect(suggestLabel('abhijeet.work@example.com')).toBe('Abhijeet work');
    expect(suggestLabel(null)).toBeNull();
    expect(suggestLabel('@@@')).toBeNull();
  });
  it('composed names', () => {
    expect(composeName('Gmail', 'Work')).toBe('Gmail · Work');
    expect(composeName('Gmail', null)).toBe('Gmail');
  });
});

describe('findConnection', () => {
  it('by connection id or by handle', () => {
    expect(findConnection([personal, work], B)?.id).toBe('gmail_7k2m9q4x');
    expect(findConnection([personal, work], 'gmail')?.connectionId).toBe(A);
    expect(findConnection([personal, work], '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8aff')).toBeUndefined();
  });
});

describe('lock-screen name (D9): label only, never an email', () => {
  it('provider + label', () => {
    expect(pushIntegrationName({ integrationName: 'Gmail · Work', connection: { label: 'Work' } })).toBe(
      'Gmail · Work',
    );
  });
  it('no label: provider only, even if the PC composed the email into the name', () => {
    expect(
      pushIntegrationName({ integrationName: 'Gmail · me@example.com', connection: { label: null } }),
    ).toBe('Gmail');
  });
  it('a label that somehow holds an email is dropped', () => {
    expect(pushIntegrationName({ integrationName: 'Gmail', connection: { label: 'a@b.com' } })).toBe('Gmail');
  });
  it('older PCs: their name, with anything email-shaped removed', () => {
    expect(pushIntegrationName({ integrationName: 'Gmail' })).toBe('Gmail');
    expect(pushIntegrationName({ integrationName: 'Mail for x.y@corp.example' })).toBe('Mail for');
    expect(scrubEmails('to a@b.co and <c@d.io>')).toBe('to and <>');
  });
});

describe('multi-account write gate (plan §8.4)', () => {
  const base = { sensitive: false, readOnly: false, providerConnections: 2, writesAsk: true };
  it('with 2+ accounts, writes ask even when allowed', () => {
    expect(gatedPolicy({ ...base, stored: 'allow' })).toBe('ask');
  });
  it('reads stay as set', () => {
    expect(gatedPolicy({ ...base, readOnly: true, stored: 'allow' })).toBe('allow');
  });
  it('one account: as stored', () => {
    expect(gatedPolicy({ ...base, providerConnections: 1, stored: 'allow' })).toBe('allow');
  });
  it('sensitive: never allow, gate off or not; off stays off', () => {
    expect(
      gatedPolicy({ ...base, sensitive: true, writesAsk: false, providerConnections: 1, stored: 'allow' }),
    ).toBe('ask');
    expect(gatedPolicy({ ...base, stored: 'off' })).toBe('off');
  });
  it('gate turned off on the PC: non-sensitive writes as stored', () => {
    expect(gatedPolicy({ ...base, writesAsk: false, stored: 'allow' })).toBe('allow');
  });
  it('read-only: Gmail read list or a trusted hint; untrusted hints are not believed', () => {
    expect(isReadOnlyTool('gmail', { name: 'search_threads', readOnly: false }, 'trusted')).toBe(true);
    expect(isReadOnlyTool('gmail', { name: 'create_draft', readOnly: false }, 'trusted')).toBe(false);
    expect(isReadOnlyTool('remote:x.example', { name: 'list', readOnly: true }, 'untrusted')).toBe(false);
    expect(isReadOnlyTool('github', { name: 'get_me', readOnly: true }, 'trusted')).toBe(true);
  });
});

describe('capabilities', () => {
  it('per provider, with remote and unknown defaults', () => {
    expect(capabilitiesFor('gmail').identity).toBe('oidc');
    expect(capabilitiesFor('github').identity).toBe('github');
    expect(capabilitiesFor('filesystem').addFromPhone).toBe(false);
    expect(capabilitiesFor('remote:mcp.example.com').noun.one).toBe('server');
    expect(capabilitiesFor('slack').noun.one).toBe('workspace');
    expect(capabilitiesFor('something-new').defaultForReading).toBe(false);
  });
});

describe('setup time left and account errors (app text)', () => {
  it('hours, then minutes; nothing when finished or expired', () => {
    expect(
      setupTimeLeft(
        { setup: { state: 'pending', expiresAt: new Date(NOW + 5.5 * 3_600_000).toISOString() } },
        NOW,
      ),
    ).toBe('Finish within 5 hours');
    expect(
      setupTimeLeft(
        { setup: { state: 'pending', expiresAt: new Date(NOW + 61 * 60_000).toISOString() } },
        NOW,
      ),
    ).toBe('Finish within 1 hour');
    expect(
      setupTimeLeft(
        { setup: { state: 'pending', expiresAt: new Date(NOW + 40 * 60_000).toISOString() } },
        NOW,
      ),
    ).toBe('Finish within 40 minutes');
    expect(setupTimeLeft({ setup: { state: 'complete', expiresAt: null } }, NOW)).toBeNull();
    expect(setupTimeLeft(expired, NOW)).toBeNull();
  });
  it('refused sign-ins', () => {
    expect(accountErrorText('duplicate_account')).toMatch(/already connected/);
    expect(accountErrorText('account_mismatch')).toMatch(/different account/);
    expect(accountErrorText(null)).toBeNull();
  });
});

describe('googleSignInMode', () => {
  it("prefers the owner's choice, then the connection's custom client", () => {
    expect(googleSignInMode({ chosen: 'custom', managedAvailable: true })).toBe('custom');
    expect(googleSignInMode({ chosen: 'managed', saved: 'custom' })).toBe('managed');
    expect(googleSignInMode({ saved: 'custom', managedAvailable: true })).toBe('custom');
  });

  it('uses managed sign-in only when this PC can use it', () => {
    expect(googleSignInMode({ managedAvailable: true, defaultMode: 'managed' })).toBe('managed');
    expect(googleSignInMode({ managedAvailable: false, defaultMode: 'managed' })).toBe('custom');
    expect(googleSignInMode({ saved: 'managed', managedAvailable: false })).toBe('custom');
    expect(googleSignInMode({ saved: 'managed', managedAvailable: true })).toBe('managed');
  });

  it('keeps the provider default when the server does not say (older servers)', () => {
    expect(googleSignInMode({ defaultMode: 'managed' })).toBe('managed');
    expect(googleSignInMode({ defaultMode: 'custom' })).toBe('custom');
    expect(googleSignInMode({})).toBe('managed');
  });
});
