import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOG, connectorGate, integrationsView } from '../src/integrations/service.js';
import type { Device } from '../src/generated/prisma/client.js';

/**
 * M8.1.4: the catalog is built from the registry. Catalog v1, which every installed app parses with a fixed template
 * list, must stay byte-identical to the one recorded before the registry (test/fixtures/catalog-v1.json).
 */
const recorded = JSON.stringify(
  JSON.parse(readFileSync(new URL('./fixtures/catalog-v1.json', import.meta.url), 'utf8')),
);

const device = (over: Partial<Device> = {}) =>
  ({
    id: '0b8e1d2c-3a4f-4b5c-8d6e-7f8091a2b3c4',
    userId: 'u',
    name: 'PC',
    platform: 'windows',
    agentVersion: '3.6.0',
    revokedAt: null,
    integrations: { phoneChanges: true, integrations: [] },
    integrationsRevision: 1,
    integrationsUpdatedAt: null,
    integrationKey: null,
    integrationKeyVerifiedAt: null,
    ...over,
  }) as unknown as Device;

const on = { CATALOG_GOOGLE_CALENDAR: true };

describe('catalog v1 (every app)', () => {
  it('is byte-identical to the catalog before the registry', () => {
    expect(JSON.stringify(CATALOG)).toBe(recorded);
  });

  it('is what apps that do not ask for v2 receive, with no catalogVersion', () => {
    const view = integrationsView(device(), true);
    expect(JSON.stringify(view.catalog)).toBe(recorded);
    expect('catalogVersion' in view).toBe(false);
  });

  it('reports managed availability per provider alongside the existing flag', () => {
    const view = integrationsView(device(), true, { managedGoogleConfigured: true });
    expect(view.managedGoogle).toBe(true);
    expect(view.managed).toEqual({ google: true });
    expect(
      integrationsView(device({ platform: 'linux' }), true, { managedGoogleConfigured: true }).managed,
    ).toEqual({
      google: false,
    });
  });
});

describe('catalog v2 (apps that ask for it)', () => {
  const v2 = (flags: Record<string, boolean>, boundCompletionRequired: boolean, over: Partial<Device> = {}) =>
    integrationsView(device(over), true, { catalog: { version: 2, flags, boundCompletionRequired } });

  it('lists the same connectors as v1, with their registry connector and how they sign in', () => {
    const view = v2({}, false);
    expect(view).toMatchObject({ catalogVersion: 2 });
    expect(view.catalog.map((e) => e.template)).toEqual(['gmail', 'github', 'filesystem', 'remote']);
    expect(view.catalog[0]).toMatchObject({
      connector: 'gmail',
      auth: [
        { kind: 'managed', provider: 'google' },
        { kind: 'manual', unsupported: true },
      ],
    });
    expect(view.catalog[1]).toMatchObject({
      connector: 'github',
      auth: [{ kind: 'shared' }, { kind: 'manual' }],
    });
    expect(view.catalog[2]).toMatchObject({
      connector: 'filesystem',
      fromPhone: false,
      auth: [{ kind: 'none' }],
    });
    expect(view.catalog[3]).toMatchObject({
      connector: null,
      auth: [{ kind: 'discover' }, { kind: 'manual' }],
    });
  });

  it('lists Google Calendar only with its switch on, bound completion required and a 3.6.0+ PC', () => {
    const has = (flags: Record<string, boolean>, bound: boolean, over: Partial<Device> = {}) =>
      v2(flags, bound, over).catalog.some((e) => e.template === 'google_calendar');
    expect(has({}, false)).toBe(false);
    expect(has(on, false)).toBe(false);
    expect(has({}, true)).toBe(false);
    expect(has(on, true, { agentVersion: '3.5.7' })).toBe(false);
    expect(has(on, true)).toBe(true);
    expect(v2(on, true).catalog.map((e) => e.template)).toEqual([
      'gmail',
      'google_calendar',
      'github',
      'filesystem',
      'remote',
    ]);
    // Catalog v1 never changes, whatever the switches say.
    expect(JSON.stringify(integrationsView(device(), true).catalog)).toBe(recorded);
  });
});

describe('catalog v2: Google Search Console', () => {
  const v2 = (flags: Record<string, boolean>, agentVersion: string) =>
    integrationsView(device({ agentVersion }), true, {
      catalog: { version: 2, flags, boundCompletionRequired: true },
    }).catalog.map((e) => e.template);

  it('is listed only with its own switch on and a PC from 3.8.0', () => {
    expect(v2({}, '3.8.0')).not.toContain('google_search_console');
    expect(v2({ CATALOG_GOOGLE_SEARCH_CONSOLE: true }, '3.7.5')).not.toContain('google_search_console');
    expect(v2({ CATALOG_GOOGLE_SEARCH_CONSOLE: true }, '3.8.0')).toContain('google_search_console');
    // Calendar's switch doesn't list it.
    expect(v2({ CATALOG_GOOGLE_CALENDAR: true }, '3.8.0')).not.toContain('google_search_console');
  });
});

describe('connectorGate: a connector’s own minimum PC version', () => {
  const ctx = {
    env: {
      CATALOG_GOOGLE_SEARCH_CONSOLE: true,
      CATALOG_GOOGLE_CALENDAR: true,
      OAUTH_BOUND_COMPLETION_REQUIRED: true,
    },
  } as unknown as Parameters<typeof connectorGate>[0];

  it('refuses Search Console on a PC older than 3.8.0, and Calendar keeps 3.6.0', () => {
    expect(() => connectorGate(ctx, { agentVersion: '3.7.5' }, 'google-search-console')).toThrow(/3\.8\.0/);
    expect(connectorGate(ctx, { agentVersion: '3.8.0' }, 'google-search-console').id).toBe(
      'google-search-console',
    );
    expect(connectorGate(ctx, { agentVersion: '3.6.0' }, 'google-calendar').id).toBe('google-calendar');
  });
});
