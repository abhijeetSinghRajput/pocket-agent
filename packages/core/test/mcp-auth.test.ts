import { readdirSync, readFileSync } from 'node:fs';
import { MANAGED_GOOGLE_SCOPES } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { connectorFor } from '../src/connectors.js';
import { capabilitiesFor, googleSignInMode, PROVIDER_CAPABILITIES } from '../src/integration-accounts.js';
import {
  authOptions,
  classifyChallenge,
  managedProviderForIssuer,
  nextAuthState,
  REDISCOVERY_INTERVAL_MS,
  resolveClientSource,
  stickyProbeKind,
  type AuthChallenge,
  type ChallengeState,
} from '../src/mcp-auth.js';
import {
  ACTIVE_CONNECTORS,
  CONNECTOR_DEFINITIONS,
  connectorById,
  managedScopes,
  validateManagedProviders,
  validateRegistry,
  type ConnectorDefinition,
  type ManagedStrategy,
  type ScopeSet,
} from '../src/mcp-registry.js';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;

const def = (id: string) => connectorById(id, { includePlanned: true })!;
const managedOf = (d: ConnectorDefinition) => d.auth.find((s): s is ManagedStrategy => s.kind === 'managed')!;

describe('registry auth strategies', () => {
  it('validates cleanly, including the managed providers', () => {
    expect(validateRegistry()).toEqual([]);
    expect(validateManagedProviders()).toEqual([]);
  });

  it('puts OAuth first and the key last for every connector that signs in, and `none` alone', () => {
    for (const d of CONNECTOR_DEFINITIONS) {
      const kinds = d.auth.map((s) => s.kind);
      if (kinds.includes('none')) {
        expect(kinds, d.id).toEqual(['none']);
        continue;
      }
      expect(kinds[kinds.length - 1], d.id).toBe('manual');
      expect(['managed', 'shared', 'discover'], d.id).toContain(kinds[0]);
    }
  });

  it('marks the key unsupported for Google services, with a reason', () => {
    for (const id of ['gmail', 'google-drive', 'google-calendar']) {
      const m = def(id).auth.find((s) => s.kind === 'manual');
      expect(m && m.kind === 'manual' && m.unsupported, id).toMatch(/expire every hour/);
    }
    const gh = def('github').auth.find((s) => s.kind === 'manual');
    expect(gh).toEqual({ kind: 'manual' });
  });

  it('keeps Gmail managed scopes exactly as the protocol constant', () => {
    expect(managedScopes(managedOf(def('gmail')))).toEqual(MANAGED_GOOGLE_SCOPES);
  });

  it('has Google Calendar active since M8.2, and keeps planned entries out of every lookup', () => {
    expect(def('google-calendar').release).toBe('active');
    expect(connectorById('google-calendar')?.id).toBe('google-calendar');
    expect(connectorFor({ url: 'https://calendarmcp.googleapis.com/mcp/v1' })?.id).toBe('google-calendar');
    expect(connectorFor({ template: 'google_calendar' })?.id).toBe('google-calendar');
    expect(PROVIDER_CAPABILITIES['google-calendar']?.identity).toBe('oidc');
    expect(capabilitiesFor('google-calendar').identity).toBe('oidc');
    // The planned mechanism itself: only active entries reach the lookups.
    expect(ACTIVE_CONNECTORS).toEqual(CONNECTOR_DEFINITIONS.filter((d) => d.release === 'active'));
  });

  it('asks Calendar scopes that cover every Calendar tool (Google’s own per-tool metadata)', () => {
    const g = fixture<{ tools: Record<string, { scopes_supported: string[] }> }>('google-calendar-auth.json');
    const required = managedOf(def('google-calendar')).scopes.required;
    expect(Object.keys(g.tools)).toHaveLength(9);
    for (const [tool, meta] of Object.entries(g.tools)) {
      expect(
        required.some((s) => meta.scopes_supported.includes(s)),
        `${tool} accepts one of ${required.join(', ')}`,
      ).toBe(true);
    }
    // And nothing broader than Google lists for the server.
    for (const s of required)
      expect(Object.values(g.tools).some((t) => t.scopes_supported.includes(s))).toBe(true);
  });

  it('refuses broken auth definitions', () => {
    const base: ConnectorDefinition = {
      id: 'x',
      kind: 'service',
      release: 'active',
      auth: [{ kind: 'discover' }, { kind: 'manual' }],
      name: 'X',
      website: 'https://x.example',
      brand: { icon: null, asset: null },
      match: { templates: [], hosts: ['mcp.x.example'] },
    };
    const p = (auth: ConnectorDefinition['auth'], over: Partial<ConnectorDefinition> = {}) =>
      validateRegistry([{ ...base, ...over, auth }]).join('\n');
    expect(p([])).toMatch(/at least one auth strategy/);
    expect(p([{ kind: 'manual' }, { kind: 'discover' }])).toMatch(/must come last/);
    expect(p([{ kind: 'none' }, { kind: 'manual' }])).toMatch(/only auth strategy/);
    expect(p([{ kind: 'discover' }, { kind: 'discover' }, { kind: 'manual' }])).toMatch(/appear once/);
    expect(p([{ kind: 'discover' }, { kind: 'manual', unsupported: ' ' }])).toMatch(/needs its reason/);
    expect(p([{ kind: 'shared' }, { kind: 'manual' }])).toMatch(/needs the connector’s sharedSignIn/);
    const managed = (required: string[], optional?: string[]): ConnectorDefinition['auth'] => [
      {
        kind: 'managed',
        provider: 'google',
        scopes: { required, ...(optional ? { optional } : {}), note: 'n' },
      },
      { kind: 'manual' },
    ];
    expect(p(managed([]))).toMatch(/needs its required scopes/);
    expect(p(managed(['a b']))).toMatch(/single RFC 6749 scope tokens/);
    expect(p(managed(['a'], ['a']))).toMatch(/never overlap/);
    expect(p(managed(['a']), { match: { templates: [], hosts: [] } })).toMatch(/exact host or template/);
    expect(
      p([{ kind: 'discover' }], { kind: 'local', website: null, match: { templates: [], hosts: [] } }),
    ).toMatch(/local program has no sign-in/);
    expect(
      validateManagedProviders({
        g: {
          ...{ id: 'google' as const },
          issuer: 'http://x',
          authorizationEndpoint: 'https://x',
          tokenEndpoint: 'https://x',
          revocationEndpoint: 'https://x',
          identity: 'oidc',
          baseScopes: [],
        },
      }).join('\n'),
    ).toMatch(/id must match|must be https/);
  });
});

describe('resolveClientSource', () => {
  const google = 'https://accounts.google.com/';
  it('uses Pocket Agent’s Google app only on the connector’s own host', () => {
    expect(
      resolveClientSource({
        serverUrl: 'https://gmailmcp.googleapis.com/mcp/v1',
        connector: def('gmail'),
        issuer: google,
        cimdEnabled: false,
      }),
    ).toEqual({ source: 'managed', provider: 'google' });
    // The Gmail definition handed in for a different host is ignored (host must match exactly).
    expect(
      resolveClientSource({
        serverUrl: 'https://evil.example/mcp',
        connector: def('gmail'),
        issuer: google,
        cimdEnabled: false,
      }),
    ).toEqual({ source: 'none', reason: 'provider_reserved' });
  });

  it('refuses a spoofed server that names Google as its sign-in, whatever else it offers', () => {
    for (const issuer of ['https://accounts.google.com', 'https://accounts.google.com/']) {
      expect(managedProviderForIssuer(issuer)).toBe('google');
      expect(
        resolveClientSource({
          serverUrl: 'https://calendar-mcp.attacker.example/mcp',
          connector: null,
          issuer,
          registrationEndpoint: 'https://accounts.google.com/register',
          cimdSupported: true,
          cimdEnabled: true,
        }),
      ).toEqual({ source: 'none', reason: 'provider_reserved' });
    }
  });

  it('uses the shared GitHub client only for GitHub’s own server and issuer', () => {
    const gh = {
      serverUrl: 'https://api.githubcopilot.com/mcp/',
      connector: def('github'),
      cimdEnabled: false,
    };
    expect(resolveClientSource({ ...gh, issuer: 'https://github.com/login/oauth' })).toEqual({
      source: 'shared',
    });
    expect(resolveClientSource({ ...gh, issuer: 'https://auth.other.example' })).toEqual({
      source: 'none',
      reason: 'no_client',
    });
  });

  it('prefers CIMD over DCR only when enabled, else DCR, else none', () => {
    const notion = {
      serverUrl: 'https://mcp.notion.com/mcp',
      connector: def('notion'),
      issuer: 'https://mcp.notion.com',
      registrationEndpoint: 'https://mcp.notion.com/register',
      cimdSupported: true,
    };
    expect(resolveClientSource({ ...notion, cimdEnabled: true })).toEqual({ source: 'cimd' });
    expect(resolveClientSource({ ...notion, cimdEnabled: false })).toEqual({ source: 'dcr' });
    expect(resolveClientSource({ ...notion, cimdEnabled: true, cimdSupported: false })).toEqual({
      source: 'dcr',
    });
    expect(
      resolveClientSource({ ...notion, cimdEnabled: false, registrationEndpoint: 'http://x/register' }),
    ).toEqual({
      source: 'none',
      reason: 'no_client',
    });
    expect(resolveClientSource({ ...notion, cimdEnabled: false, registrationEndpoint: null })).toEqual({
      source: 'none',
      reason: 'no_client',
    });
  });
});

describe('authOptions', () => {
  it('offers managed Google first, never a key, and nothing usable when managed is unavailable', () => {
    const gmail = def('gmail');
    const on = authOptions({ connector: gmail, managedAvailable: { google: true } });
    expect(on.options.map((o) => o.kind)).toEqual(['managed']);
    expect(on.unavailable).toBeNull();
    const off = authOptions({ connector: gmail, managedAvailable: { google: false } });
    expect(off.options).toEqual([]);
    expect(off.unavailable).toBe('managed_unavailable');
    // Older servers don't say: today's default (managed).
    expect(authOptions({ connector: gmail }).options.map((o) => o.kind)).toEqual(['managed']);
  });

  it('offers the developer’s own client only to a connection that already uses it', () => {
    const gmail = def('gmail');
    expect(
      authOptions({ connector: gmail, managedAvailable: { google: true }, savedMode: 'custom' }).options,
    ).toEqual([{ kind: 'custom', provider: 'google' }]);
    expect(
      authOptions({ connector: gmail, managedAvailable: { google: false }, chosenMode: 'custom' }).options,
    ).toEqual([{ kind: 'custom', provider: 'google' }]);
    expect(
      authOptions({ connector: gmail, managedAvailable: { google: false } }).options.some(
        (o) => o.kind === 'custom',
      ),
    ).toBe(false);
  });

  it('offers GitHub’s device sign-in first and the token second', () => {
    expect(authOptions({ connector: def('github') }).options).toEqual([
      { kind: 'shared', flow: 'device' },
      { kind: 'manual' },
    ]);
  });

  it('follows discovery for other servers: OAuth first, key last; nothing when no sign-in is needed', () => {
    const notion = def('notion');
    expect(
      authOptions({ connector: notion, discovered: { kind: 'oauth', signIn: { method: 'code' } } }).options,
    ).toEqual([{ kind: 'oauth', method: 'code' }, { kind: 'manual' }]);
    const noClient = authOptions({
      connector: null,
      discovered: { kind: 'oauth', signIn: null, signInUnavailable: 'cannot register' },
    });
    expect(noClient.options).toEqual([{ kind: 'manual' }]);
    expect(noClient.unavailable).toBe('no_client');
    expect(authOptions({ connector: null, discovered: { kind: 'manual' } }).options).toEqual([
      { kind: 'manual' },
    ]);
    expect(authOptions({ connector: null, discovered: { kind: 'none' } })).toEqual({
      options: [],
      unavailable: null,
    });
    const unknown = authOptions({ connector: null, discovered: { kind: 'unknown' } });
    expect(unknown).toEqual({ options: [{ kind: 'manual' }], unavailable: 'unknown' });
  });

  it('offers nothing for programs on the PC', () => {
    expect(authOptions({ connector: def('filesystem') })).toEqual({ options: [], unavailable: null });
  });

  it('never offers a key for Google Drive, and no sign-in until its scopes are reviewed', () => {
    const r = authOptions({ connector: def('google-drive'), discovered: { kind: 'oauth', signIn: null } });
    expect(r.options).toEqual([]);
    expect(r.unavailable).toBe('no_client');
  });
});

describe('googleSignInMode', () => {
  it('gives exactly the results recorded from the previous code (all 144 input combinations)', () => {
    const rows =
      fixture<{ input: Parameters<typeof googleSignInMode>[0]; out: string }[]>('google-sign-in-mode.json');
    expect(rows).toHaveLength(144);
    for (const r of rows) expect(googleSignInMode(r.input), JSON.stringify(r.input)).toBe(r.out);
  });
});

describe('classifyChallenge', () => {
  const server = 'https://calendarmcp.googleapis.com/mcp/v1';
  const google = fixture<{ toolCall401: { status: number; wwwAuthenticate: string; body: string } }>(
    'google-calendar-auth.json',
  ).toolCall401;

  it('recognises Google’s real 401 on a tool call, with its same-origin metadata', () => {
    const c = classifyChallenge({ ...google, requestKind: 'tools/call', serverUrl: server })!;
    expect(c).toMatchObject({
      status: 401,
      requestKind: 'tools/call',
      insufficientScope: false,
      metadataRejected: false,
    });
    expect(c.resourceMetadata).toBe(
      'https://calendarmcp.googleapis.com/.well-known/oauth-protected-resource/list_calendars',
    );
  });

  it.each(['initialize', 'tools/list', 'tools/call', 'stream', 'other'] as const)(
    'treats any 401 as a challenge, also at %s and without WWW-Authenticate',
    (requestKind) => {
      expect(classifyChallenge({ status: 401, requestKind, serverUrl: server })).toMatchObject({
        status: 401,
        failure: 'rejected',
        resourceMetadata: null,
      });
    },
  );

  it('treats a 403 with insufficient_scope as step-up and any other 403 as not a challenge', () => {
    const c = classifyChallenge({
      status: 403,
      wwwAuthenticate: 'Bearer error="insufficient_scope", scope="a b"',
      requestKind: 'tools/call',
      serverUrl: server,
    });
    expect(c).toMatchObject({ insufficientScope: true, scopes: ['a', 'b'] });
    expect(classifyChallenge({ status: 403, requestKind: 'tools/call', serverUrl: server })).toBeNull();
    expect(classifyChallenge({ status: 200, requestKind: 'initialize', serverUrl: server })).toBeNull();
    expect(classifyChallenge({ status: 500, requestKind: 'tools/call', serverUrl: server })).toBeNull();
  });

  it.each([
    'https://attacker.example/.well-known/oauth-protected-resource',
    'http://calendarmcp.googleapis.com/.well-known/oauth-protected-resource',
    'https://user:pw@calendarmcp.googleapis.com/x',
    'not a url',
  ])('ignores cross-origin or invalid metadata %s', (url) => {
    const c = classifyChallenge({
      status: 401,
      wwwAuthenticate: `Bearer resource_metadata="${url}"`,
      requestKind: 'tools/call',
      serverUrl: server,
    })!;
    expect(c.resourceMetadata).toBeNull();
    expect(c.metadataRejected).toBe(true);
  });
});

describe('nextAuthState', () => {
  const t0 = Date.parse('2026-12-10T10:00:00.000Z');
  const ch = (over: Partial<AuthChallenge> = {}): AuthChallenge => ({
    requestKind: 'tools/call',
    status: 401,
    failure: 'rejected',
    insufficientScope: false,
    scopes: [],
    resourceMetadata: null,
    metadataRejected: false,
    ...over,
  });
  const st = (over: Partial<ChallengeState> = {}): ChallengeState => ({
    credential: null,
    refreshed: false,
    authRequiredSeenAt: null,
    lastRediscoveryAt: null,
    ...over,
  });

  it('refreshes once, then asks to sign in again', () => {
    expect(nextAuthState(st({ credential: 'oauth' }), ch(), t0)).toMatchObject({
      action: 'refresh_then_retry',
      lifecycle: 'needs_auth',
    });
    expect(nextAuthState(st({ credential: 'oauth', refreshed: true }), ch(), t0)).toMatchObject({
      action: 'reauthorize',
      lifecycle: 'auth_expired',
    });
  });

  it('re-discovers when there are no credentials, and marks the server as requiring sign-in (sticky)', () => {
    const r = nextAuthState(st(), ch(), t0);
    expect(r).toMatchObject({ action: 'rediscover', lifecycle: 'needs_auth' });
    expect(r.authRequiredSeenAt).toBe(new Date(t0).toISOString());
    expect(r.lastRediscoveryAt).toBe(new Date(t0).toISOString());
    expect(stickyProbeKind('none', r.authRequiredSeenAt)).toBe('manual');
    expect(stickyProbeKind('oauth', r.authRequiredSeenAt)).toBe('oauth');
    expect(stickyProbeKind('none', null)).toBe('none');
  });

  it('re-discovers at most once per 10 minutes (a burst of 50 challenges gives 1)', () => {
    let s = st();
    let rediscoveries = 0;
    for (let i = 0; i < 50; i++) {
      const r = nextAuthState(s, ch(), t0 + i * 1000);
      if (r.action === 'rediscover') rediscoveries++;
      s = { ...s, authRequiredSeenAt: r.authRequiredSeenAt, lastRediscoveryAt: r.lastRediscoveryAt };
    }
    expect(rediscoveries).toBe(1);
    expect(nextAuthState(s, ch(), t0 + REDISCOVERY_INTERVAL_MS).action).toBe('rediscover');
  });

  it('keeps the first time a challenge was seen', () => {
    const first = new Date(t0 - 86_400_000).toISOString();
    expect(nextAuthState(st({ authRequiredSeenAt: first }), ch(), t0).authRequiredSeenAt).toBe(first);
  });

  it('reports a rejected key', () => {
    expect(nextAuthState(st({ credential: 'key' }), ch(), t0)).toMatchObject({ action: 'key_rejected' });
  });

  describe('step-up never trusts server-requested scopes', () => {
    const step = (scopes: string[], registryScopes?: ScopeSet) =>
      nextAuthState(
        st({ credential: 'oauth' }),
        ch({ status: 403, insufficientScope: true, scopes }),
        t0,
        registryScopes,
      );
    const calendar = () => managedOf(def('google-calendar')).scopes;
    const withOptional: ScopeSet = {
      required: ['https://example.test/read'],
      optional: ['https://example.test/write'],
      note: 'n',
    };

    it('refuses step-up for an unknown connector, whatever it asks for', () => {
      const r = step([
        'https://www.googleapis.com/auth/calendar',
        'https://mail.google.com/',
        'admin:org',
        'openid',
      ]);
      expect(r.action).toBe('step_up_refused');
      expect(r.lifecycle).toBe('insufficient_scope');
      expect(r.scopes).toEqual([]);
    });

    it('refuses step-up for a known connector whose strategy has no scope allowlist', () => {
      const notion = def('notion').auth.find((s) => s.kind === 'discover');
      expect(notion && notion.kind === 'discover' && notion.scopes).toBeFalsy();
      expect(step(['read_content', 'write_everything'], undefined)).toMatchObject({
        action: 'step_up_refused',
        scopes: [],
      });
    });

    it('keeps allowed requested scopes and drops disallowed ones for a known connector', () => {
      const r = step(
        ['https://example.test/write', 'https://example.test/admin', 'https://example.test/read'],
        withOptional,
      );
      expect(r.action).toBe('step_up');
      expect(r.scopes).toEqual(['https://example.test/read', 'https://example.test/write']);
      expect(r.scopes).not.toContain('https://example.test/admin');
    });

    it('always keeps the required scopes, even when the server asks for none or other ones', () => {
      expect(step([], calendar()).scopes).toEqual(calendar().required);
      expect(step(['https://www.googleapis.com/auth/calendar'], calendar()).scopes).toEqual(
        calendar().required,
      );
      expect(step(['https://example.test/write'], withOptional).scopes).toEqual([
        'https://example.test/read',
        'https://example.test/write',
      ]);
    });

    it('drops broader Google scopes for Calendar (only the reviewed ones)', () => {
      const r = step(
        ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/calendar.events'],
        calendar(),
      );
      expect(r.scopes).toEqual(calendar().required);
      expect(r.scopes).not.toContain('https://www.googleapis.com/auth/calendar');
    });

    it('lets no unapproved scope reach the result (every registry scope set, random requests)', () => {
      const sets: (ScopeSet | undefined)[] = [
        undefined,
        withOptional,
        ...CONNECTOR_DEFINITIONS.flatMap((d) =>
          d.auth.flatMap((s) =>
            s.kind === 'managed' ? [s.scopes] : s.kind === 'discover' && s.scopes ? [s.scopes] : [],
          ),
        ),
      ];
      const pool = [
        'https://www.googleapis.com/auth/calendar',
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        'https://www.googleapis.com/auth/gmail.modify',
        'https://mail.google.com/',
        'https://example.test/read',
        'https://example.test/write',
        'https://example.test/admin',
        'repo',
        'admin:org',
        'openid',
      ];
      let seed = 7;
      const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let i = 0; i < 500; i++) {
        const requested = pool.filter(() => rand() < 0.4);
        for (const set of sets) {
          const r = step(requested, set);
          const allowed = set ? [...set.required, ...(set.optional ?? [])] : [];
          for (const s of r.scopes ?? [])
            expect(allowed, `${s} from ${JSON.stringify(requested)}`).toContain(s);
          if (set) for (const s of set.required) expect(r.scopes).toContain(s);
          else expect(r.scopes).toEqual([]);
        }
      }
    });
  });

  it('treats metadata pointing elsewhere as needing sign-in, never as an open server', () => {
    const r = nextAuthState(st(), ch({ metadataRejected: true }), t0);
    expect(r.lifecycle).toBe('needs_auth');
    expect(stickyProbeKind('none', r.authRequiredSeenAt)).not.toBe('none');
  });
});

describe('platform independence', () => {
  it('uses no Node-only module in the shared sign-in code (it also runs in the app)', () => {
    const dir = new URL('../src/', import.meta.url);
    const files = readdirSync(dir).filter((f) =>
      [
        'mcp-registry.ts',
        'mcp-auth.ts',
        'connection-lifecycle.ts',
        'oauth-completion.ts',
        'mcp-host.ts',
      ].includes(f),
    );
    expect(files).toHaveLength(5);
    for (const f of files)
      expect(readFileSync(new URL(f, dir), 'utf8'), f).not.toMatch(/from 'node:|require\(/);
  });
});
