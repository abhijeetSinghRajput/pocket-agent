import { CatalogEntry, CatalogEntryV2 } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { authSummary, catalogV1, catalogV2 } from '../src/mcp-catalog.js';
import {
  ACTIVE_CONNECTORS,
  CONNECTOR_DEFINITIONS,
  connectorById,
  validateRegistry,
  type ConnectorDefinition,
} from '../src/mcp-registry.js';

/** The registry with planned Google Calendar switched on, as M8.2 will do (to test the release gate now). */
const withCalendar: ConnectorDefinition[] = CONNECTOR_DEFINITIONS.map((d) =>
  d.id === 'google-calendar' ? { ...d, release: 'active' as const } : d,
).filter((d) => d.release === 'active');

describe('catalog v1', () => {
  it('lists Gmail, GitHub, Filesystem and the custom remote server, in that order', () => {
    const c = catalogV1();
    expect(c.map((e) => e.template)).toEqual(['gmail', 'github', 'filesystem', 'remote']);
    for (const e of c) expect(CatalogEntry.safeParse(e).success, e.template).toBe(true);
  });

  it('never includes a catalog v2 connector, even when it is active', () => {
    expect(catalogV1(withCalendar).map((e) => e.template)).toEqual([
      'gmail',
      'github',
      'filesystem',
      'remote',
    ]);
  });
});

describe('catalog v2 and the release gate', () => {
  const v2 = (flag: boolean, bound: boolean, agentVersion = '3.6.0') =>
    catalogV2({
      defs: withCalendar,
      flags: { CATALOG_GOOGLE_CALENDAR: flag },
      boundCompletionRequired: bound,
      agentVersion,
    }).map((e) => e.template);

  it('lists a switched connector only with its switch on AND bound completion required', () => {
    expect(v2(false, false)).not.toContain('google_calendar');
    expect(v2(true, false)).not.toContain('google_calendar');
    expect(v2(false, true)).not.toContain('google_calendar');
    expect(v2(true, true)).toEqual(['gmail', 'google_calendar', 'github', 'filesystem', 'remote']);
  });

  it('never offers a connector to a PC too old to add it', () => {
    expect(v2(true, true, '3.5.7')).not.toContain('google_calendar');
    expect(v2(true, true, '3.6.1')).toContain('google_calendar');
  });

  it('describes sign-in as kinds only (no scopes, endpoints or secrets), and parses as v2', () => {
    const all = catalogV2({
      defs: withCalendar,
      flags: { CATALOG_GOOGLE_CALENDAR: true },
      boundCompletionRequired: true,
      agentVersion: '3.6.0',
    });
    for (const e of all) {
      expect(CatalogEntryV2.safeParse(e).success, e.template).toBe(true);
      for (const a of e.auth)
        for (const k of Object.keys(a)) expect(['kind', 'provider', 'unsupported']).toContain(k);
    }
    expect(all.find((e) => e.template === 'google_calendar')).toMatchObject({
      connector: 'google-calendar',
      auth: [
        { kind: 'managed', provider: 'google' },
        { kind: 'manual', unsupported: true },
      ],
    });
  });

  it('summarises every strategy kind', () => {
    expect(
      authSummary([
        { kind: 'none' },
        { kind: 'shared' },
        { kind: 'discover' },
        { kind: 'manual' },
        { kind: 'manual', unsupported: 'why' },
        { kind: 'managed', provider: 'google', scopes: { required: ['s'], note: 'n' } },
      ]),
    ).toEqual([
      { kind: 'none' },
      { kind: 'shared' },
      { kind: 'discover' },
      { kind: 'manual' },
      { kind: 'manual', unsupported: true },
      { kind: 'managed', provider: 'google' },
    ]);
  });
});

describe('listing and template validation', () => {
  const gmail = connectorById('gmail')!;
  const p = (over: Partial<ConnectorDefinition>) => validateRegistry([{ ...gmail, ...over }]).join('\n');

  it('accepts the shipped registry', () => {
    expect(validateRegistry()).toEqual([]);
    expect(ACTIVE_CONNECTORS.filter((d) => d.catalog).map((d) => d.id)).toEqual([
      'github',
      'gmail',
      'google-calendar',
      'google-search-console',
      'firebase',
      'filesystem',
    ]);
  });

  it('refuses inconsistent listings', () => {
    expect(p({ catalog: { ...gmail.catalog!, template: 'other' } })).toMatch(/not one of its templates/);
    expect(
      p({
        match: { ...gmail.match, templates: ['gmail', 'new_one'] },
        catalog: { ...gmail.catalog!, template: 'new_one' },
      }),
    ).toMatch(/catalog v1 can only list/);
    expect(p({ catalog: { ...gmail.catalog!, since: 2 } })).toMatch(/needs its server switch/);
    expect(p({ catalog: { ...gmail.catalog!, flag: 'lower' } })).toMatch(/UPPER_CASE/);
    expect(p({ catalog: { ...gmail.catalog!, agentVersion: '3.6' } })).toMatch(/x\.y\.z/);
    expect(p({ template: undefined })).toMatch(/needs the template the PC builds/);
  });

  it('refuses unsafe templates', () => {
    const t = gmail.template!;
    expect(
      p({ template: { ...t, transport: { type: 'http', url: 'http://gmailmcp.googleapis.com/mcp/v1' } } }),
    ).toMatch(/must be https/);
    expect(p({ template: { ...t, transport: { type: 'http', url: 'https://evil.example/mcp' } } })).toMatch(
      /on one of the connector’s hosts/,
    );
    expect(p({ template: { ...t, secrets: [{ name: 'X', target: 'env' }] } })).toMatch(/headers only/);
    expect(p({ template: { ...t, sensitive: ['a', 'a'] } })).toMatch(/sensitive tools must be unique/);
    const fs = connectorById('filesystem')!;
    expect(
      validateRegistry([
        {
          ...fs,
          template: {
            ...fs.template!,
            transport: { type: 'stdio', command: 'npx', package: 'pkg@latest', folders: true },
          },
        },
      ]).join('\n'),
    ).toMatch(/pinned to an exact version/);
    const notion = connectorById('notion')!;
    expect(
      validateRegistry([
        {
          ...notion,
          catalog: { ...gmail.catalog!, template: 'x_y' },
          match: { ...notion.match, templates: ['x_y'] },
          template: { ...t, transport: { type: 'http', url: 'https://mcp.notion.com/mcp' } },
        },
      ]).join('\n'),
    ).toMatch(/Google scopes need a managed Google strategy/);
  });

  it('refuses two connectors listing the same catalog template', () => {
    const github = connectorById('github')!;
    expect(
      validateRegistry([
        gmail,
        {
          ...github,
          match: { ...github.match, templates: ['github', 'gmail'] },
          catalog: { ...github.catalog!, template: 'gmail' },
        },
      ]).join('\n'),
    ).toMatch(/already listed by "gmail"/);
  });
});
