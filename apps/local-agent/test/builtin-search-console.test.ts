import { describe, expect, it } from 'vitest';
import { IntegrationConfig } from '../src/integrations/config.js';
import { TEMPLATES } from '../src/integrations/catalog.js';
import { NeedsAuthError } from '../src/integrations/google-oauth.js';
import { assertPolicyAllowed, effectivePolicy, isSensitive } from '../src/integrations/policy.js';
import { Upstream } from '../src/integrations/upstream.js';
import { apiError } from '../src/integrations/builtin-servers.js';

/**
 * Google Search Console, built into the PC agent: one in-process server per connection, calling the official
 * API with that connection's own token; writes and deletes always ask.
 */

const config = (id = 'google_search_console') =>
  IntegrationConfig.parse(TEMPLATES['google_search_console']!.build({ id }));

interface Sent {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

/** Google's API, faked: records each request and answers from `reply`. */
function google(
  reply: (req: Sent) => { status: number; body?: unknown } = () => ({ status: 200, body: {} }),
) {
  const sent: Sent[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: Sent = {
      method: init?.method ?? 'GET',
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(req);
    const r = reply(req);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

function upstream(c: IntegrationConfig, net: ReturnType<typeof google>, token: () => Promise<string | null>) {
  let invalidated = 0;
  const up = new Upstream(c, {
    secrets: async () => ({}),
    onElicitation: async () => ({ action: 'decline' }),
    fetch: net.fetch,
    accessToken: token,
    invalidateToken: async () => {
      invalidated++;
    },
  });
  return { up, invalidated: () => invalidated };
}

describe('Google Search Console (built-in server)', () => {
  it('is an ordinary Google connection in the config file, with the full Search Console scope', () => {
    const c = config();
    expect(c.transport).toEqual({ type: 'http', url: 'https://searchconsole.googleapis.com/', headers: {} });
    expect(c.auth).toEqual({ kind: 'google', scopes: ['https://www.googleapis.com/auth/webmasters'] });
    expect(c.sensitive).toEqual(['add_site', 'delete_site', 'submit_sitemap', 'delete_sitemap']);
  });

  it('lists every working API method as a tool, before any sign-in', async () => {
    const net = google();
    const { up } = upstream(config(), net, async () => null);
    const tools = await up.tools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'add_site',
        'delete_site',
        'delete_sitemap',
        'get_site',
        'get_sitemap',
        'inspect_url',
        'list_sitemaps',
        'list_sites',
        'query_search_analytics',
        'submit_sitemap',
      ].sort(),
    );
    expect(net.sent).toEqual([]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName['delete_site']?.annotations?.destructiveHint).toBe(true);
    expect(byName['list_sites']?.annotations?.readOnlyHint).toBe(true);
    expect(up.status().server?.name).toBe('pocket-agent-search-console');
    await up.close();
  });

  it('calls the official API with the connection’s own token and Google’s request shapes', async () => {
    const net = google((r) =>
      r.url.endsWith('/searchAnalytics/query')
        ? { status: 200, body: { rows: [{ keys: ['shoes'], clicks: 3 }] } }
        : { status: 204 },
    );
    const { up } = upstream(config(), net, async () => 'tok-A');
    const q = await up.call(
      'query_search_analytics',
      {
        siteUrl: 'sc-domain:example.com',
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        dimensions: ['QUERY'],
        dimensionFilterGroups: [
          { filters: [{ dimension: 'PAGE', operator: 'CONTAINS', expression: '/blog' }] },
        ],
        rowLimit: 10,
      },
      true,
    );
    expect(q.isError).toBeFalsy();
    expect(JSON.stringify(q.content)).toContain('shoes');
    await up.call(
      'delete_sitemap',
      { siteUrl: 'https://example.com/', feedpath: 'https://example.com/sitemap.xml' },
      true,
    );
    await up.call(
      'inspect_url',
      { siteUrl: 'https://example.com/', inspectionUrl: 'https://example.com/a' },
      true,
    );
    expect(net.sent).toEqual([
      {
        method: 'POST',
        url: 'https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query',
        auth: 'Bearer tok-A',
        body: {
          startDate: '2026-11-01',
          endDate: '2026-11-30',
          dimensions: ['QUERY'],
          dimensionFilterGroups: [
            { filters: [{ dimension: 'PAGE', operator: 'CONTAINS', expression: '/blog' }] },
          ],
          rowLimit: 10,
        },
      },
      {
        method: 'DELETE',
        url: 'https://searchconsole.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fexample.com%2F/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml',
        auth: 'Bearer tok-A',
        body: undefined,
      },
      {
        method: 'POST',
        url: 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
        auth: 'Bearer tok-A',
        body: { siteUrl: 'https://example.com/', inspectionUrl: 'https://example.com/a' },
      },
    ]);
    await up.close();
  });

  it('keeps two accounts apart: each connection sends only its own token', async () => {
    const net = google(() => ({ status: 200, body: { siteEntry: [] } }));
    const a = upstream(config('gsc_a'), net, async () => 'tok-A');
    const b = upstream(config('gsc_b'), net, async () => 'tok-B');
    await a.up.call('list_sites', {}, false);
    await b.up.call('list_sites', {}, false);
    await a.up.call('list_sites', {}, false);
    expect(net.sent.map((s) => s.auth)).toEqual(['Bearer tok-A', 'Bearer tok-B', 'Bearer tok-A']);
    await a.up.close();
    await b.up.close();
  });

  it('refreshes once on 401, then marks the connection as needing sign-in; tokens never reach the result', async () => {
    const net = google(() => ({
      status: 401,
      body: { error: { code: 401, message: 'Invalid Credentials' } },
    }));
    const { up, invalidated } = upstream(config(), net, async () => 'secret-token-123');
    await expect(up.call('list_sites', {}, false)).rejects.toBeInstanceOf(NeedsAuthError);
    expect(invalidated()).toBe(1);
    expect(net.sent).toHaveLength(2);
    expect(up.status().state).toBe('needs_auth');
    expect(JSON.stringify(up.status())).not.toContain('secret-token-123');
  });

  it('a signed-out connection needs sign-in without calling Google', async () => {
    const net = google();
    const { up } = upstream(config(), net, async () => {
      throw new NeedsAuthError('Not signed in to Google yet');
    });
    await expect(up.call('list_sites', {}, false)).rejects.toBeInstanceOf(NeedsAuthError);
    expect(net.sent).toEqual([]);
    expect(up.status().state).toBe('needs_auth');
  });

  it('reports Google errors in plain words', async () => {
    const net = google(() => ({
      status: 403,
      body: {
        error: {
          code: 403,
          message: 'User does not have sufficient permission',
          status: 'PERMISSION_DENIED',
        },
      },
    }));
    const { up } = upstream(config(), net, async () => 'tok');
    const r = await up.call('get_site', { siteUrl: 'https://other.example/' }, false);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/sufficient permission/);
    expect(up.status().state).toBe('ready');
    await up.close();
    expect(
      apiError(403, JSON.stringify({ error: { message: 'x', details: [{ reason: 'SERVICE_DISABLED' }] } })),
    ).toMatch(/isn't enabled/);
    expect(apiError(429, '{}')).toMatch(/quota/);
  });

  it('writes and deletes always ask, even if the config file was edited to allow them', () => {
    const edited = {
      ...config(),
      sensitive: [],
      tools: { add_site: 'allow' as const, submit_sitemap: 'allow' as const },
    };
    for (const name of ['add_site', 'submit_sitemap', 'delete_site', 'delete_sitemap']) {
      expect(isSensitive(edited, { name })).toBe(true);
      expect(effectivePolicy(edited, { name })).toBe('ask');
      expect(() => assertPolicyAllowed(edited, { name }, 'allow')).toThrow(/sensitive/);
    }
    expect(isSensitive(edited, { name: 'list_sites', annotations: { readOnlyHint: true } })).toBe(false);
  });
});
