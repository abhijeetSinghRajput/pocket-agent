import { createHash } from 'node:crypto';
import {
  ACTIVE_CONNECTORS,
  catalogEntries,
  catalogV2,
  connectMethod,
  connectorById,
  mcpHost,
} from '@pocket-agent/core';
import type {
  ConnectorDirectoryQuery,
  ConnectorDirectoryResponse,
  DirectoryAccess,
  DirectoryEntry,
} from '@pocket-agent/protocol';
import { z } from 'zod';
import { redisKey } from '../context.js';
import type { Device } from '../generated/prisma/client.js';
import { catalogFlags, managedGoogleAvailable } from './service.js';
import { managedGoogleConfigured } from './google-broker.js';
import type { NotifyServices } from '../notifications/service.js';

/**
 * The connector directory (Milestone 9.2). Pocket Agent's verified connectors come from its own registry; community
 * servers come from the official MCP Registry, for discovery only. The registry is fetched here, never by the app,
 * one cached page at a time (it lists tens of thousands of servers), and everything it says is treated as untrusted:
 * validated, cleaned, and classified by what Pocket Agent can actually do with it.
 */

type Services = NotifyServices;

export const DEFAULT_MCP_REGISTRY = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const PAGE_TTL_S = 3600;
/** After a failed fetch, the registry isn't asked again for a minute (cached pages are still served). */
const DOWN_TTL_S = 60;
const MAX_REGISTRY_BYTES = 2_000_000;
/** Registry pages fetched for one directory page, at most (entries we can't use are skipped, not counted). */
const MAX_FETCHES = 3;

// ---------------------------------------------------------------- cleaning external text and links

/** Control characters, zero-width and bidirectional overrides: never shown (they can disguise text). */
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const s = value.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A public https link on the standard port, without credentials or a literal IP address; else nothing. */
export function cleanHttps(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300 || /\s/.test(value)) return undefined;
  const host = mcpHost(value);
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost')) return undefined;
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return undefined;
  try {
    return new URL(value).toString();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- the registry's format (lenient: unknown fields are ignored)

const Arg = z.object({
  type: z.string(),
  name: z.string().optional(),
  value: z.string().optional(),
  default: z.string().optional(),
  isRequired: z.boolean().optional(),
});
const EnvVar = z.object({
  name: z.string(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  default: z.string().optional(),
});
const RegistryServer = z.object({
  server: z.object({
    name: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    websiteUrl: z.string().optional(),
    repository: z.object({ url: z.string().optional() }).optional(),
    remotes: z
      .array(
        z.object({
          type: z.string(),
          url: z.string(),
          headers: z.array(z.object({ name: z.string(), isRequired: z.boolean().optional() })).optional(),
        }),
      )
      .optional(),
    packages: z
      .array(
        z.object({
          registryType: z.string(),
          identifier: z.string(),
          version: z.string().optional(),
          transport: z.object({ type: z.string() }).optional(),
          runtimeArguments: z.array(Arg).optional(),
          packageArguments: z.array(Arg).optional(),
          environmentVariables: z.array(EnvVar).optional(),
        }),
      )
      .optional(),
  }),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
type RegistryServer = z.infer<typeof RegistryServer>;

const REGISTRY_NAME = /^[A-Za-z0-9.-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** One argument of a command the owner copies: no spaces, quotes or shell characters. */
const TOKEN = /^[A-Za-z0-9@._/:=+~^-]{1,200}$/;
const NPM = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PYPI = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const OCI = /^[a-z0-9][a-z0-9._/:@-]{0,199}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/**
 * A PC id from a registry name: the server's own name, then its publisher, so common names don't collide with a
 * connection already on the PC (`io.github.acme/weather-mcp` → `weather_mcp_acme`, `ai.smithery/notion` →
 * `notion_smithery`). Deterministic, and always what `mcp add` accepts: 2–32 lower-case letters, digits or _,
 * starting with a letter. The publisher (the namespace's last part, up to 12 characters) is left out only when the
 * name already contains it.
 */
export function cliId(name: string): string {
  const [namespace = '', server = name] = name.includes('/') ? name.split('/', 2) : ['', name];
  let base = slug(server);
  if (!/^[a-z]/.test(base)) base = `mcp_${base}`.replace(/_+$/, '');
  const publisher = slug(namespace.split('.').pop() ?? '')
    .slice(0, 12)
    .replace(/_+$/, '');
  const named = publisher && !base.split('_').includes(publisher) ? publisher : '';
  const room = named ? 32 - named.length - 1 : 32;
  // A name too long to keep whole gets a short hash of the full registry name, so two long names that start alike
  // (same publisher) still get different ids.
  const cut = base.length > room;
  const hash = cut ? `_${createHash('sha256').update(name).digest('hex').slice(0, 4)}` : '';
  const head = base.slice(0, room - hash.length).replace(/_+$/, '') || 'mcp';
  const id = named ? `${head}${hash}_${named}` : `${head}${hash}`;
  return id.length >= 2 ? id : `${id}_mcp`;
}

type PcSetup = NonNullable<DirectoryEntry['pc']>;

/** Arguments with fixed values become `--arg`; one the owner would have to type (required, no value) rules it out. */
function fixedArgs(args: z.infer<typeof Arg>[] | undefined): string[] | null {
  const out: string[] = [];
  for (const a of args ?? []) {
    const value = a.value ?? a.default;
    if (value === undefined) {
      if (a.isRequired) return null;
      continue;
    }
    if (a.type === 'named') {
      if (!a.name || !TOKEN.test(a.name)) return null;
      out.push(a.name);
    }
    if (!TOKEN.test(value)) return null;
    out.push(value);
  }
  return out;
}

/** The exact `pocket-agent mcp add` command for a stdio package (npm, PyPI, Docker); null if it can't be exact. */
export function packageSetup(
  id: string,
  pkg: NonNullable<RegistryServer['server']['packages']>[number],
): PcSetup | null {
  if (pkg.transport && pkg.transport.type !== 'stdio') return null;
  const version = pkg.version && VERSION.test(pkg.version) ? pkg.version : undefined;
  const runtime = fixedArgs(pkg.runtimeArguments);
  const after = fixedArgs(pkg.packageArguments);
  if (!runtime || !after) return null;
  const env = (pkg.environmentVariables ?? []).filter((e) => e.isRequired);
  if (env.some((e) => !ENV.test(e.name))) return null;
  let command: string;
  let args: string[];
  if (pkg.registryType === 'npm') {
    if (!NPM.test(pkg.identifier) || pkg.identifier.length > 214) return null;
    command = 'npx';
    // npx needs -y to run without asking; a package that lists it (or --yes) among its own runtime arguments
    // already has it, and those arguments are kept as they are.
    const yes = runtime.includes('-y') || runtime.includes('--yes') ? [] : ['-y'];
    args = [...yes, ...runtime, version ? `${pkg.identifier}@${version}` : pkg.identifier];
  } else if (pkg.registryType === 'pypi') {
    if (!PYPI.test(pkg.identifier)) return null;
    command = 'uvx';
    args = [...runtime, version ? `${pkg.identifier}==${version}` : pkg.identifier];
  } else if (pkg.registryType === 'oci') {
    if (!OCI.test(pkg.identifier)) return null;
    const tagged = /[:@][^/]*$/.test(pkg.identifier);
    const image = tagged || !version ? pkg.identifier : `${pkg.identifier}:${version}`;
    // Docker passes on only the variables it is told about.
    command = 'docker';
    args = ['run', '-i', '--rm', ...env.flatMap((e) => ['-e', e.name]), ...runtime, image];
  } else return null;
  args.push(...after);
  if (!args.every((a) => TOKEN.test(a))) return null;
  const parts = [
    'pocket-agent',
    'mcp',
    'add',
    id,
    '--command',
    command,
    ...args.flatMap((a) => ['--arg', a]),
  ];
  const fillIn: string[] = [];
  const secrets: string[] = [];
  for (const e of env) {
    if (e.isSecret) {
      parts.push('--secret-env', e.name);
      secrets.push(e.name);
    } else if (e.default !== undefined && TOKEN.test(e.default)) {
      parts.push('--env', `${e.name}=${e.default}`);
    } else {
      parts.push('--env', `${e.name}=REPLACE_ME`);
      fillIn.push(e.name);
    }
  }
  return { command: parts.join(' '), fillIn, secrets };
}

/**
 * One registry server as a directory entry, or null when Pocket Agent can't offer it honestly: inactive, malformed,
 * a copy of a verified connector's own server (`foldHosts`), or with no address or package it can connect exactly.
 */
export function communityEntry(raw: unknown, foldHosts: ReadonlySet<string>): DirectoryEntry | null {
  const parsed = RegistryServer.safeParse(raw);
  if (!parsed.success) return null;
  const { server, _meta } = parsed.data;
  if (!REGISTRY_NAME.test(server.name)) return null;
  const official = _meta?.['io.modelcontextprotocol.registry/official'] as { status?: unknown } | undefined;
  if (official?.status !== undefined && official.status !== 'active') return null;
  const title = cleanText(server.title, 100) || cleanText(server.name.split('/').pop(), 100);
  if (!title) return null;
  const base = {
    id: `mcp:${server.name}`,
    source: 'community' as const,
    title,
    description: cleanText(server.description, 300),
    ...(cleanHttps(server.websiteUrl) ? { website: cleanHttps(server.websiteUrl)! } : {}),
    ...(cleanHttps(server.repository?.url) ? { repository: cleanHttps(server.repository?.url)! } : {}),
  };
  const id = cliId(server.name);

  // A remote server: the newer transport first. Template addresses ({host}) can't be connected as they are.
  const remotes = [...(server.remotes ?? [])].sort(
    (a, b) => Number(b.type === 'streamable-http') - Number(a.type === 'streamable-http'),
  );
  for (const r of remotes) {
    if (r.type !== 'streamable-http' && r.type !== 'sse') continue;
    if (r.url.includes('{')) continue;
    const url = cleanHttps(r.url);
    if (!url) continue;
    const host = mcpHost(url)!;
    // A copy of a verified connector's server: the verified entry stands for it (the PC refuses it as custom too).
    if (foldHosts.has(host)) return null;
    const keys = (r.headers ?? []).filter((h) => h.isRequired).map((h) => h.name);
    if (!keys.every((k) => HEADER.test(k))) continue;
    // The phone can add Streamable HTTP servers and set an Authorization token; anything else is set up on the PC.
    const phone = r.type === 'streamable-http' && keys.every((k) => k.toLowerCase() === 'authorization');
    if (phone) {
      const access: DirectoryAccess = keys.length ? 'needs_key' : 'connect';
      return {
        ...base,
        access,
        remote: { url, transport: 'streamable-http' },
        ...(keys.length ? { keys } : {}),
      };
    }
    const parts = ['pocket-agent', 'mcp', 'add', id, '--url', url];
    if (r.type === 'sse') parts.push('--sse');
    for (const k of keys) parts.push('--secret-header', k);
    return {
      ...base,
      access: 'pc_only',
      remote: { url, transport: r.type },
      ...(keys.length ? { keys } : {}),
      pc: { command: parts.join(' '), fillIn: [], secrets: keys },
    };
  }

  // A package run on the PC: only with an exact command (never installed or run from the phone).
  for (const pkg of server.packages ?? []) {
    const pc = packageSetup(id, pkg);
    if (pc) return { ...base, access: 'pc_only', pc };
  }
  return null;
}

// ---------------------------------------------------------------- verified connectors

/** Hosts of every active registry connector: community copies of them are folded into the verified entry. */
export const FOLD_HOSTS: ReadonlySet<string> = new Set(ACTIVE_CONNECTORS.flatMap((d) => [...d.match.hosts]));

function matches(search: string, ...fields: Array<string | undefined>): boolean {
  if (!search) return true;
  const s = search.toLowerCase();
  return fields.some((f) => f?.toLowerCase().includes(s));
}

/** The verified connectors this PC can add (catalog v2 rules: switches, bound completion, agent version). */
export function verifiedEntries(
  ctx: Pick<Services, 'env'>,
  device: Pick<Device, 'agentVersion' | 'platform'>,
  search: string,
): DirectoryEntry[] {
  const managed = { google: managedGoogleAvailable(device as Device, managedGoogleConfigured(ctx)) };
  return catalogEntries(
    catalogV2({
      flags: catalogFlags(ctx.env),
      boundCompletionRequired: ctx.env.OAUTH_BOUND_COMPLETION_REQUIRED,
      agentVersion: device.agentVersion ?? '0.0.0',
    }),
  )
    .filter((e) => e.connector !== null && matches(search, e.title, e.description, e.connector ?? undefined))
    .map((e) => {
      const def = connectorById(e.connector);
      const method = connectMethod(e, managed);
      const access: DirectoryAccess =
        method.kind === 'pc_only' ? 'pc_only' : method.kind === 'token' ? 'needs_key' : 'connect';
      const website = cleanHttps(def?.website);
      return {
        id: `pa:${e.connector}`,
        source: 'verified' as const,
        access,
        title: e.title,
        description: e.description,
        connector: e.connector!,
        template: e.template,
        auth: e.auth,
        ...(website ? { website } : {}),
        ...(access === 'pc_only'
          ? {
              pc: {
                command:
                  e.template === 'filesystem'
                    ? 'pocket-agent mcp add-template filesystem --folder FOLDER_PATH'
                    : `pocket-agent mcp add-template ${e.template}`,
                fillIn: e.template === 'filesystem' ? ['FOLDER_PATH'] : [],
                secrets: [],
              },
            }
          : {}),
      };
    });
}

// ---------------------------------------------------------------- the registry, one cached page at a time

interface CachedPage {
  entries: DirectoryEntry[];
  next: string | null;
}

const CURSOR = /^[A-Za-z0-9._~/@:+-]{1,300}$/;
const Cursor = z.object({ r: z.string().regex(CURSOR), s: z.string().max(80) });

export const encodeCursor = (registryCursor: string, search: string) =>
  `c1.${Buffer.from(JSON.stringify({ r: registryCursor, s: search })).toString('base64url')}`;

/** The registry cursor inside ours, if it is well-formed and belongs to this search; else null. */
export function decodeCursor(cursor: string, search: string): string | null {
  if (!cursor.startsWith('c1.')) return null;
  try {
    const c = Cursor.safeParse(JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString('utf8')));
    return c.success && c.data.s === search ? c.data.r : null;
  } catch {
    return null;
  }
}

export class DirectoryError extends Error {}

async function registryPage(
  ctx: Pick<Services, 'env' | 'redis'>,
  base: string,
  search: string,
  cursor: string | null,
  limit: number,
  fetchFn: typeof fetch,
): Promise<CachedPage> {
  const key = redisKey(
    ctx,
    'mcp-directory',
    createHash('sha256')
      .update(`${search}\n${cursor ?? ''}\n${limit}`)
      .digest('hex'),
  );
  const cached = await ctx.redis.get(key);
  if (cached) return JSON.parse(cached) as CachedPage;
  const down = redisKey(ctx, 'mcp-directory', 'down');
  if (await ctx.redis.get(down)) throw new DirectoryError('registry recently unreachable');
  const url = new URL(base);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('version', 'latest');
  if (search) url.searchParams.set('search', search);
  if (cursor) url.searchParams.set('cursor', cursor);
  try {
    const res = await fetchFn(url, {
      headers: { accept: 'application/json', 'user-agent': 'PocketAgent-Directory/1' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new DirectoryError(`registry answered ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_REGISTRY_BYTES) throw new DirectoryError('registry page too large');
    const body = z
      .object({
        servers: z.array(z.unknown()).max(200),
        metadata: z.object({ nextCursor: z.string().nullish() }).partial().optional(),
      })
      .parse(JSON.parse(text));
    const next = body.metadata?.nextCursor ?? null;
    const page: CachedPage = {
      entries: body.servers
        .map((s) => communityEntry(s, FOLD_HOSTS))
        .filter((e): e is DirectoryEntry => e !== null),
      // A cursor we couldn't hand back safely ends the list here.
      next: next && CURSOR.test(next) ? next : null,
    };
    await ctx.redis.set(key, JSON.stringify(page), 'EX', PAGE_TTL_S);
    return page;
  } catch (err) {
    await ctx.redis.set(down, '1', 'EX', DOWN_TTL_S);
    throw err instanceof DirectoryError ? err : new DirectoryError('registry unreachable or malformed');
  }
}

/**
 * One page of the directory. The first page starts with the verified connectors that match; community entries
 * follow, page by page. If the registry can't be reached, verified entries are still listed (`community:
 * 'unavailable'`). An invalid cursor is refused (`null`).
 */
export async function connectorDirectory(
  ctx: Pick<Services, 'env' | 'redis'>,
  device: Pick<Device, 'agentVersion' | 'platform'>,
  q: ConnectorDirectoryQuery,
  fetchFn: typeof fetch = fetch,
): Promise<ConnectorDirectoryResponse | null> {
  const search = q.search ?? '';
  let registryCursor: string | null = null;
  if (q.cursor !== undefined) {
    registryCursor = decodeCursor(q.cursor, search);
    if (registryCursor === null) return null;
  }
  const items: DirectoryEntry[] = q.cursor === undefined ? verifiedEntries(ctx, device, search) : [];
  const base = ctx.env.MCP_REGISTRY_URL;
  if (base === 'off') return { items, nextCursor: null, community: 'off' };
  let community = 0;
  let next: string | null = registryCursor;
  try {
    for (let i = 0; i < MAX_FETCHES && community < q.limit; i++) {
      const page = await registryPage(ctx, base, search, next, q.limit, fetchFn);
      items.push(...page.entries);
      community += page.entries.length;
      next = page.next;
      if (!next) break;
    }
  } catch {
    // Nothing from the registry: verified entries only. Pages already gathered are kept, and the cursor points at
    // the page that failed, so scrolling on retries it.
    if (community === 0 && q.cursor === undefined)
      return { items, nextCursor: null, community: 'unavailable' };
    return {
      items,
      nextCursor: next ? encodeCursor(next, search) : null,
      community: community ? 'ok' : 'unavailable',
    };
  }
  return { items, nextCursor: next ? encodeCursor(next, search) : null, community: 'ok' };
}
