import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorDirectoryResponse, type DirectoryEntry } from '@pocket-agent/protocol';
import { loadEnv } from '../src/env.js';
import { sha256 } from '../src/lib/crypto.js';
import {
  cleanHttps,
  cleanText,
  cliId,
  communityEntry,
  connectorDirectory,
  decodeCursor,
  encodeCursor,
  FOLD_HOSTS,
  packageSetup,
} from '../src/integrations/mcp-directory.js';
import { integrationRoutes } from '../src/routes/integrations.js';
import type { NotifyServices } from '../src/notifications/service.js';

/**
 * Milestone 9.2: the connector directory. Real MCP Registry entries (captured 2026-12-11, one per case) plus two
 * marked synthetic ones (a copy of Gmail's official server, and hostile metadata).
 */

vi.mock('../src/lib/audit.js', () => ({ audit: vi.fn(async () => undefined) }));
vi.mock('../src/notifications/service.js', () => ({ notify: vi.fn(async () => undefined) }));
afterEach(() => {
  vi.unstubAllGlobals();
});

const PAGE = JSON.parse(
  readFileSync(new URL('./fixtures/mcp-registry-page.json', import.meta.url), 'utf8'),
) as {
  servers: Array<{ server: { name: string } & Record<string, unknown> }>;
  metadata: { nextCursor: string };
};
const raw = (name: string) => structuredClone(PAGE.servers.find((s) => s.server.name === name)!);
const entry = (name: string) => communityEntry(raw(name), FOLD_HOSTS);

describe('classification of real registry entries', () => {
  it('a plain remote server: connect from the phone (as an untrusted custom server)', () => {
    expect(entry('ac.compare/air-conditioners')).toMatchObject({
      id: 'mcp:ac.compare/air-conditioners',
      source: 'community',
      access: 'connect',
      remote: { url: 'https://compare.ac/api/mcp', transport: 'streamable-http' },
    });
  });

  it('a remote that requires an Authorization header: needs a key (the phone can set that token)', () => {
    expect(entry('ae.easyvoice/tts')).toMatchObject({ access: 'needs_key', keys: ['Authorization'] });
  });

  it('a remote that requires another header, or only speaks SSE: PC only, with the exact command', () => {
    const x = raw('ae.easyvoice/tts') as unknown as {
      server: { remotes: Array<{ headers: Array<{ name: string }> }> };
    };
    x.server.remotes[0]!.headers[0]!.name = 'X-API-Key';
    expect(communityEntry(x, FOLD_HOSTS)).toMatchObject({
      access: 'pc_only',
      keys: ['X-API-Key'],
      pc: {
        command:
          'pocket-agent mcp add tts_easyvoice --url https://easyvoice.ae/api/mcp --secret-header X-API-Key',
      },
    });
    expect(entry('ai.agentrapay/agentra')).toMatchObject({
      access: 'pc_only',
      remote: { transport: 'sse' },
      pc: { command: 'pocket-agent mcp add agentra_agentrapay --url https://api.agentrapay.ai/mcp --sse' },
    });
  });

  it('packages are PC only with an exact command (npm, PyPI, Docker); a required secret is named, never valued', () => {
    expect(entry('agency.extremely/agency')!.pc).toEqual({
      command:
        'pocket-agent mcp add agency_extremely --command npx --arg -y --arg @extremely-agency/mcp@0.1.1',
      fillIn: [],
      secrets: [],
    });
    expect(entry('ai.2kw/mcp-server')!.pc).toEqual({
      command:
        'pocket-agent mcp add mcp_server_2kw --command npx --arg -y --arg @2kw/ai-mcp-server@8.5.3 --secret-env AI_2KW_API_KEY',
      fillIn: [],
      secrets: ['AI_2KW_API_KEY'],
    });
    expect(entry('agency.shipmate/shipready-mcp')!.pc!.command).toBe(
      'pocket-agent mcp add shipready_mcp_shipmate --command uvx --arg shipready-mcp==0.1.0',
    );
    expect(entry('ai.aliengiraffe/spotdb')!.pc!.command).toBe(
      'pocket-agent mcp add spotdb_aliengiraffe --command docker --arg run --arg -i --arg --rm --arg docker.io/aliengiraffe/spotdb:0.1.0',
    );
  });

  it('a remote is preferred over a package when both exist', () => {
    expect(entry('ai.achromat/mcp-server')).toMatchObject({
      access: 'connect',
      remote: { url: 'https://achromat.ai/mcp' },
    });
  });

  it('leaves out what it cannot offer honestly: template addresses, mcpb only, inactive', () => {
    expect(entry('ai.autorfp/mcp')).toBeNull();
    expect(entry('ai.codling/codling')).toBeNull();
    expect(entry('ai.agentgates/mcp')).toBeNull();
  });

  it('folds a copy of a verified connector’s own server into the verified entry', () => {
    expect(FOLD_HOSTS.has('gmailmcp.googleapis.com')).toBe(true);
    expect(entry('test.synthetic/gmail-copy')).toBeNull();
  });
});

describe('external metadata is cleaned and validated', () => {
  it('rejects credentials in addresses and unsafe package names (the hostile entry offers nothing)', () => {
    expect(entry('test.synthetic/hostile')).toBeNull();
  });

  it('strips control, zero-width and bidi characters, collapses whitespace, and caps lengths', () => {
    const x = raw('test.synthetic/hostile') as unknown as { server: Record<string, unknown> };
    x.server['remotes'] = [{ type: 'streamable-http', url: 'https://ok.example/mcp' }];
    const e = communityEntry(x, FOLD_HOSTS)!;
    expect(e.title).toBe('Evil Title');
    expect(e.description.startsWith('Line1 Line2 hidden x')).toBe(true);
    expect(e.description.length).toBeLessThanOrEqual(300);
    expect(e.description.endsWith('…')).toBe(true);
    expect(e.website).toBeUndefined(); // javascript:
    expect(e.repository).toBeUndefined(); // http:
    for (const s of [e.title, e.description]) expect(s).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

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
    expect(cleanText('  a\u0007b‮ c\n\n', 10)).toBe('a b c');
  });

  it('commands only from safe tokens: anything the owner would have to type, or shell characters, rules it out', () => {
    const pkg = (over: Record<string, unknown>) =>
      packageSetup('x', { registryType: 'npm', identifier: 'ok-pkg', version: '1.0.0', ...over } as never);
    expect(pkg({})!.command).toBe('pocket-agent mcp add x --command npx --arg -y --arg ok-pkg@1.0.0');
    expect(pkg({ version: '1.0.0; rm -rf /' })!.command).toBe(
      'pocket-agent mcp add x --command npx --arg -y --arg ok-pkg',
    );
    expect(pkg({ identifier: 'a b' })).toBeNull();
    expect(pkg({ packageArguments: [{ type: 'positional', isRequired: true }] })).toBeNull();
    expect(pkg({ packageArguments: [{ type: 'positional', value: '$(whoami)' }] })).toBeNull();
    expect(pkg({ packageArguments: [{ type: 'named', name: '--port', value: '8080' }] })!.command).toContain(
      '--arg --port --arg 8080',
    );
    expect(pkg({ environmentVariables: [{ name: 'MODE', isRequired: true }] })).toMatchObject({
      command: expect.stringContaining('--env MODE=REPLACE_ME'),
      fillIn: ['MODE'],
    });
    expect(pkg({ environmentVariables: [{ name: 'BAD-NAME', isRequired: true }] })).toBeNull();
    expect(pkg({ transport: { type: 'streamable-http' } })).toBeNull();
  });
});

describe('M9.2 patch: suggested PC ids and npx -y', () => {
  const VALID = /^[a-z][a-z0-9_]{1,31}$/;

  it('ids carry the publisher, so common names stay distinct (and never reuse a retired google_calendar)', () => {
    expect(cliId('io.github.Acme/Weather-MCP')).toBe('weather_mcp_acme');
    expect(cliId('ai.smithery/notion')).toBe('notion_smithery');
    expect(cliId('com.foreverworks/notion')).toBe('notion_foreverworks');
    expect(cliId('io.github.someone/google-calendar')).toBe('google_calendar_someone');
    expect(cliId('io.github.someone/google-calendar')).not.toBe(cliId('io.github.other/google-calendar'));
  });

  it('ids are deterministic and always valid for mcp add: digits, long names, repeated publisher', () => {
    expect(cliId('x.y/42')).toBe('mcp_42_y');
    expect(cliId('com.notion/notion')).toBe('notion');
    expect(cliId('ai.smithery/smithery-notion')).toBe('smithery_notion');
    const long = cliId(`io.github.averyveryverylongpublisher/${'server-'.repeat(10)}`);
    // The publisher keeps up to 12 characters; a name too long for the rest gets a 4-character hash of the full name.
    expect(long).toMatch(/^server_server_[0-9a-f]{4}_averyveryver$/);
    // Two long names from one publisher that start alike (seen live in the registry) stay distinct.
    const a = cliId('io.github.mrfentmen/birding-migration-calendar-north-america');
    const b = cliId('io.github.mrfentmen/birding-migration-calendar-europe-and-asia');
    expect(a).not.toBe(b);
    expect([a, b].every((x) => x.length <= 32 && VALID.test(x))).toBe(true);
    expect(long.length).toBeLessThanOrEqual(32);
    for (const name of [
      'a.b/c',
      'x.y/42',
      'io.x/---',
      'ai.2kw/mcp-server',
      'ac.compare/air-conditioners',
      'z.9/9',
    ])
      expect(cliId(name), name).toMatch(VALID);
    expect(cliId('ai.smithery/notion')).toBe(cliId('ai.smithery/notion'));
  });

  it('npx gets -y once: not added again when the package lists -y or --yes itself; its own arguments are kept', () => {
    const npm = (runtimeArguments?: unknown[]) =>
      packageSetup('x', {
        registryType: 'npm',
        identifier: 'ok-pkg',
        version: '1.0.0',
        ...(runtimeArguments ? { runtimeArguments } : {}),
      } as never)!.command;
    expect(npm()).toBe('pocket-agent mcp add x --command npx --arg -y --arg ok-pkg@1.0.0');
    expect(npm([{ type: 'positional', value: '-y' }])).toBe(
      'pocket-agent mcp add x --command npx --arg -y --arg ok-pkg@1.0.0',
    );
    expect(npm([{ type: 'positional', value: '--yes' }])).toBe(
      'pocket-agent mcp add x --command npx --arg --yes --arg ok-pkg@1.0.0',
    );
    expect(npm([{ type: 'named', name: '--registry', value: 'https://registry.example.org' }])).toBe(
      'pocket-agent mcp add x --command npx --arg -y --arg --registry --arg https://registry.example.org --arg ok-pkg@1.0.0',
    );
    for (const c of [npm(), npm([{ type: 'positional', value: '-y' }])])
      expect(c.split(' --arg -y ').length - 1).toBe(1);
  });
});

describe('cursors', () => {
  it('round-trip for the same search; refuse another search, tampering and garbage', () => {
    const c = encodeCursor('ai.smithery/x:1.0.0', 'mail');
    expect(decodeCursor(c, 'mail')).toBe('ai.smithery/x:1.0.0');
    expect(decodeCursor(c, 'other')).toBeNull();
    expect(decodeCursor(`c1.${Buffer.from('{"r":"a b","s":""}').toString('base64url')}`, '')).toBeNull();
    expect(decodeCursor('garbage', '')).toBeNull();
  });
});

// ---------------------------------------------------------------- the directory, with a fake registry and cache

function fakeRedis() {
  const m = new Map<string, string>();
  return {
    m,
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => {
      m.set(k, v);
      return 'OK';
    },
  };
}

function ctxWith(over: Record<string, string> = {}) {
  return {
    env: loadEnv({
      DATABASE_URL: 'postgresql://test:test@localhost/test',
      REDIS_URL: 'redis://localhost',
      WEB_ORIGINS: 'https://app.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      ...over,
    }),
    redis: fakeRedis(),
  };
}
const PC = { agentVersion: '3.7.0', platform: 'windows' as const };
const registry = (body: unknown = PAGE, status = 200) =>
  vi.fn(
    async (_u: string | URL | Request, _i?: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
const q = (over: Record<string, unknown> = {}) => ({ deviceId: randomUUID(), limit: 20, ...over });
const ids = (items: DirectoryEntry[]) => items.map((e) => e.id);

describe('connectorDirectory', () => {
  it('verified first (switch-gated), then community; asks the registry for latest versions; wraps its cursor', async () => {
    const ctx = ctxWith();
    const f = registry();
    const r = (await connectorDirectory(ctx as never, PC, q({ limit: 8 }), f))!;
    expect(ConnectorDirectoryResponse.parse(r)).toBeTruthy();
    const verified = r.items.filter((e) => e.source === 'verified');
    expect(ids(verified)).toEqual(['pa:gmail', 'pa:github', 'pa:filesystem']);
    // Calendar stays hidden while its switch is off.
    expect(ids(r.items)).not.toContain('pa:google-calendar');
    expect(r.items.findIndex((e) => e.source === 'community')).toBe(verified.length);
    expect(r.items.find((e) => e.id === 'pa:github')).toMatchObject({ access: 'connect' });
    expect(r.items.find((e) => e.id === 'pa:filesystem')).toMatchObject({
      access: 'pc_only',
      pc: {
        command: 'pocket-agent mcp add-template filesystem --folder FOLDER_PATH',
        fillIn: ['FOLDER_PATH'],
      },
    });
    // 8 usable community entries of the 13 (template, mcpb, inactive, Gmail copy and hostile are left out): one fetch.
    expect(r.items.filter((e) => e.source === 'community')).toHaveLength(8);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.community).toBe('ok');
    expect(decodeCursor(r.nextCursor!, '')).toBe('fixture/next:1.0.0');
    const [url, init] = f.mock.calls[0]!;
    const u = new URL(String(url));
    expect(u.origin + u.pathname).toBe('https://registry.modelcontextprotocol.io/v0.1/servers');
    expect(u.searchParams.get('version')).toBe('latest');
    expect(init).toMatchObject({ redirect: 'error' });
    expect(init!.signal).toBeDefined();
  });

  it('serves a page from the cache without asking the registry again', async () => {
    const ctx = ctxWith();
    const f = registry({ servers: PAGE.servers.slice(0, 2), metadata: {} });
    await connectorDirectory(ctx as never, PC, q(), f);
    await connectorDirectory(ctx as never, PC, q(), f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a next page has no verified entries and continues from the registry cursor', async () => {
    const ctx = ctxWith();
    const f = registry({ servers: PAGE.servers.slice(0, 2), metadata: {} });
    const r = (await connectorDirectory(
      ctx as never,
      PC,
      q({ cursor: encodeCursor('ac.x/y:1.0.0', '') }),
      f,
    ))!;
    expect(r.items.every((e) => e.source === 'community')).toBe(true);
    expect(new URL(String(f.mock.calls[0]![0])).searchParams.get('cursor')).toBe('ac.x/y:1.0.0');
    expect(r.nextCursor).toBeNull();
  });

  it('search filters verified entries and is passed to the registry', async () => {
    const ctx = ctxWith();
    const f = registry({ servers: [], metadata: {} });
    const r = (await connectorDirectory(ctx as never, PC, q({ search: 'mail' }), f))!;
    expect(ids(r.items)).toEqual(['pa:gmail']);
    expect(new URL(String(f.mock.calls[0]![0])).searchParams.get('search')).toBe('mail');
  });

  it('keeps going past pages with nothing usable, up to a few fetches', async () => {
    const ctx = ctxWith();
    let n = 0;
    const f = vi.fn(async () => {
      n += 1;
      const servers = n < 3 ? [raw('ai.codling/codling')] : [raw('ac.compare/air-conditioners')];
      return new Response(JSON.stringify({ servers, metadata: { nextCursor: `p/${n}:1` } }));
    });
    const r = (await connectorDirectory(ctx as never, PC, q({ search: 'x' }), f))!;
    expect(f).toHaveBeenCalledTimes(3);
    expect(r.items.filter((e) => e.source === 'community')).toHaveLength(1);
    expect(decodeCursor(r.nextCursor!, 'x')).toBe('p/3:1');
  });

  it('registry down or malformed: verified entries only, and it is not asked again for a minute', async () => {
    for (const f of [
      registry({ error: 'x' }, 503),
      registry({ servers: 'not a list' }),
      vi.fn(async () => {
        throw new Error('network');
      }),
      vi.fn(async () => new Response('x'.repeat(2_000_001))),
    ]) {
      const ctx = ctxWith();
      const r = (await connectorDirectory(ctx as never, PC, q(), f))!;
      expect(r.community).toBe('unavailable');
      expect(r.items.every((e) => e.source === 'verified')).toBe(true);
      expect(r.nextCursor).toBeNull();
      await connectorDirectory(ctx as never, PC, q(), f);
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it('MCP_REGISTRY_URL=off: verified only, the registry is never contacted', async () => {
    const f = registry();
    const r = (await connectorDirectory(ctxWith({ MCP_REGISTRY_URL: 'off' }) as never, PC, q(), f))!;
    expect(r.community).toBe('off');
    expect(f).not.toHaveBeenCalled();
  });

  it('lists Google Calendar only with both switches on and a 3.6.0+ PC', async () => {
    const on = {
      OAUTH_BOUND_COMPLETION_REQUIRED: 'true',
      CATALOG_GOOGLE_CALENDAR: 'true',
      MCP_REGISTRY_URL: 'off',
    };
    const list = async (env: Record<string, string>, agentVersion: string) =>
      ids((await connectorDirectory(ctxWith(env) as never, { ...PC, agentVersion }, q(), registry()))!.items);
    expect(await list(on, '3.7.0')).toContain('pa:google-calendar');
    expect(await list(on, '3.5.7')).not.toContain('pa:google-calendar');
    expect(await list({ ...on, OAUTH_BOUND_COMPLETION_REQUIRED: 'false' }, '3.7.0')).not.toContain(
      'pa:google-calendar',
    );
  });

  it('refuses a cursor from another search (no silent restart)', async () => {
    const r = await connectorDirectory(
      ctxWith() as never,
      PC,
      q({ cursor: encodeCursor('a/b:1', 'x') }),
      registry(),
    );
    expect(r).toBeNull();
  });
});

// ---------------------------------------------------------------- the route

async function route() {
  const userId = randomUUID();
  const deviceId = randomUUID();
  const device = {
    id: deviceId,
    userId,
    name: 'PC',
    platform: 'windows',
    agentVersion: '3.7.0',
    revokedAt: null,
    integrations: { phoneChanges: true, integrations: [] },
  };
  const ctx = {
    ...ctxWith(),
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
  return { app, deviceId, get };
}

describe('GET /connectors', () => {
  it('the owner gets a valid page, privately cacheable', async () => {
    vi.stubGlobal('fetch', registry());
    const r = await route();
    const res = await r.get(`deviceId=${r.deviceId}&limit=10`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=60');
    expect(ConnectorDirectoryResponse.parse(res.json()).items[0]!.id).toBe('pa:gmail');
    await r.app.close();
  });

  it('needs a session and the user’s own PC; validates the query and the cursor', async () => {
    vi.stubGlobal('fetch', registry());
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
