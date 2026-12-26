import type { CallToolResult } from '@modelcontextprotocol/client';

/**
 * Which account a connection is signed in to, asked of the server itself. Google and GitHub say
 * who signed in with their tokens; most other MCP servers don't (no id token, and their OAuth token
 * is only good for the MCP server, not the service's public API). Each of those has a read-only
 * tool that answers it: the account's email, name or organisation, shown in the app as the
 * connection's identity (display only, never used to tell accounts apart).
 */
export interface WhoAmI {
  tool: string;
  args?: Record<string, unknown>;
  /** Paths tried in order for the words shown ("Signed in as …"). */
  display: ReadonlyArray<ReadonlyArray<string | number>>;
  email?: ReadonlyArray<string | number>;
  name?: ReadonlyArray<string | number>;
  avatar?: ReadonlyArray<string | number>;
}

const RECIPES: Record<string, WhoAmI> = {
  vercel: {
    tool: 'get_auth_user',
    display: [['user', 'email'], ['user', 'username']],
    email: ['user', 'email'],
    name: ['user', 'name'],
    avatar: ['user', 'avatar'],
  },
  notion: {
    tool: 'notion-get-self',
    display: [['user', 'email'], ['user', 'name'], ['workspace', 'name']],
    email: ['user', 'email'],
    name: ['user', 'name'],
  },
  supabase: { tool: 'list_organizations', display: [['organizations', 0, 'name']] },
  neon: { tool: 'list_organizations', display: [['data', 0, 'name']] },
  netlify: {
    tool: 'netlify-user-services-reader',
    args: { selectSchema: { operation: 'get-user', params: {} } },
    display: [['email']],
    email: ['email'],
    name: ['full_name'],
    avatar: ['avatar_url'],
  },
};

/** The servers' hosts: a connection added by address stores `remote:<host>` as its provider. */
const HOSTS: Record<string, keyof typeof RECIPES> = {
  'mcp.vercel.com': 'vercel',
  'mcp.notion.com': 'notion',
  'mcp.supabase.com': 'supabase',
  'mcp.neon.tech': 'neon',
  'mcp.netlify.com': 'netlify',
};

/**
 * The recipe for a connection's provider, if its server can say who signed in: a directory id ("vercel",
 * "remote:vercel") or the `remote:<host>` a server added by address stores ("remote:mcp.vercel.com": Vercel,
 * Netlify, Neon and Supabase are directory entries, not registry connectors, so that is all they ever have).
 */
export function whoAmIFor(connectorId: string | null | undefined): WhoAmI | null {
  if (!connectorId) return null;
  const bare = connectorId.replace(/^remote:/, '').toLowerCase();
  return RECIPES[bare] ?? RECIPES[HOSTS[bare] ?? ''] ?? null;
}

export interface WhoAmIAnswer {
  display: string;
  profile?: { name?: string; email?: string; avatarUrl?: string };
}

/** The tool's answer as words for the app, or null when it says nothing usable. */
export function parseWhoAmI(recipe: WhoAmI, result: CallToolResult): WhoAmIAnswer | null {
  if (result.isError) return null;
  const data = dataOf(result);
  if (data === null) return null;
  const str = (path: ReadonlyArray<string | number> | undefined, max = 200): string | undefined => {
    if (!path) return undefined;
    const v = at(data, path) ?? at(data, ['result', ...path]);
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
  };
  const display = recipe.display.map((p) => str(p)).find((v) => v !== undefined);
  if (!display) return null;
  const email = str(recipe.email);
  const name = str(recipe.name);
  const avatar = str(recipe.avatar, 1000);
  const profile = {
    ...(name ? { name } : {}),
    ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : {}),
    ...(avatar && /^https:\/\//.test(avatar) ? { avatarUrl: avatar } : {}),
  };
  return { display, ...(Object.keys(profile).length ? { profile } : {}) };
}

/** The JSON a tool answered with: its structured content, else its first text part parsed (twice, when that is a JSON string). */
function dataOf(result: CallToolResult): unknown {
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (structured && typeof structured === 'object') return structured;
  for (const part of result.content ?? []) {
    if (part.type !== 'text') continue;
    let v: unknown = part.text;
    for (let i = 0; i < 2 && typeof v === 'string'; i++) {
      try {
        v = JSON.parse(v);
      } catch {
        return null;
      }
    }
    return v;
  }
  return null;
}

function at(v: unknown, path: ReadonlyArray<string | number>): unknown {
  let cur: unknown = v;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
}
