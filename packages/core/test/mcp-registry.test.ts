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
  CONNECTOR_DEFINITIONS,
  connectorById,
  validateRegistry,
  type ConnectorDefinition,
} from '../src/mcp-registry.js';

/**
 * Every lookup that existed before the registry (M8.1.1), recorded from the code at 03728cd
 * (test/fixtures/registry-baseline.json). The registry must reproduce them exactly.
 */
const baseline = JSON.parse(
  readFileSync(new URL('./fixtures/registry-baseline.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

const json = (v: unknown) => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as unknown));

function currentLookups() {
  const ids = [...CONNECTORS.map((c) => c.id), 'filesystem', 'remote:example.com', 'custom-x', 'unknown', ''];
  const templates = ['gmail', 'github', 'filesystem', 'remote', 'custom', 'google_calendar', ''];
  const urls = [
    ...CONNECTORS.flatMap((c) => c.hosts.map((h) => `https://${h}/mcp`)),
    'https://MCP.NOTION.COM./mcp',
    'http://mcp.notion.com/mcp',
    'https://mcp.notion.com:8443/mcp',
    'https://user:pw@mcp.notion.com/mcp',
    'https://evil.mcp.notion.com/mcp',
    'https://mcp.notion.com.evil.com/mcp',
    'https://calendarmcp.googleapis.com/mcp/v1',
    'not a url',
    null,
  ];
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
    connectorFor: [
      ...templates.map((t) => ({ in: { template: t }, out: connectorFor({ template: t })?.id ?? null })),
      ...urls.map((u) => ({ in: { url: u }, out: connectorFor({ url: u })?.id ?? null })),
      {
        in: { template: 'gmail', url: 'https://api.githubcopilot.com/' },
        out: connectorFor({ template: 'gmail', url: 'https://api.githubcopilot.com/' })?.id ?? null,
      },
    ],
    mcpHost: urls.map((u) => ({ in: u, out: mcpHost(u) })),
    providerOf: [
      { id: 'gmail', template: 'gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1' },
      { id: 'fs', template: 'filesystem', url: null },
      { id: 'n1', template: 'remote', url: 'https://mcp.notion.com/mcp' },
      { id: 'r1', template: 'remote', url: 'https://calendarmcp.googleapis.com/mcp/v1' },
      { id: 'my_tool', template: 'custom', url: null },
      { id: 'x', template: 'remote', url: 'https://a.example', provider: 'github' },
    ].map((m) => ({ in: m, out: providerOf(m) })),
  };
}

describe('MCP registry: the lookups derived from it are unchanged', () => {
  it('reproduces every pre-registry lookup exactly', () => {
    expect(currentLookups()).toEqual(baseline);
  });

  it.each(Object.keys(baseline))('%s is unchanged', (name) => {
    expect((currentLookups() as Record<string, unknown>)[name]).toEqual(baseline[name]);
  });

  it('keeps CONNECTORS in the same order with exactly the same fields', () => {
    expect(CONNECTORS.map((c) => c.id)).toEqual(
      (baseline['CONNECTORS'] as { id: string }[]).map((c) => c.id),
    );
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
