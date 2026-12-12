import type { BuiltinServerId } from '@pocket-agent/core';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { FetchFn } from './google-oauth.js';

/**
 * MCP servers built into the PC agent, for services that have an official API but no MCP server of their own.
 * Each runs in process, one instance per connection, behind the same gateway as every other server (tool
 * policies, phone approvals, accounts). It gets only that connection's authenticated fetch: the token is added
 * (and refreshed) by the caller, never seen here, never put in a result.
 */

export type BuiltinFactory = (fetch: FetchFn, version: string) => McpServer;

export const BUILTIN_SERVERS: Readonly<Record<BuiltinServerId, BuiltinFactory>> = {
  'google-search-console': searchConsoleServer,
};

// ---------------------------------------------------------------- Google Search Console

/** The official Search Console API (discovery `searchconsole:v1`, checked 2026-12-12). */
const API = 'https://searchconsole.googleapis.com';
const REQUEST_TIMEOUT_MS = 60_000;
/** Results longer than this are cut (a 25,000-row report would flood the agent's context). */
const MAX_RESULT_CHARS = 200_000;

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };

const text = (t: string, isError = false): Result => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError: true } : {}),
});

const siteUrl = z
  .string()
  .min(1)
  .max(2048)
  .describe(
    'The Search Console property exactly as listed by list_sites: a URL-prefix property ("https://example.com/") or a domain property ("sc-domain:example.com").',
  );
const feedpath = z
  .string()
  .url()
  .max(2048)
  .describe('The full URL of the sitemap, e.g. "https://example.com/sitemap.xml".');

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const DELETE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

// Google's own enum spellings (its discovery document and its Search Console MCP schema, 2026-12-12).
const DIMENSIONS = [
  'DATE',
  'QUERY',
  'PAGE',
  'COUNTRY',
  'DEVICE',
  'SEARCH_APPEARANCE',
  'HOUR',
  'BRANDED_CLASSIFICATION',
] as const;
const FILTER_DIMENSIONS = [
  'QUERY',
  'PAGE',
  'COUNTRY',
  'DEVICE',
  'SEARCH_APPEARANCE',
  'BRANDED_CLASSIFICATION',
] as const;
const OPERATORS = [
  'EQUALS',
  'NOT_EQUALS',
  'CONTAINS',
  'NOT_CONTAINS',
  'INCLUDING_REGEX',
  'EXCLUDING_REGEX',
] as const;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

function searchConsoleServer(fetchFn: FetchFn, version: string): McpServer {
  const server = new McpServer({ name: 'pocket-agent-search-console', version });

  /** One API request; Google's errors come back as tool errors in plain words. */
  async function call(
    method: 'GET' | 'PUT' | 'DELETE' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<Result> {
    let res: Response;
    try {
      res = await fetchFn(`${API}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      // Not signed in or sign-in expired: the connection records it and turns to "needs sign-in".
      return text(`Could not reach the Search Console API: ${(err as Error).message}`, true);
    }
    const raw = await res.text().catch(() => '');
    if (!res.ok) return text(apiError(res.status, raw), true);
    if (!raw.trim()) return text(method === 'DELETE' ? 'Done: removed.' : 'Done.');
    return text(
      raw.length > MAX_RESULT_CHARS
        ? `${raw.slice(0, MAX_RESULT_CHARS)}\n…(cut: ask for fewer rows or page with startRow)`
        : raw,
    );
  }

  const site = (u: string) => `/webmasters/v3/sites/${encodeURIComponent(u)}`;
  const sitemap = (u: string, f: string) => `${site(u)}/sitemaps/${encodeURIComponent(f)}`;

  server.registerTool(
    'list_sites',
    {
      title: 'List sites',
      description:
        "Lists the Search Console properties of this Google account, with the account's permission level for each (siteOwner, siteFullUser, siteRestrictedUser, siteUnverifiedUser).",
      inputSchema: z.object({}),
      annotations: READ,
    },
    () => call('GET', '/webmasters/v3/sites'),
  );

  server.registerTool(
    'get_site',
    {
      title: 'Get site',
      description: "One property and this account's permission level for it.",
      inputSchema: z.object({ siteUrl }),
      annotations: READ,
    },
    ({ siteUrl: u }) => call('GET', site(u)),
  );

  server.registerTool(
    'add_site',
    {
      title: 'Add site',
      description:
        'Adds a property to this account in Search Console. It does NOT verify ownership: until the owner verifies it (in Search Console or with the Site Verification API), it stays unverified and shows no data.',
      inputSchema: z.object({ siteUrl }),
      annotations: WRITE,
    },
    ({ siteUrl: u }) => call('PUT', site(u)),
  );

  server.registerTool(
    'delete_site',
    {
      title: 'Remove site',
      description:
        "Removes a property from this account's Search Console (other users of the property keep it).",
      inputSchema: z.object({ siteUrl }),
      annotations: DELETE,
    },
    ({ siteUrl: u }) => call('DELETE', site(u)),
  );

  server.registerTool(
    'list_sitemaps',
    {
      title: 'List sitemaps',
      description:
        'The sitemaps submitted for a property (or listed in one sitemap index), with their status, errors, warnings and contents.',
      inputSchema: z.object({
        siteUrl,
        sitemapIndex: z
          .string()
          .url()
          .max(2048)
          .optional()
          .describe("Only the sitemaps in this sitemap index's URL."),
      }),
      annotations: READ,
    },
    ({ siteUrl: u, sitemapIndex }) =>
      call(
        'GET',
        `${site(u)}/sitemaps${sitemapIndex ? `?sitemapIndex=${encodeURIComponent(sitemapIndex)}` : ''}`,
      ),
  );

  server.registerTool(
    'get_sitemap',
    {
      title: 'Get sitemap',
      description: 'One submitted sitemap: status, last download, errors, warnings and contents.',
      inputSchema: z.object({ siteUrl, feedpath }),
      annotations: READ,
    },
    ({ siteUrl: u, feedpath: f }) => call('GET', sitemap(u, f)),
  );

  server.registerTool(
    'submit_sitemap',
    {
      title: 'Submit sitemap',
      description: 'Submits (or resubmits) a sitemap for a property.',
      inputSchema: z.object({ siteUrl, feedpath }),
      annotations: WRITE,
    },
    ({ siteUrl: u, feedpath: f }) => call('PUT', sitemap(u, f)),
  );

  server.registerTool(
    'delete_sitemap',
    {
      title: 'Remove sitemap',
      description:
        'Removes a sitemap from Search Console. Google may still know the URLs in it; the file on the site is untouched.',
      inputSchema: z.object({ siteUrl, feedpath }),
      annotations: DELETE,
    },
    ({ siteUrl: u, feedpath: f }) => call('DELETE', sitemap(u, f)),
  );

  server.registerTool(
    'query_search_analytics',
    {
      title: 'Query search performance',
      description:
        'Search performance (clicks, impressions, CTR, average position) for a property, grouped and filtered like the Performance report. Dates are in Pacific Time; data usually lags 2–3 days (dataState ALL includes fresh, partial data). Google returns the top rows, not always every row.',
      inputSchema: z.object({
        siteUrl,
        startDate: date.describe('First day, YYYY-MM-DD (Pacific Time).'),
        endDate: date.describe('Last day, YYYY-MM-DD (Pacific Time).'),
        dimensions: z
          .array(z.enum(DIMENSIONS))
          .max(8)
          .optional()
          .describe('Group by these. HOUR needs dataState HOURLY_ALL (last 10 days only).'),
        type: z
          .enum(['WEB', 'IMAGE', 'VIDEO', 'NEWS', 'DISCOVER', 'GOOGLE_NEWS', 'WEB_MULTIMODAL'])
          .optional()
          .describe('Search type (default WEB).'),
        scope: z
          .enum(['OVERALL', 'GENERATIVE_AI'])
          .optional()
          .describe('GENERATIVE_AI: performance in generative AI features only (default OVERALL).'),
        dimensionFilterGroups: z
          .array(
            z.object({
              groupType: z.literal('AND').optional(),
              filters: z
                .array(
                  z.object({
                    dimension: z.enum(FILTER_DIMENSIONS),
                    operator: z.enum(OPERATORS).optional().describe('Default EQUALS. Not case-sensitive.'),
                    expression: z.string().max(4096),
                  }),
                )
                .max(50)
                .optional(),
              filterLists: z
                .array(
                  z.object({
                    dimension: z.enum(['COUNTRY', 'DEVICE']),
                    expressions: z.array(z.string().max(64)).min(1).max(1000),
                  }),
                )
                .max(2)
                .optional()
                .describe('Match any of these values (COUNTRY or DEVICE only).'),
            }),
          )
          .max(10)
          .optional()
          .describe('Rows must pass every group; the filters in a group are AND-ed.'),
        aggregationType: z
          .enum(['AUTO', 'BY_PROPERTY', 'BY_PAGE', 'BY_NEWS_SHOWCASE_PANEL'])
          .optional()
          .describe("BY_PROPERTY can't be used when grouping or filtering by page."),
        dataState: z.enum(['FINAL', 'ALL', 'HOURLY_ALL']).optional().describe('Default FINAL.'),
        rowLimit: z.number().int().min(1).max(25_000).optional().describe('Default 1000, at most 25000.'),
        startRow: z.number().int().min(0).optional().describe('Zero-based first row, for paging.'),
      }),
      annotations: READ,
    },
    ({ siteUrl: u, ...body }) => call('POST', `${site(u)}/searchAnalytics/query`, body),
  );

  server.registerTool(
    'inspect_url',
    {
      title: 'Inspect URL',
      description:
        "Google's indexed version of one URL: index status and coverage, last crawl, canonical, robots.txt, sitemaps, referring URLs, rich results, AMP. Only the indexed version: this can't test the live page or request indexing (Google offers neither in its API). Quota: 2,000 a day per property.",
      inputSchema: z.object({
        siteUrl,
        inspectionUrl: z
          .string()
          .url()
          .max(2048)
          .describe('The URL to inspect; it must be inside the property.'),
        languageCode: z
          .string()
          .max(35)
          .optional()
          .describe('Language of the messages, e.g. "en-US" (default).'),
      }),
      annotations: READ,
    },
    (args) => call('POST', '/v1/urlInspection/index:inspect', args),
  );

  return server;
}

/** Google's error answer in plain words (no token or request ever appears in it). */
export function apiError(status: number, raw: string): string {
  let message: string;
  let reason = '';
  try {
    const e = (
      JSON.parse(raw) as {
        error?: {
          message?: string;
          status?: string;
          errors?: { reason?: string }[];
          details?: { reason?: string }[];
        };
      }
    ).error;
    message = e?.message ?? '';
    reason = e?.details?.find((d) => d.reason)?.reason ?? e?.errors?.[0]?.reason ?? e?.status ?? '';
  } catch {
    message = raw.slice(0, 300);
  }
  if (status === 403 && /SERVICE_DISABLED|accessNotConfigured/i.test(`${reason} ${message}`)) {
    return "The Search Console API isn't enabled for Pocket Agent's Google app yet. This is on Pocket Agent's side, not yours; try again later.";
  }
  if (status === 429 || /quota|rateLimit/i.test(reason)) {
    return `Google's Search Console quota was reached (${message || 'too many requests'}). Wait a while and try again; URL inspection allows 2,000 a day and 600 a minute per property.`;
  }
  if (status === 403) {
    return `Google refused (403): ${message || 'this account has no permission for that property'}. Check the property with list_sites: it must be spelled exactly as listed, and changes need owner or full permission.`;
  }
  if (status === 404) return `Not found (404): ${message || 'no such property or sitemap for this account'}.`;
  return `Search Console API error ${status}: ${message || 'no details'}`;
}
