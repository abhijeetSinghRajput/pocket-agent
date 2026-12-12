import { readFileSync } from 'node:fs';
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
import type { Device } from '../generated/prisma/client.js';
import { catalogFlags, managedGoogleAvailable } from './service.js';
import { managedGoogleConfigured } from './google-broker.js';
import type { NotifyServices } from '../notifications/service.js';

/**
 * The connector directory (Milestones 9.2, 9.3). Pocket Agent's verified connectors come from its own registry; the
 * community list is hand-picked: popular remote MCP servers (Streamable HTTP, fixed public https address) that
 * answered a health check, one service each, with categories (assets/connector-directory.json, icons in
 * assets/connector-icons). The list comes from Claude's verified connectors, so a server picked from it is added
 * trusted (the server checks the address is the listing's); an address typed by hand stays untrusted.
 */

type Services = NotifyServices;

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

// ---------------------------------------------------------------- verified connectors

/** Hosts of every active registry connector: community copies of them are folded into the verified entry. */
export const FOLD_HOSTS: ReadonlySet<string> = new Set(ACTIVE_CONNECTORS.flatMap((d) => [...d.match.hosts]));

function matches(search: string, ...fields: Array<string | undefined>): boolean {
  if (!search) return true;
  const s = search.toLowerCase();
  return fields.some((f) => f?.toLowerCase().includes(s));
}

/**
 * The verified connectors: the ones this PC can add from the phone (catalog v2 rules: switches, bound completion,
 * agent version), then any other listed connector the server holds back, as set up on the PC (Browse, 9.3: so it
 * is still found, and shows as connected when the PC has it).
 */
export function verifiedEntries(
  ctx: Pick<Services, 'env'>,
  device: Pick<Device, 'agentVersion' | 'platform'>,
  search: string,
): DirectoryEntry[] {
  const offered = offeredEntries(ctx, device, search);
  const listed = new Set(offered.map((e) => e.template));
  const heldBack: DirectoryEntry[] = ACTIVE_CONNECTORS.filter(
    (d) =>
      d.kind === 'service' &&
      d.catalog &&
      !listed.has(d.catalog.template) &&
      matches(search, d.name, d.catalog.description, d.id),
  ).map((d) => {
    const website = cleanHttps(d.website);
    return {
      id: `pa:${d.id}`,
      source: 'verified' as const,
      access: 'pc_only' as const,
      title: d.catalog!.title,
      description: d.catalog!.description,
      connector: d.id,
      template: d.catalog!.template,
      ...(website ? { website } : {}),
      pc: { command: `pocket-agent mcp add-template ${d.catalog!.template}`, fillIn: [], secrets: [] },
    };
  });
  return [...offered, ...heldBack];
}

function offeredEntries(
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

// ---------------------------------------------------------------- the hand-picked community list

const ASSETS = new URL('../../assets/', import.meta.url);

const CuratedFile = z.object({
  groups: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      categories: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  ),
  connectors: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9-]{1,100}$/),
      title: z.string(),
      description: z.string(),
      publisher: z.string(),
      url: z.string(),
      signIn: z.enum(['oauth', 'api_key', 'none', 'unknown']),
      docs: z.string().optional(),
      categories: z.array(z.string()),
      interactive: z.boolean(),
      icon: z.boolean(),
    }),
  ),
  /**
   * Server host → icon, for every icon there is, also of servers left out of the list (sign-in refused): a
   * connection added earlier keeps its icon in the integrations list.
   */
  iconHosts: z.record(z.string().regex(/^[a-z0-9.-]{1,253}$/), z.string().regex(/^[a-z0-9-]{1,100}$/)),
});

interface Curated {
  entry: DirectoryEntry;
  categories: ReadonlySet<string>;
  /** Normalised title, and the title, description and publisher together, for search. */
  name: string;
  text: string;
  nameGrams: ReadonlyArray<ReadonlySet<string>>;
  textGrams: ReadonlyArray<ReadonlySet<string>>;
}

/** Lower case, accents removed, anything but letters and digits as single spaces. */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function trigrams(word: string): Set<string> {
  const padded = `  ${word} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  return out;
}

const gramsOf = (text: string) => (text ? text.split(' ').map(trigrams) : []);

/**
 * How well a query word matches the best word of a text, 0–1: the share of the query word's trigrams found in it
 * (like pg_trgm's word_similarity). "slakc" → "slack" 0.5, "gogle" → "google" 0.83.
 */
export function wordSimilarity(word: string, words: ReadonlyArray<ReadonlySet<string>>): number {
  const grams = trigrams(word);
  let best = 0;
  for (const other of words) {
    let common = 0;
    for (const g of grams) if (other.has(g)) common++;
    best = Math.max(best, common / grams.size);
  }
  return best;
}

/** A query word matches: as a word prefix when shorter than 3 letters, else as part of the text or fuzzily. */
const FUZZY = 0.45;
function wordMatches(word: string, c: Curated): boolean {
  if (word.length < 3) return ` ${c.text}`.includes(` ${word}`);
  return c.text.includes(word) || wordSimilarity(word, c.textGrams) >= FUZZY;
}

function score(words: string[], phrase: string, c: Curated): number {
  let total = phrase === c.name ? 10 : c.name.startsWith(phrase) ? 4 : 0;
  for (const w of words) total += 2 * wordSimilarity(w, c.nameGrams) + wordSimilarity(w, c.textGrams);
  return total;
}

/** A query parameter that looks like a key, token or tracking id (e.g. `?tracker=zpka_…`, `?api_key=…`). */
export function hasCredentialParam(url: string): boolean {
  const { searchParams } = new URL(url);
  for (const [name, value] of searchParams)
    if (/key|token|secret|tracker|signature|password|auth/i.test(name) || /^(zpka|sk|pk)_/i.test(value))
      return true;
  return false;
}

function loadCurated(): {
  list: Curated[];
  groups: NonNullable<ConnectorDirectoryResponse['groups']>;
  iconHosts: ReadonlyMap<string, string>;
} {
  const file = CuratedFile.parse(
    JSON.parse(readFileSync(new URL('connector-directory.json', ASSETS), 'utf8')),
  );
  const list: Curated[] = [];
  for (const c of file.connectors) {
    const url = cleanHttps(c.url);
    // An address carrying a key in its query string is someone's credential: never listed.
    if (!url || hasCredentialParam(url)) continue;
    // A copy of a verified connector's server: the verified entry stands for it (the PC refuses it as custom too).
    if (FOLD_HOSTS.has(mcpHost(url)!)) continue;
    const website = cleanHttps(c.docs);
    const entry: DirectoryEntry = {
      id: `mcp:${c.id}`,
      source: 'community',
      access: c.signIn === 'api_key' ? 'needs_key' : 'connect',
      title: cleanText(c.title, 100),
      description: cleanText(c.description, 300),
      remote: { url, transport: 'streamable-http' },
      ...(website ? { website } : {}),
      publisher: cleanText(c.publisher, 100),
      ...(c.icon ? { icon: c.id } : {}),
      categories: c.categories,
      signIn: c.signIn,
      interactive: c.interactive,
    };
    const name = normalize(c.title);
    const text = normalize(`${c.title} ${c.description} ${c.publisher}`);
    list.push({
      entry,
      categories: new Set(c.categories),
      name,
      text,
      nameGrams: gramsOf(name),
      textGrams: gramsOf(text),
    });
  }
  const groups = file.groups
    .map((g) => ({
      id: g.id,
      name: g.name,
      categories: g.categories
        .map((cat) => ({ ...cat, count: list.filter((c) => c.categories.has(cat.id)).length }))
        .filter((cat) => cat.count > 0),
    }))
    .filter((g) => g.categories.length > 0);
  return { list, groups, iconHosts: new Map(Object.entries(file.iconHosts)) };
}

let curated: ReturnType<typeof loadCurated> | null = null;
/** The hand-picked list, read once. */
export const curatedDirectory = () => (curated ??= loadCurated());

/** A connector icon's file, if the list has one by that name. */
export function curatedIconPath(id: string): URL | null {
  if (!/^[a-z0-9-]{1,100}$/.test(id)) return null;
  const { list, iconHosts } = curatedDirectory();
  const known = list.some((c) => c.entry.icon === id) || [...iconHosts.values()].includes(id);
  return known ? new URL(`connector-icons/${id}.png`, ASSETS) : null;
}

/**
 * The icon of a server at this host (9.3: a server added from Browse keeps its icon in the integrations list, also
 * after it left the list), or null.
 */
export function curatedIconForHost(host: string): URL | null {
  const h = host.toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/.test(h)) return null;
  const icon = curatedDirectory().iconHosts.get(h);
  return icon ? new URL(`connector-icons/${icon}.png`, ASSETS) : null;
}

/**
 * The Browse listing a server address belongs to (the same host), or null. The list is taken from Claude's verified
 * connectors (owner, 2026-12-12), so a server from it is added trusted.
 */
export function listingForUrl(url: string): DirectoryEntry | null {
  const host = mcpHost(url);
  if (!host) return null;
  return (
    curatedDirectory().list.find((c) => c.entry.remote && mcpHost(c.entry.remote.url) === host)?.entry ?? null
  );
}

/** A Browse listing by its id (`mcp:<id>`), or null. */
export function listingById(id: string): DirectoryEntry | null {
  return curatedDirectory().list.find((c) => c.entry.id === id)?.entry ?? null;
}

/** The community entries for a search and category, best match first ("Most used first" without a search). */
export function curatedEntries(search: string, category?: string): DirectoryEntry[] {
  const phrase = normalize(search);
  const words = phrase ? [...new Set(phrase.split(' '))].slice(0, 8) : [];
  const { list } = curatedDirectory();
  const found = list.filter(
    (c) => (!category || c.categories.has(category)) && words.every((w) => wordMatches(w, c)),
  );
  if (!words.length) return found.map((c) => c.entry);
  return found
    .map((c, rank) => ({ c, rank, score: score(words, phrase, c) }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .map((x) => x.c.entry);
}

// ---------------------------------------------------------------- cursors

const Cursor = z.object({
  o: z.number().int().min(1).max(100_000),
  s: z.string().max(80),
  c: z.string().max(100),
});

export const encodeCursor = (offset: number, search: string, category = '') =>
  `d1.${Buffer.from(JSON.stringify({ o: offset, s: search, c: category })).toString('base64url')}`;

/** The offset inside our cursor, if it is well-formed and belongs to this search and category; else null. */
export function decodeCursor(cursor: string, search: string, category = ''): number | null {
  if (!cursor.startsWith('d1.')) return null;
  try {
    const c = Cursor.safeParse(JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString('utf8')));
    return c.success && c.data.s === search && c.data.c === category ? c.data.o : null;
  } catch {
    return null;
  }
}

/**
 * One page of the directory. The first page starts with the verified connectors that match (none in a category:
 * they have none) and carries the category groups; community entries follow, page by page. An invalid cursor is
 * refused (`null`).
 */
export async function connectorDirectory(
  ctx: Pick<Services, 'env'>,
  device: Pick<Device, 'agentVersion' | 'platform'>,
  q: ConnectorDirectoryQuery,
): Promise<ConnectorDirectoryResponse | null> {
  const search = q.search ?? '';
  const category = q.category ?? '';
  let offset = 0;
  if (q.cursor !== undefined) {
    const decoded = decodeCursor(q.cursor, search, category);
    if (decoded === null) return null;
    offset = decoded;
  }
  const first = q.cursor === undefined;
  const items: DirectoryEntry[] = first && !category ? verifiedEntries(ctx, device, search) : [];
  if (ctx.env.CONNECTOR_DIRECTORY === 'off') return { items, nextCursor: null, community: 'off' };
  const all = curatedEntries(search, category || undefined);
  const page = all.slice(offset, offset + q.limit);
  items.push(...page);
  const next = offset + page.length;
  return {
    items,
    nextCursor: next < all.length ? encodeCursor(next, search, category) : null,
    community: 'ok',
    ...(first ? { groups: curatedDirectory().groups } : {}),
  };
}
