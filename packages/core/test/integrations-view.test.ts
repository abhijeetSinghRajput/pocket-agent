import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  IntegrationErrorCode,
  type IntegrationMirror,
  type IntegrationToolMirror,
} from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import {
  agentEnabled,
  agentsSummary,
  canSetPolicy,
  INTEGRATION_ERROR_CODES,
  integrationErrorMessage,
  integrationStatus,
  managedOnPc,
  newestRevision,
  policyChoices,
  remoteHost,
  remoteUrlProblem,
  toggleAgent,
  toolGroups,
} from '../src/integrations-view.js';
import type { SealGuardCode } from '../src/seal-guard.js';

const tool = (name: string, over: Partial<IntegrationToolMirror> = {}): IntegrationToolMirror => ({
  name,
  policy: 'ask',
  sensitive: false,
  readOnly: false,
  changed: false,
  ...over,
});

const integration = (over: Partial<IntegrationMirror> = {}): IntegrationMirror => ({
  id: 'github',
  name: 'GitHub',
  template: 'github',
  origin: 'phone',
  trust: 'trusted',
  enabled: true,
  transport: 'http',
  url: 'https://api.githubcopilot.com/mcp/',
  agents: 'all',
  auth: 'none',
  google: null,
  secrets: [{ name: 'Authorization', set: true }],
  status: { state: 'ready', error: null, protocolVersion: '2026-07-28', checkedAt: null },
  tools: [],
  ...over,
});

describe('error messages', () => {
  it('cover every code the PC can answer with (as the server maps them)', () => {
    // apps/api/src/integrations/service.ts PC_ERRORS: invalid → invalid_request, key_mismatch → key_changed
    const mapped = IntegrationErrorCode.options.map((c) =>
      c === 'invalid' ? 'invalid_request' : c === 'key_mismatch' ? 'key_changed' : c,
    );
    for (const c of mapped) expect(INTEGRATION_ERROR_CODES).toContain(c);
  });

  it('cover every error code the server sends for integrations', () => {
    const service = readFileSync(
      path.join(import.meta.dirname, '../../../apps/api/src/integrations/service.ts'),
      'utf8',
    );
    const routes = readFileSync(
      path.join(import.meta.dirname, '../../../apps/api/src/routes/integrations.ts'),
      'utf8',
    );
    const codes = new Set<string>();
    for (const m of service.matchAll(/new IntegrationError\(\s*\w+,\s*'([a-z_]+)'/g)) codes.add(m[1]!);
    for (const m of service.matchAll(/\[\d+, '([a-z_]+)'\]/g)) codes.add(m[1]!);
    for (const m of routes.matchAll(/error: '([a-z_]+)'/g)) codes.add(m[1]!);
    expect(codes.size).toBeGreaterThan(10);
    for (const c of codes) expect(INTEGRATION_ERROR_CODES, c).toContain(c);
  });

  it("cover every code of the phone's sealing checks", () => {
    const guard: SealGuardCode[] = [
      'random_failed',
      'self_test_failed',
      'no_key',
      'not_verified',
      'no_pin',
      'pin_unavailable',
      'key_changed',
      'key_invalid',
    ];
    for (const c of guard) expect(INTEGRATION_ERROR_CODES).toContain(c);
  });

  it('are sentences, and an unknown code never shows raw text', () => {
    for (const c of INTEGRATION_ERROR_CODES) expect(integrationErrorMessage(c)).toMatch(/^[A-Z].+[.\w`]$/);
    expect(integrationErrorMessage('something_new')).toBe(integrationErrorMessage('failed'));
    expect(integrationErrorMessage(null)).toBe(integrationErrorMessage('failed'));
    expect(integrationErrorMessage('constructor')).toBe(integrationErrorMessage('failed'));
  });
});

describe('tools', () => {
  it('a sensitive tool never offers Allow', () => {
    expect(policyChoices({ sensitive: true })).toEqual(['ask', 'off']);
    expect(canSetPolicy({ sensitive: true }, 'allow')).toBe(false);
    expect(canSetPolicy({ sensitive: true }, 'ask')).toBe(true);
    expect(policyChoices({ sensitive: false })).toEqual(['allow', 'ask', 'off']);
  });

  it('groups Allowed / Ask first / Off, changed tools first among Ask', () => {
    const g = toolGroups([
      tool('send_message', { sensitive: true }),
      tool('search', { policy: 'allow' }),
      tool('get', { policy: 'allow' }),
      tool('create_draft', { changed: true }),
      tool('trash', { policy: 'off', sensitive: true }),
    ]);
    expect(g.allow.map((t) => t.name)).toEqual(['get', 'search']);
    expect(g.ask.map((t) => t.name)).toEqual(['create_draft', 'send_message']);
    expect(g.off.map((t) => t.name)).toEqual(['trash']);
  });
});

describe('status', () => {
  it('reads each state', () => {
    expect(integrationStatus(integration()).label).toBe('Connected');
    expect(integrationStatus(integration({ enabled: false })).label).toBe('Off');
    expect(integrationStatus(integration({ secrets: [{ name: 'Authorization', set: false }] })).label).toBe(
      'Needs token',
    );
    expect(
      integrationStatus(integration({ auth: 'google', google: { signedIn: false, email: null } })).label,
    ).toBe('Needs sign-in');
    const err = integrationStatus(
      integration({ status: { state: 'error', error: 'HTTP 401', protocolVersion: null, checkedAt: null } }),
    );
    expect(err).toMatchObject({ label: 'Error', tone: 'danger', hint: 'HTTP 401' });
    expect(
      integrationStatus(
        integration({ status: { state: 'idle', error: null, protocolVersion: null, checkedAt: null } }),
      ).label,
    ).toBe('Not checked yet');
  });
  it('says Connected only for a live connection: known tools without one are Available', () => {
    const idle = { state: 'idle' as const, error: null, protocolVersion: null, checkedAt: null };
    const tool = {
      name: 'list_sites',
      policy: 'ask' as const,
      sensitive: false,
      readOnly: true,
      changed: false,
    };
    expect(integrationStatus(integration({ status: idle, tools: [tool] }))).toMatchObject({
      label: 'Available',
      tone: 'muted',
    });
    expect(integrationStatus(integration({ status: idle, tools: [], transport: 'stdio' })).label).toBe(
      'Starts when used',
    );
    expect(
      integrationStatus(integration({ status: { ...idle, state: 'connecting' }, tools: [tool] })).label,
    ).toBe('Connecting…');
  });
  it('uses what the PC found out about signing in (3.2.0+)', () => {
    const conn = (over: Record<string, unknown> = {}) => ({
      kind: 'oauth' as const,
      signIn: {
        method: 'device' as const,
        host: 'github.com',
        signedIn: false,
        account: null,
        scopes: ['repo'],
        pending: false,
      },
      signInUnavailable: null,
      failure: null,
      serverDocs: null,
      checkedAt: null,
      ...over,
    });
    const gh = (c: ReturnType<typeof conn>, set = false) =>
      integration({ secrets: [{ name: 'Authorization', set }], connection: c });
    expect(integrationStatus(gh(conn())).label).toBe('Needs sign-in');
    expect(integrationStatus(gh(conn({ signIn: { ...conn().signIn, pending: true } }))).label).toBe(
      'Waiting for sign-in',
    );
    expect(integrationStatus(gh(conn({ signIn: { ...conn().signIn, signedIn: true } }))).label).toBe(
      'Connected',
    );
    expect(integrationStatus(gh(conn({ failure: { kind: 'bad_format', scopes: [] } }), true))).toMatchObject({
      label: 'Key not accepted',
      tone: 'danger',
      hint: null,
    });
    expect(
      integrationStatus(gh(conn({ failure: { kind: 'insufficient_scope', scopes: ['repo'] } }))).label,
    ).toBe('Needs more access');
    // Refused access says what to do next (live test, M8.5): Google connections have no card to explain it.
    expect(integrationStatus(gh(conn({ failure: { kind: 'forbidden', scopes: [] } })))).toMatchObject({
      label: 'Access refused',
      hint: expect.stringContaining('Sign in again'),
    });
    const google = {
      ...gh(conn({ failure: { kind: 'forbidden', scopes: [] } })),
      auth: 'google' as const,
      google: { signedIn: true, email: null },
    };
    expect(integrationStatus(google).hint).toMatch(/API isn’t enabled.*Reconnect with Google/);
    expect(integrationStatus(gh(conn({ kind: 'manual', signIn: null })))).toMatchObject({
      label: 'Needs a key',
    });
    expect(integrationStatus(gh(conn(), true)).label).toBe('Connected');
    // Never signed in: the server turning the first check away (401) is not "key not accepted" (live, 2026-12-13).
    const refused = { failure: { kind: 'rejected' as const, scopes: [] } };
    expect(integrationStatus(gh(conn(refused))).label).toBe('Needs sign-in');
    expect(
      integrationStatus(gh(conn({ ...refused, signIn: { ...conn().signIn, pending: true } }))).label,
    ).toBe('Waiting for sign-in');
    // Signed in before, or a key set: the refusal is real.
    expect(
      integrationStatus(gh(conn({ ...refused, signIn: { ...conn().signIn, signedIn: true } }))).label,
    ).toBe('Sign in again');
    expect(integrationStatus(gh(conn(refused), true)).label).toBe('Key not accepted');
  });

  it('while the PC is offline, the last state is never shown as live', () => {
    expect(integrationStatus(integration(), { pcOnline: false })).toEqual({
      label: 'PC offline',
      tone: 'muted',
      hint: 'Last known: Connected',
    });
    expect(integrationStatus(integration(), { pcOnline: true }).label).toBe('Connected');
  });
  it('CLI-added integrations are managed on the PC', () => {
    expect(managedOnPc({ origin: 'cli' })).toBe(true);
    expect(managedOnPc({ origin: 'phone' })).toBe(false);
  });
});

describe('agents', () => {
  it('switching one off turns "all" into the list of the others', () => {
    const next = toggleAgent('all', 'codex', false);
    expect(next).toEqual(['claude-code', 'antigravity', 'opencode', 'copilot', 'cursor']);
    expect(agentEnabled(next, 'codex')).toBe(false);
    expect(agentEnabled(next, 'cursor')).toBe(true);
  });
  it('switching the last one on gives "all"', () => {
    expect(toggleAgent(['claude-code', 'antigravity', 'opencode', 'copilot', 'cursor'], 'codex', true)).toBe(
      'all',
    );
  });
  it('summaries', () => {
    expect(agentsSummary('all')).toBe('All agents');
    expect(agentsSummary([])).toBe('No agents');
    expect(agentsSummary(['cursor'])).toBe('Cursor CLI');
    expect(agentsSummary(['cursor', 'codex', 'copilot'])).toBe('3 agents');
  });
});

describe('remote server address', () => {
  it('accepts a public https address', () => {
    expect(remoteUrlProblem('https://mcp.deepwiki.com/mcp')).toBeNull();
    expect(remoteUrlProblem('  https://mcp.linear.app/mcp ')).toBeNull();
    expect(remoteUrlProblem('https://example.com:443/mcp')).toBeNull();
  });
  it('refuses http, other ports, credentials and empty input', () => {
    expect(remoteUrlProblem('')).toMatch(/Enter/);
    expect(remoteUrlProblem('http://example.com/mcp')).toMatch(/https/);
    expect(remoteUrlProblem('https://example.com:8443/mcp')).toMatch(/standard port/);
    expect(remoteUrlProblem('https://user:pw@example.com/mcp')).toMatch(/user name/);
    expect(remoteUrlProblem('example.com')).toMatch(/https/);
  });
  it('shows the host on the warning', () => {
    expect(remoteHost('https://mcp.deepwiki.com/mcp')).toBe('mcp.deepwiki.com');
  });
});

describe('revisions', () => {
  it('keeps the newest known', () => {
    expect(newestRevision(4, 7, undefined, null)).toBe(7);
    expect(newestRevision()).toBe(0);
  });
});

describe('custom server address while typing (live crash, 2026-12-11)', () => {
  it('every partial address gives a message or passes, never throws', () => {
    const text = 'https://mcp.example.com:443/mcp?x=1';
    for (let n = 0; n <= text.length; n++) expect(() => remoteUrlProblem(text.slice(0, n))).not.toThrow();
    for (const t of [
      'https://',
      'https:///',
      'https://:',
      'https://@',
      'https://[',
      'https://user:pw@',
      'https://%',
    ])
      expect(remoteUrlProblem(t), t).toEqual(expect.any(String));
    expect(remoteUrlProblem('https://mcp.example.com/mcp')).toBeNull();
    expect(remoteUrlProblem('https://user:pw@mcp.example.com/mcp')).toEqual(expect.any(String));
  });
});
