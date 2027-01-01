import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { describe, expect, it, vi } from 'vitest';
import {
  ConnectorDetail,
  ConnectorDirectoryResponse,
  type DirectoryEntry,
  type IntegrationMirror,
} from '@pocket-agent/protocol';
import { loadEnv } from '../src/env.js';
import { sha256 } from '../src/lib/crypto.js';
import {
  cleanHttps,
  cleanText,
  connectorDetail,
  connectorDetailFor,
  connectorDirectory,
  curatedDirectory,
  curatedEntries,
  decodeCursor,
  encodeCursor,
  FOLD_HOSTS,
  hasCredentialParam,
  listingById,
  listingForUrl,
  normalize,
  safeMarkdown,
} from '../src/integrations/mcp-directory.js';
import { connectorIcon, mcpHost } from '@pocket-agent/core';
import { registryIcon, registryIconPath } from '../src/integrations/connector-identities.js';
import { integrationRoutes } from '../src/routes/integrations.js';
import type { NotifyServices } from '../src/notifications/service.js';

/**
 * Milestones 9.2 and 9.3: the connector directory. Verified connectors first, then the hand-picked community list
 * (assets/connector-directory.json) with categories and fuzzy search.
 */

vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/notifications/service.js', () => ({ notify: vi.fn(async () => undefined) }));

function ctxWith(over: Record<string, string> = {}) {
  return {
    env: loadEnv({
      DATABASE_URL: 'mongodb://test:test@localhost/test',
      REDIS_URL: 'redis://localhost',
      WEB_ORIGINS: 'https://app.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      ...over,
    }),
  };
}
const PC = { agentVersion: '3.7.0', platform: 'windows' as const };
const q = (over: Record<string, unknown> = {}) => ({ deviceId: randomUUID(), limit: 20, ...over });
const ids = (items: DirectoryEntry[]) => items.map((e) => e.id);
const titles = (items: DirectoryEntry[]) => items.map((e) => e.title);

describe('external text and links are cleaned', () => {
  it('links: public https only, standard port, no credentials, no literal IPs or localhost', () => {
    expect(cleanHttps('https://example.com/a')).toBe('https://example.com/a');
    for (const bad of [
      'http://example.com',
      'https://user:pw@example.com',
      'https://example.com:8443/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://localhost/',
      'https://intranet/',
      'javascript:alert(1)',
      'https://exa mple.com',
      `https://example.com/${'a'.repeat(300)}`,
    ])
      expect(cleanHttps(bad), bad).toBeUndefined();
    expect(cleanText('  a\u0007b\u202e c\n\n', 10)).toBe('a b c');
  });
});

describe('the hand-picked list', () => {
  const { list, groups } = curatedDirectory();

  it('every entry is a valid community entry: an untrusted Streamable HTTP remote at a public https address', () => {
    expect(list.length).toBeGreaterThan(500);
    for (const { entry } of list) {
      expect(entry).toMatchObject({ source: 'community', remote: { transport: 'streamable-http' } });
      expect(cleanHttps(entry.remote!.url)).toBe(entry.remote!.url);
      expect(['connect', 'needs_key']).toContain(entry.access);
      expect(entry.access === 'needs_key').toBe(entry.signIn === 'api_key');
      expect(entry.title).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
    expect(new Set(ids(list.map((c) => c.entry))).size).toBe(list.length);
  });

  it('never lists an address with a key or token in its query string', () => {
    for (const { entry } of list) expect(hasCredentialParam(entry.remote!.url), entry.id).toBe(false);
    expect(hasCredentialParam('https://mcp.example.com/mcp?tracker=zpka_x')).toBe(true);
    expect(hasCredentialParam('https://mcp.example.com/mcp?api_key=x')).toBe(true);
    expect(hasCredentialParam('https://mcp.example.com/mcp?client=claude&toolsets=all')).toBe(false);
  });

  it('leaves out copies of verified connectors’ own servers', () => {
    for (const { entry } of list) expect(FOLD_HOSTS.has(mcpHost(entry.remote!.url)!)).toBe(false);
    // GitHub has a verified entry; its community copy is folded into it.
    expect(FOLD_HOSTS.has('api.githubcopilot.com')).toBe(true);
  });

  it('keeps services the registry only names (no verified entry), such as Notion and Linear', () => {
    const hosts = list.map(({ entry }) => mcpHost(entry.remote!.url));
    expect(hosts).toContain('mcp.notion.com');
    expect(hosts).toContain('mcp.linear.app');
  });

  it('groups list only categories that hold entries, with their counts', () => {
    expect(groups.map((g) => g.name)).toEqual(['Topic', 'Department', 'Industry', 'Everyday life']);
    for (const g of groups)
      for (const cat of g.categories) {
        expect(cat.count).toBeGreaterThan(0);
        expect(cat.count).toBe(list.filter((c) => c.categories.has(cat.id)).length);
      }
  });

  // Firebase Firestore has been a verified connector since 68890487 (PC agent 3.15.9, written hours after this
  // test): Browse lists it from Pocket Agent's registry, first, and folds its community copy into it, as GitHub's.
  it.each(['firebase', 'firestore'])('finds Firebase Firestore by %s', async (term) => {
    const r = (await connectorDirectory(ctxWith() as never, { ...PC, agentVersion: '3.15.9' }, q({ search: term })))!;
    expect(r.items[0]).toMatchObject({
      id: 'pa:firebase',
      source: 'verified',
      title: 'Firebase Firestore',
      connector: 'firebase',
      template: 'firebase_firestore',
    });
    expect(FOLD_HOSTS.has('firestore.googleapis.com')).toBe(true);
    expect(ids(r.items)).not.toContain('mcp:firebase');
    expect(ids(curatedEntries(term))).not.toContain('mcp:firebase');
  });

  it('without a search: "Most used first", the list’s own order', () => {
    expect(titles(curatedEntries('').slice(0, 3))).toEqual(['Notion', 'Atlassian', 'Supabase']);
    // GitHub is a verified connector (listed first, from the catalog): its copy on the list is left out.
    expect(curatedEntries('').map((e) => e.id)).not.toContain('mcp:github');
  });

  it('search is fuzzy: typos still find the service, best match first', () => {
    expect(titles(curatedEntries('atlasian'))[0]).toBe('Atlassian');
    expect(titles(curatedEntries('strpe'))[0]).toBe('Stripe');
    expect(titles(curatedEntries('sentyr'))[0]).toBe('Sentry');
    expect(titles(curatedEntries('Granola'))[0]).toBe('Granola');
    expect(curatedEntries('xyzqwv')).toEqual([]);
  });

  it('short words match the start of a word only ("ai" is not found inside "email")', () => {
    for (const e of curatedEntries('ai'))
      expect(` ${normalize(`${e.title} ${e.description} ${e.publisher}`)}`).toContain(' ai');
  });

  it('a category keeps only its entries, and combines with search', () => {
    const databases = curatedEntries('', 'topic/databases');
    expect(databases.length).toBeGreaterThan(0);
    for (const e of databases) expect(e.categories).toContain('topic/databases');
    expect(titles(curatedEntries('supabse', 'topic/databases'))[0]).toBe('Supabase');
  });

  it('resolves logos for original connectors even when excluded from Browse', () => {
    expect(list.some(({ entry }) => entry.id === 'mcp:figma')).toBe(false);
    expect(registryIcon({ url: 'https://mcp.figma.com/mcp' })).toBe('figma');
    expect(registryIcon({ host: 'mcp.figma.com' })).toBe('figma');
    expect(registryIcon({ url: 'https://api.ahrefs.com/mcp/mcp', name: 'Renamed connection' })).toBe(
      'ahrefs',
    );
    expect(registryIcon({ url: 'https://example.com/mcp', name: 'Ahrefs' })).toBeUndefined();
    expect(registryIcon({ connectorId: 'plugin_012BPvE1mrmpJm1fTDFU7avL' })).toBe('ahrefs');
    expect(registryIcon({ name: ' AHREFS ' })).toBe('ahrefs');
    expect(registryIcon({ packageId: '@wonderwhy-er/desktop-commander@latest' })).toBe('desktop-commander');
    expect(registryIcon({ provider: 'wonderwhy-er/desktopcommandermcp' })).toBe('desktop-commander');
    expect(registryIconPath('figma')?.pathname).toMatch(/connector-icons\/figma\.png$/);
    for (const bad of ['../package', 'not-on-the-list-x', 'A', '', 'a/b']) {
      expect(registryIconPath(bad)).toBeNull();
    }
  });
});

describe('cursors', () => {
  it('round-trip for the same search and category; refuse another search or category, tampering and garbage', () => {
    const c = encodeCursor(20, 'mail', 'topic/code');
    expect(decodeCursor(c, 'mail', 'topic/code')).toBe(20);
    expect(decodeCursor(c, 'other', 'topic/code')).toBeNull();
    expect(decodeCursor(c, 'mail')).toBeNull();
    expect(decodeCursor(`d1.${Buffer.from('{"o":-1,"s":"","c":""}').toString('base64url')}`, '')).toBeNull();
    expect(decodeCursor('c1.e30', '')).toBeNull();
    expect(decodeCursor('garbage', '')).toBeNull();
  });
});

describe('connectorDirectory', () => {
  it('first page: verified first (switch-gated), then community, with the category groups', async () => {
    const r = (await connectorDirectory(ctxWith() as never, PC, q({ limit: 8 })))!;
    expect(ConnectorDirectoryResponse.parse(r)).toBeTruthy();
    const verified = r.items.filter((e) => e.source === 'verified');
    // Offered from the phone first, then held back by a switch (set up on the PC).
    expect(ids(verified).slice(0, 3)).toEqual(['pa:gmail', 'pa:github', 'pa:filesystem']);
    expect(r.items.find((e) => e.id === 'pa:google-calendar')).toMatchObject({ access: 'pc_only' });
    expect(r.items.findIndex((e) => e.source === 'community')).toBe(verified.length);
    expect(r.items.filter((e) => e.source === 'community')).toHaveLength(8);
    expect(r.groups?.length).toBe(4);
    expect(r.community).toBe('ok');
    expect(decodeCursor(r.nextCursor!, '')).toBe(8);
  });

  it('next pages: community only, no groups, until the end', async () => {
    const ctx = ctxWith();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = (await connectorDirectory(
        ctx as never,
        PC,
        q({ limit: 50, ...(cursor ? { cursor } : {}) }),
      ))!;
      if (cursor) {
        expect(r.groups).toBeUndefined();
        expect(r.items.every((e) => e.source === 'community')).toBe(true);
      }
      seen.push(...ids(r.items.filter((e) => e.source === 'community')));
      cursor = r.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 100);
    expect(cursor).toBeUndefined();
    expect(new Set(seen).size).toBe(curatedDirectory().list.length);
  });

  it('in a category: no verified entries (they have no category)', async () => {
    const r = (await connectorDirectory(ctxWith() as never, PC, q({ category: 'topic/databases' })))!;
    expect(r.items.every((e) => e.source === 'community' && e.categories?.includes('topic/databases'))).toBe(
      true,
    );
  });

  it('search filters verified entries and the community list', async () => {
    const r = (await connectorDirectory(ctxWith() as never, PC, q({ search: 'gmail' })))!;
    expect(ids(r.items)[0]).toBe('pa:gmail');
    expect(ids(r.items)).not.toContain('pa:github');
  });

  it('CONNECTOR_DIRECTORY=off: verified only', async () => {
    const r = (await connectorDirectory(ctxWith({ CONNECTOR_DIRECTORY: 'off' }) as never, PC, q()))!;
    expect(r.community).toBe('off');
    expect(r.items.every((e) => e.source === 'verified')).toBe(true);
  });

  it('Google Calendar: added from the phone only with both switches on and a 3.6.0+ PC, else set up on the PC', async () => {
    const on = { OAUTH_BOUND_COMPLETION_REQUIRED: 'true', CATALOG_GOOGLE_CALENDAR: 'true' };
    const calendar = async (env: Record<string, string>, agentVersion: string) =>
      (await connectorDirectory(ctxWith(env) as never, { ...PC, agentVersion }, q()))!.items.find(
        (e) => e.id === 'pa:google-calendar',
      );
    expect((await calendar(on, '3.7.0'))?.access).not.toBe('pc_only');
    for (const held of [
      await calendar(on, '3.5.7'),
      await calendar({ ...on, OAUTH_BOUND_COMPLETION_REQUIRED: 'false' }, '3.7.0'),
    ])
      expect(held).toMatchObject({
        source: 'verified',
        access: 'pc_only',
        template: 'google_calendar',
        pc: { command: 'pocket-agent mcp add-template google_calendar' },
      });
  });

  it('refuses a cursor from another search or category (no silent restart)', async () => {
    const ctx = ctxWith() as never;
    expect(await connectorDirectory(ctx, PC, q({ cursor: encodeCursor(20, 'x') }))).toBeNull();
    expect(await connectorDirectory(ctx, PC, q({ cursor: encodeCursor(20, '', 'topic/code') }))).toBeNull();
  });
});

// ---------------------------------------------------------------- the route

async function route(integrations: IntegrationMirror[] = [], env: Record<string, string> = {}) {
  const userId = randomUUID();
  const deviceId = randomUUID();
  const device = {
    id: deviceId,
    userId,
    name: 'PC',
    platform: 'windows',
    agentVersion: '3.7.0',
    revokedAt: null,
    integrations: { phoneChanges: true, integrations },
  };
  const ctx = {
    ...ctxWith(env),
    redis: { get: async () => null, set: async () => 'OK', incr: async () => 1, expire: async () => 1 },
    now: () => new Date(),
    prisma: {
      authSession: {
        findUnique: async ({ where }: { where: { tokenHash: string } }) =>
          where.tokenHash === sha256('owner-session-token-0001')
            ? {
                id: randomUUID(),
                revokedAt: null,
                expiresAt: new Date(Date.now() + 3600_000),
                user: {
                  id: userId,
                  name: 'U',
                  email: 'u@example.com',
                  createdAt: new Date(),
                  avatarUrl: null,
                },
              }
            : null,
      },
      device: {
        findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
          where.id === deviceId && where.userId === userId ? device : null,
      },
    },
  } as unknown as NotifyServices;
  const app = Fastify();
  await app.register(cookie);
  await integrationRoutes(app, ctx);
  const get = (query: string, auth = true) =>
    app.inject({
      method: 'GET',
      url: `/connectors?${query}`,
      headers: auth
        ? { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' }
        : { 'x-pocket-agent-client': 'mobile' },
    });
  const detail = (id: string, query: string, auth = true) =>
    app.inject({
      method: 'GET',
      url: `/connectors/${encodeURIComponent(id)}/detail?${query}`,
      headers: auth
        ? { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' }
        : { 'x-pocket-agent-client': 'mobile' },
    });
  const detailFor = (query: string) =>
    app.inject({
      method: 'GET',
      url: `/connectors/detail?${query}`,
      headers: { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' },
    });
  return { app, deviceId, get, detail, detailFor };
}

describe('GET /connectors', () => {
  it('the owner gets a valid page, privately cacheable', async () => {
    const r = await route();
    const res = await r.get(`deviceId=${r.deviceId}&limit=10`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=60');
    expect(ConnectorDirectoryResponse.parse(res.json()).items[0]!.id).toBe('pa:gmail');
    await r.app.close();
  });

  it('needs a session and the user’s own PC; validates the query and the cursor', async () => {
    const r = await route();
    expect((await r.get(`deviceId=${r.deviceId}`, false)).statusCode).toBe(401);
    expect((await r.get(`deviceId=${randomUUID()}`)).statusCode).toBe(404);
    expect((await r.get('deviceId=not-a-uuid')).statusCode).toBe(400);
    expect((await r.get(`deviceId=${r.deviceId}&limit=500`)).statusCode).toBe(400);
    expect((await r.get(`deviceId=${r.deviceId}&search=${'x'.repeat(81)}`)).statusCode).toBe(400);
    expect((await r.get(`deviceId=${r.deviceId}&cursor=garbage`)).statusCode).toBe(400);
    await r.app.close();
  });
});

it('resolves each remote connection by its provider identity even with Browse disabled', async () => {
  const connectors = [
    ['ahrefs_2', 'https://api.ahrefs.com/mcp/mcp', 'ahrefs'],
    ['firecrawl_2', 'https://mcp.firecrawl.dev/v2/mcp-search', 'firecrawl'],
    ['hostinger_connector_2', 'https://mcp.hostinger.com/', 'hostinger-connector'],
    ['vercel_3', 'https://mcp.vercel.com/', 'vercel'],
    ['remote_2', 'https://mcp.remote.com/mcp', 'remote'],
    ['unknown_remote', 'https://unknown.example.com/mcp', undefined],
  ] as const;
  const r = await route(
    connectors.map(([id, url]) => ({
      id,
      name: 'My custom server',
      template: 'remote',
      provider: `remote:${new URL(url).hostname}`,
      origin: 'cli',
      trust: 'untrusted',
      enabled: true,
      transport: 'http',
      url,
      agents: 'all',
      auth: 'none',
      google: null,
      secrets: [],
      status: { state: 'idle', error: null, protocolVersion: null, checkedAt: null },
      tools: [],
    })),
    { CONNECTOR_DIRECTORY: 'off' },
  );
  try {
    const browse = await r.get(`deviceId=${r.deviceId}&limit=10&search=Ahrefs`);
    expect(ConnectorDirectoryResponse.parse(browse.json()).items).toEqual([]);
    const res = await r.app.inject({
      method: 'GET',
      url: `/devices/${r.deviceId}/integrations`,
      headers: { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' },
    });
    expect(res.statusCode).toBe(200);
    const integrations = res.json().integrations as IntegrationMirror[];
    expect(integrations.map((i) => [i.id, i.registryIcon])).toEqual(
      connectors.map(([id, , icon]) => [id, icon]),
    );
    expect(integrations.every((i) => i.trust === 'untrusted')).toBe(true);
  } finally {
    await r.app.close();
  }
});

it('chooses the expected icon for the release regression connectors', () => {
  expect(connectorIcon({ template: 'gmail' }, 'light')).toMatchObject({
    kind: 'brand',
    connectorId: 'gmail',
  });
  expect(connectorIcon({ template: 'github' }, 'light')).toMatchObject({
    kind: 'brand',
    connectorId: 'github',
  });
  for (const [id, url] of [
    ['notion', 'https://mcp.notion.com/mcp'],
    ['ahrefs', 'https://api.ahrefs.com/mcp/mcp'],
  ] as const) {
    const integration = { template: 'custom', url, name: 'Renamed' };
    expect(registryIcon(integration)).toBe(id);
    const view = connectorIcon({ ...integration, registryIcon: id }, 'light');
    expect(view).toMatchObject(
      id === 'notion' ? { kind: 'brand', connectorId: id } : { kind: 'registry', id },
    );
  }
  const unknown = { template: 'custom', url: 'https://unknown.example.com/mcp', name: 'Ahrefs' };
  expect(registryIcon(unknown)).toBeUndefined();
  expect(connectorIcon(unknown, 'light')).toEqual({ kind: 'generic' });
});

describe('GET /connector-icons', () => {
  it('serves a listed icon as a PNG with fixed headers, to a signed-in user only', async () => {
    const r = await route();
    const icon = curatedDirectory().list.find((c) => c.entry.icon)!.entry.icon!;
    const get = (path: string, auth = true) =>
      r.app.inject({
        method: 'GET',
        url: path,
        headers: auth
          ? { authorization: 'Bearer owner-session-token-0001', 'x-pocket-agent-client': 'mobile' }
          : { 'x-pocket-agent-client': 'mobile' },
      });
    const ok = await get(`/connector-icons/${icon}.png`);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    expect((await get(`/connector-icons/${icon}.png`, false)).statusCode).toBe(401);
    const host = new URL(curatedDirectory().list.find((c) => c.entry.icon === icon)!.entry.remote!.url).host;
    const byHost = await get(`/connector-icons/host/${host}.png`);
    expect(byHost.statusCode).toBe(200);
    expect(byHost.rawPayload.equals(ok.rawPayload)).toBe(true);
    expect((await get('/connector-icons/host/mcp.figma.com.png')).statusCode).toBe(200);
    expect((await get('/connector-icons/alias/Ahrefs.png')).rawPayload).toEqual(
      (await get('/connector-icons/host/api.ahrefs.com.png')).rawPayload,
    );
    for (const bad of [
      `/connector-icons/${icon}`,
      '/connector-icons/nope.png',
      '/connector-icons/..%2Fpackage.json',
      '/connector-icons/host/unknown.example.com.png',
      '/connector-icons/host/..%2F..%2Fpackage.json.png',
    ])
      expect((await get(bad)).statusCode, bad).toBe(404);
    await r.app.close();
  });
});

describe('Browse listings (servers from it are added trusted)', () => {
  it('finds a listing by its server address (same host) and by id', () => {
    const fc = listingForUrl('https://mcp.firecrawl.dev/v2/mcp-search');
    expect(fc?.id).toBe('mcp:firecrawl');
    // Any path on the same host is the same server.
    expect(listingForUrl('https://mcp.hostinger.com/')?.remote?.url).toMatch(/mcp\.hostinger\.com/);
    expect(listingById('mcp:firecrawl')?.title).toBeTruthy();
  });
  it('knows nothing of other hosts, bad ids or non-URLs', () => {
    expect(listingForUrl('https://evil.example.com/mcp')).toBeNull();
    expect(listingForUrl('not a url')).toBeNull();
    expect(listingById('mcp:does-not-exist')).toBeNull();
  });
});

describe('connector detail pages', () => {
  it('a community listing: its directory record (Notion: description, tools, links), categories by name', () => {
    const d = connectorDetail(ctxWith() as never, PC, 'mcp:notion')!;
    expect(ConnectorDetail.parse(d)).toBeTruthy();
    expect(d.entry.id).toBe('mcp:notion');
    expect(d.about).toMatch(/Key features/);
    expect(d.signIn).toBe('required');
    expect(d.added).toBe('2025-11-12');
    expect(d.tools).toContain('notion-search');
    expect(d.tools.length).toBeGreaterThan(20);
    expect(d.links.documentation).toBe('https://developers.notion.com/docs/mcp');
    expect(d.links.support).toBe('mailto:team@makenotion.com');
    expect(d.categories.length).toBeGreaterThan(0);
    for (const c of d.categories) expect(c.name).not.toBe('');
  });

  it('a verified connector: the entry as offered to this PC (with or without a directory record)', () => {
    const d = connectorDetail(ctxWith() as never, PC, 'pa:gmail')!;
    expect(d.entry.source).toBe('verified');
    expect(d.signIn).toBe('required');
    expect(ConnectorDetail.parse(d)).toBeTruthy();
    // Its directory page (description, links), and every tool the page or the registry lists.
    expect(d.about).toMatch(/Gmail/);
    expect(d.links.privacy).toBe('https://policies.google.com/privacy');
    expect(d.tools).toEqual(expect.arrayContaining(['search_threads', 'send_message', 'create_draft']));
    expect(new Set(d.tools).size).toBe(d.tools.length);
    // Pocket Agent's own connector (no directory page): its tools from the registry.
    expect(connectorDetail(ctxWith() as never, PC, 'pa:google-search-console')!.tools).toHaveLength(10);
  });

  it('every listing has a valid detail page', () => {
    for (const { entry } of curatedDirectory().list)
      expect(
        ConnectorDetail.safeParse(connectorDetail(ctxWith() as never, PC, entry.id)).success,
        entry.id,
      ).toBe(true);
  });

  it('the publisher’s Markdown keeps only https and mailto links, and no images', () => {
    expect(safeMarkdown('[Docs](https://x.dev/a) and [hi](mailto:a@b.co)')).toBe(
      '[Docs](https://x.dev/a) and [hi](mailto:a@b.co)',
    );
    expect(
      safeMarkdown('[click](javascript:alert(1)) [app](intent://x#Intent;end) [web](http://x.dev)'),
    ).toBe('click app web');
    expect(safeMarkdown('![logo](https://x.dev/l.png) <javascript:alert(1)> <https://x.dev>')).toBe(
      'logo javascript:alert(1) <https://x.dev>',
    );
  });

  it('an unknown entry, or community listings switched off: none', () => {
    expect(connectorDetail(ctxWith() as never, PC, 'mcp:no-such-listing')).toBeNull();
    expect(connectorDetail(ctxWith() as never, PC, 'pa:no-such-connector')).toBeNull();
    expect(connectorDetail(ctxWith({ CONNECTOR_DIRECTORY: 'off' }) as never, PC, 'mcp:notion')).toBeNull();
  });

  it('GET /connectors/:id/detail: the owner gets it; session, own PC and a valid id are required', async () => {
    const r = await route();
    const ok = await r.detail('mcp:notion', `deviceId=${r.deviceId}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, max-age=600');
    expect(ConnectorDetail.parse(ok.json()).entry.title).toBe('Notion');
    expect((await r.detail('mcp:notion', `deviceId=${r.deviceId}`, false)).statusCode).toBe(401);
    expect((await r.detail('mcp:notion', `deviceId=${randomUUID()}`)).statusCode).toBe(404);
    expect((await r.detail('mcp:no-such-listing', `deviceId=${r.deviceId}`)).statusCode).toBe(404);
    expect((await r.detail('../etc', `deviceId=${r.deviceId}`)).statusCode).toBe(400);
    expect((await r.detail('mcp:notion', 'deviceId=not-a-uuid')).statusCode).toBe(400);
    await r.app.close();
  });
});

describe('a connection’s detail page (by template or address)', () => {
  it('a verified connector by its template or host, a listed server by its host; nothing else', () => {
    const ctx = ctxWith() as never;
    expect(connectorDetailFor(ctx, PC, { template: 'gmail' })!.entry.id).toBe('pa:gmail');
    expect(connectorDetailFor(ctx, PC, { url: 'https://gmailmcp.googleapis.com/mcp/v1' })!.entry.id).toBe(
      'pa:gmail',
    );
    expect(connectorDetailFor(ctx, PC, { url: 'https://mcp.notion.com/mcp' })!.entry.id).toBe('mcp:notion');
    expect(connectorDetailFor(ctx, PC, { url: 'https://mcp.example.com/mcp' })).toBeNull();
  });

  it('GET /connectors/detail: found, not listed, or an invalid query', async () => {
    const r = await route();
    const ok = await r.detailFor(
      `deviceId=${r.deviceId}&url=${encodeURIComponent('https://mcp.notion.com/mcp')}`,
    );
    expect(ok.statusCode).toBe(200);
    expect(ConnectorDetail.parse(ok.json()).entry.title).toBe('Notion');
    expect(
      (await r.detailFor(`deviceId=${r.deviceId}&url=${encodeURIComponent('https://mcp.example.com/mcp')}`))
        .statusCode,
    ).toBe(404);
    expect((await r.detailFor(`deviceId=${r.deviceId}`)).statusCode).toBe(400);
    expect((await r.detailFor(`deviceId=${r.deviceId}&url=http://x.dev`)).statusCode).toBe(400);
    await r.app.close();
  });
});
