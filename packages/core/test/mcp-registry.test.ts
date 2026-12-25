import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { credentialGuideFor, sharedSignInFor } from '../src/connection-guide.js';
import { CONNECTORS, connectorFor, mcpHost } from '../src/connectors.js';
import {
  capabilitiesFor,
  PROVIDER_CAPABILITIES,
  PROVIDER_READ_TOOLS,
  providerName,
  providerOf,
  REMOTE_PROVIDER,
  UNKNOWN_PROVIDER,
} from '../src/integration-accounts.js';
import {
  builtinFor,
  CONNECTOR_DEFINITIONS,
  connectorById,
  validateRegistry,
  type ConnectorDefinition,
} from '../src/mcp-registry.js';

/**
 * Every lookup that existed before the registry (M8.1.1), recorded from the code at 03728cd
 * (test/fixtures/registry-baseline.json), evaluated on the SAME recorded inputs. Since M8.2 the only allowed
 * differences are Google Calendar becoming active (`calendarDelta`): anything else is a regression.
 */
const baseline = JSON.parse(
  readFileSync(new URL('./fixtures/registry-baseline.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

const json = (v: unknown) => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as unknown));

type In = { in: unknown; out: unknown };
const inputsOf = (key: string) => (baseline[key] as In[]).map((x) => x.in);

/** The recorded lookups, recomputed now on the recorded inputs. */
function currentLookups() {
  const ids = Object.keys(baseline['capabilitiesFor'] as object);
  return {
    CONNECTORS: json(CONNECTORS),
    PROVIDER_CAPABILITIES: json(PROVIDER_CAPABILITIES),
    REMOTE_PROVIDER: json(REMOTE_PROVIDER),
    UNKNOWN_PROVIDER: json(UNKNOWN_PROVIDER),
    PROVIDER_READ_TOOLS: json(PROVIDER_READ_TOOLS),
    capabilitiesFor: Object.fromEntries(ids.map((i) => [i, json(capabilitiesFor(i))])),
    sharedSignInFor: Object.fromEntries(ids.map((i) => [i, json(sharedSignInFor(i))])),
    credentialGuideFor: Object.fromEntries(ids.map((i) => [i, json(credentialGuideFor(i))])),
    providerName: Object.fromEntries(ids.map((i) => [i, providerName(i, 'fallback')])),
    connectorFor: (inputsOf('connectorFor') as { template?: string; url?: string | null }[]).map((i) => ({
      in: i,
      out: connectorFor(i)?.id ?? null,
    })),
    mcpHost: (inputsOf('mcpHost') as (string | null)[]).map((u) => ({ in: u, out: mcpHost(u) })),
    providerOf: (inputsOf('providerOf') as Parameters<typeof providerOf>[0][]).map((m) => ({
      in: m,
      out: providerOf(m),
    })),
  };
}

const CALENDAR_URL = 'https://calendarmcp.googleapis.com/mcp/v1';

/** The baseline with exactly the M8.2 change applied: Google Calendar is an active connector. */
function calendarDelta(): Record<string, unknown> {
  const e = structuredClone(baseline) as Record<string, unknown> & {
    CONNECTORS: unknown[];
    PROVIDER_CAPABILITIES: Record<string, unknown>;
    PROVIDER_READ_TOOLS: Record<string, unknown>;
    connectorFor: { in: { template?: string; url?: string | null }; out: string | null }[];
    providerOf: {
      in: { id: string; template: string; url: string | null; provider?: string };
      out: string;
    }[];
  };
  e.CONNECTORS.push(json(CONNECTORS.find((c) => c.id === 'google-calendar')));
  e.PROVIDER_CAPABILITIES['google-calendar'] = json(PROVIDER_CAPABILITIES['google-calendar']);
  e.PROVIDER_READ_TOOLS['google-calendar'] = [
    'list_calendars',
    'list_events',
    'get_event',
    'search_events',
    'suggest_time',
  ];
  for (const x of e.connectorFor) {
    if (x.in.template === 'google_calendar' || (!x.in.template && x.in.url === CALENDAR_URL)) {
      x.out = 'google-calendar';
    }
  }
  // A record with no stored provider (only possible before Milestone 7) is now grouped as Google Calendar.
  // Stored providers always win: an existing connection keeps "remote:calendarmcp.googleapis.com".
  for (const x of e.providerOf) if (!x.in.provider && x.in.url === CALENDAR_URL) x.out = 'google-calendar';
  // Google Search Console (built into the PC agent): a new connector, appended; no recorded input changes.
  e.CONNECTORS.push(json(CONNECTORS.find((c) => c.id === 'google-search-console')));
  e.PROVIDER_CAPABILITIES['google-search-console'] = json(PROVIDER_CAPABILITIES['google-search-console']);
  e.PROVIDER_READ_TOOLS['google-search-console'] = [
    'list_sites',
    'get_site',
    'list_sitemaps',
    'get_sitemap',
    'query_search_analytics',
    'inspect_url',
  ];
  // Firebase Firestore (Google's Firestore MCP server, signed in like Calendar): appended; no recorded input changes.
  e.CONNECTORS.push(json(CONNECTORS.find((c) => c.id === 'firebase')));
  e.PROVIDER_CAPABILITIES['firebase'] = json(PROVIDER_CAPABILITIES['firebase']);
  e.PROVIDER_READ_TOOLS['firebase'] = [
    'get_document',
    'list_documents',
    'list_collections',
    'get_database',
    'list_databases',
    'get_index',
    'list_indexes',
    'get_backup',
    'list_backups',
    'get_backup_schedule',
    'list_backup_schedules',
  ];
  return e;
}

describe('MCP registry: the lookups derived from it change only by Google Calendar', () => {
  it('reproduces every pre-registry lookup, plus exactly the Google Calendar entries', () => {
    expect(currentLookups()).toEqual(calendarDelta());
  });

  it.each(Object.keys(baseline))('%s differs from the baseline only by Google Calendar', (name) => {
    expect((currentLookups() as Record<string, unknown>)[name]).toEqual(calendarDelta()[name]);
  });

  it('describes Google Calendar exactly', () => {
    const c = CONNECTORS.find((x) => x.id === 'google-calendar')!;
    expect(c).toMatchObject({
      name: 'Google Calendar',
      templates: ['google_calendar'],
      hosts: ['calendarmcp.googleapis.com'],
      website: 'https://calendar.google.com',
    });
    expect(c.icon?.paths).toHaveLength(9);
    expect(c.asset?.source).toBe('https://commons.wikimedia.org/wiki/File:Google_Calendar_icon_(2020).svg');
    expect(capabilitiesFor('google-calendar')).toMatchObject({ identity: 'oidc', multiple: true });
    expect(sharedSignInFor('google-calendar')).toBeNull();
    expect(credentialGuideFor('google-calendar')).toBeNull();
    expect(providerName('google-calendar', 'x')).toBe('Google Calendar');
  });

  it('keeps an existing connection’s stored provider (no automatic regrouping)', () => {
    expect(
      providerOf({
        id: 'google_calendar',
        template: 'remote',
        url: CALENDAR_URL,
        provider: 'remote:calendarmcp.googleapis.com',
      }),
    ).toBe('remote:calendarmcp.googleapis.com');
  });

  it('keeps the earlier CONNECTORS order and fields, with Google Calendar appended', () => {
    expect(CONNECTORS.map((c) => c.id)).toEqual([
      ...(baseline['CONNECTORS'] as { id: string }[]).map((c) => c.id),
      'google-calendar',
      'google-search-console',
      'firebase',
    ]);
    for (const c of CONNECTORS) {
      expect(Object.keys(c).sort()).toEqual(['asset', 'hosts', 'icon', 'id', 'name', 'templates', 'website']);
    }
  });
});

describe('MCP registry: contents', () => {
  it('has no problems', () => {
    expect(validateRegistry()).toEqual([]);
  });

  it('holds every service and Filesystem as a local program, never matched by host or template lookups', () => {
    expect(CONNECTOR_DEFINITIONS.map((d) => d.id)).toEqual([
      'github',
      'gmail',
      'google-drive',
      'notion',
      'linear',
      'discord',
      'slack',
      'deepwiki',
      'google-calendar',
      'google-search-console',
      'firebase',
      'filesystem',
    ]);
    expect(connectorById('filesystem')?.kind).toBe('local');
    expect(connectorById('filesystem')?.match.hosts).toEqual([]);
    expect(CONNECTORS.some((c) => c.id === 'filesystem')).toBe(false);
    expect(connectorFor({ template: 'filesystem' })).toBeNull();
    expect(connectorById('nope')).toBeNull();
    expect(connectorById(null)).toBeNull();
  });

  it('never lists a server-supplied or lookalike host', () => {
    for (const url of [
      'https://evil.mcp.notion.com/mcp',
      'https://mcp.notion.com.evil.com/mcp',
      'http://mcp.notion.com/mcp',
      'https://gmailmcp.googleapis.com:444/mcp/v1',
    ]) {
      expect(connectorFor({ url })).toBeNull();
    }
  });
});

describe('MCP registry: validation', () => {
  const base = (over: Partial<ConnectorDefinition> = {}): ConnectorDefinition => ({
    id: 'example',
    kind: 'service',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    name: 'Example',
    website: 'https://example.com',
    brand: { icon: null, asset: null },
    match: { templates: [], hosts: ['mcp.example.com'] },
    ...over,
  });
  const problems = (defs: ConnectorDefinition[]) => validateRegistry(defs).join('\n');

  it('accepts a well-formed entry', () => {
    expect(validateRegistry([base()])).toEqual([]);
  });

  it('refuses duplicate ids, templates and hosts across connectors', () => {
    expect(problems([base(), base()])).toMatch(/duplicate id/);
    expect(
      problems([
        base({ match: { templates: ['tpl'], hosts: [] } }),
        base({ id: 'other', match: { templates: ['tpl'], hosts: [] } }),
      ]),
    ).toMatch(/template "tpl" already belongs to "example"/);
    expect(problems([base(), base({ id: 'other' })])).toMatch(
      /host "mcp.example.com" already belongs to "example"/,
    );
  });

  it.each([
    'MCP.example.com',
    'mcp.example.com:8443',
    'mcp.example.com.',
    '*.example.com',
    'https://mcp.example.com',
  ])('refuses the inexact host %s', (host) => {
    expect(problems([base({ match: { templates: [], hosts: [host] } })])).toMatch(/exact lower-case host/);
  });

  it('refuses bad ids, templates, links and local programs with hosts', () => {
    expect(problems([base({ id: 'Bad_Id' })])).toMatch(/id must be/);
    expect(problems([base({ match: { templates: ['Bad-Template'], hosts: [] } })])).toMatch(
      /invalid template/,
    );
    expect(problems([base({ website: 'http://example.com' })])).toMatch(/website must be https/);
    expect(problems([base({ website: null })])).toMatch(/a service needs its website/);
    expect(problems([base({ kind: 'local', website: null })])).toMatch(/a local program has no hosts/);
    expect(problems([base({ name: ' ' })])).toMatch(/empty name/);
  });

  it('refuses an icon without its recorded asset, and non-https assets', () => {
    const icon = { viewBox: '0 0 24 24', paths: [{ d: 'M0 0', fill: '#000000' }] };
    expect(problems([base({ brand: { icon, asset: null } })])).toMatch(/icon needs its recorded asset/);
    expect(
      problems([
        base({ brand: { icon, asset: { source: 'http://x.example', terms: null, checked: '2026-12-10' } } }),
      ]),
    ).toMatch(/asset source must be https/);
  });

  it('refuses incomplete or non-https shared sign-ins and guides', () => {
    const signIn = sharedSignInFor('github')!;
    expect(problems([base({ sharedSignIn: { ...signIn, verificationHosts: [] } })])).toMatch(
      /verification hosts/,
    );
    expect(problems([base({ sharedSignIn: { ...signIn, deviceEndpoint: undefined } })])).toMatch(
      /client id and endpoints/,
    );
    expect(
      problems([
        base({ sharedSignIn: { ...signIn, tokenEndpoint: 'http://github.com/login/oauth/access_token' } }),
      ]),
    ).toMatch(/must be https/);
    const guide = credentialGuideFor('github')!;
    expect(
      problems([
        base({ credentialGuide: { ...guide, where: { ...guide.where, url: 'http://github.com/x' } } }),
      ]),
    ).toMatch(/credential guide link must be https/);
  });

  it('refuses duplicate read tools', () => {
    expect(problems([base({ tools: { read: ['a', 'a'] } })])).toMatch(/read tools must be unique/);
  });
});

describe('MCP registry: Google Search Console (built into the PC agent)', () => {
  const URL_ = 'https://searchconsole.googleapis.com/';

  it('signs in with Pocket Agent’s Google app for the full Search Console scope only', () => {
    const d = connectorById('google-search-console')!;
    const managed = d.auth.find((s) => s.kind === 'managed');
    expect(managed).toMatchObject({
      provider: 'google',
      scopes: { required: ['https://www.googleapis.com/auth/webmasters'] },
    });
    expect(d.template?.google?.scopes).toEqual(['https://www.googleapis.com/auth/webmasters']);
    expect(d.catalog).toMatchObject({
      since: 2,
      flag: 'CATALOG_GOOGLE_SEARCH_CONSOLE',
      agentVersion: '3.8.0',
    });
  });

  it('runs the built-in server only for its own template on its own host', () => {
    expect(builtinFor({ template: 'google_search_console', url: URL_ })).toEqual({
      id: 'google-search-console',
      sensitive: ['add_site', 'delete_site', 'submit_sitemap', 'delete_sitemap'],
    });
    expect(builtinFor({ template: 'google_search_console', url: 'https://evil.example/' })).toBeNull();
    expect(builtinFor({ template: 'remote', url: URL_ })).toBeNull();
    expect(builtinFor({ template: 'gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' })).toBeNull();
    expect(builtinFor({ template: null, url: URL_ })).toBeNull();
  });

  it('groups a custom server on the Search Console host as this connector', () => {
    expect(connectorFor({ template: 'remote', url: 'https://searchconsole.googleapis.com/mcp' })?.id).toBe(
      'google-search-console',
    );
  });
});
