import type { AuthSummary, CatalogEntry, CatalogEntryV2 } from '@pocket-agent/protocol';
import { authSummary } from './mcp-catalog.js';
import { ACTIVE_CONNECTORS } from './mcp-registry.js';

/**
 * How the phone connects a connector (Milestone 8.5), as pure rules shared by the apps. One simple flow on screen,
 * many underneath: a managed provider's sign-in (Pocket Agent's own Google app), a browser sign-in found by MCP
 * discovery, a device code, a pasted key or token, nothing at all, or set up on the PC only. The registry's auth
 * strategies decide which; nothing here assumes every server does OAuth.
 */

// ---------------------------------------------------------------- bound browser sign-in (M8.1 addendum v3)

export const OAUTH_LAUNCH_PATH = '/integrations/oauth/launch';
export const OAUTH_RETURN_PATH = 'integrations/oauth-return';
const RANDOM_256 = /^[A-Za-z0-9_-]{43}$/;

/** Where the server's consent result returns the browser to: the app's own scheme, fixed. */
export const oauthReturnUrl = (scheme: string) => `${scheme}://${OAUTH_RETURN_PATH}`;

/**
 * A launch link the app may open: https, on the app's own API origin, the launch path, and nothing but a well-formed
 * one-time token. In bound mode the app never opens a provider's address itself.
 */
export function isLaunchUrl(value: unknown, apiUrl: string): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let u: URL;
  let api: URL;
  try {
    u = new URL(value);
    api = new URL(apiUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.origin !== api.origin || u.pathname !== OAUTH_LAUNCH_PATH) return false;
  if (u.username || u.password || u.hash) return false;
  const keys = [...u.searchParams.keys()];
  return keys.length === 1 && keys[0] === 't' && RANDOM_256.test(u.searchParams.get('t') ?? '');
}

/** The handle in the consent result's return address, or null for anything else (any other link is ignored). */
export function handleFromReturn(url: unknown, scheme: string): string | null {
  if (typeof url !== 'string' || url.length > 512) return null;
  const prefix = `${oauthReturnUrl(scheme)}?`;
  if (!url.startsWith(prefix)) return null;
  const q = new URLSearchParams(url.slice(prefix.length).split('#')[0]);
  const keys = [...q.keys()];
  const handle = q.get('handle') ?? '';
  return keys.length === 1 && keys[0] === 'handle' && RANDOM_256.test(handle) ? handle : null;
}

// ---------------------------------------------------------------- how a catalog entry connects

/** One catalog entry, whichever catalog the server sent (v1 entries get their registry auth). */
export type ConnectEntry = Pick<
  CatalogEntryV2,
  'template' | 'connector' | 'title' | 'description' | 'fromPhone'
> & {
  auth: AuthSummary[];
};

/** Catalog v1 or v2 → one shape. v1 lists only known templates, so each maps to its registry connector. */
export function catalogEntries(catalog: readonly (CatalogEntry | CatalogEntryV2)[]): ConnectEntry[] {
  return catalog.map((e) => {
    if ('auth' in e) {
      return {
        template: e.template,
        connector: e.connector,
        title: e.title,
        description: e.description,
        fromPhone: e.fromPhone,
        auth: e.auth,
      };
    }
    const def = ACTIVE_CONNECTORS.find((d) => d.catalog?.template === e.template);
    return {
      template: e.template,
      connector: def?.id ?? null,
      title: e.title,
      description: e.description,
      fromPhone: e.fromPhone,
      auth: def ? authSummary(def.auth) : [{ kind: 'discover' }, { kind: 'manual' }],
    };
  });
}

export type ConnectMethod =
  /** Pocket Agent's own app for this provider (bound browser sign-in through the server's broker). */
  | { kind: 'managed'; provider: 'google'; available: boolean }
  /** A shared public client: a code shown on the phone, approved on the provider's site. */
  | { kind: 'device' }
  /** MCP discovery: the PC finds out after adding; a browser sign-in if the server offers one, else a key. */
  | { kind: 'discover' }
  /** A key or token the service gives you. */
  | { kind: 'token' }
  | { kind: 'none' }
  /** Added on the PC only (e.g. Filesystem: folders are never chosen from the phone). */
  | { kind: 'pc_only' };

/**
 * The first strategy the phone can use, in the registry's order. A managed provider not usable with this PC
 * (`managed[provider] === false`: not Windows, agent too old, or not configured) stays first but `available: false`,
 * so the screen can say why; the connection screen then offers what's left (the PC's own client, a key).
 */
export function connectMethod(
  entry: Pick<ConnectEntry, 'fromPhone' | 'auth'>,
  managed: Partial<Record<'google', boolean>> = {},
): ConnectMethod {
  if (!entry.fromPhone) return { kind: 'pc_only' };
  for (const s of entry.auth) {
    if (s.kind === 'managed' && s.provider) {
      return { kind: 'managed', provider: s.provider, available: managed[s.provider] !== false };
    }
    if (s.kind === 'shared') return { kind: 'device' };
    if (s.kind === 'discover') return { kind: 'discover' };
    if (s.kind === 'manual' && !s.unsupported) return { kind: 'token' };
    if (s.kind === 'none') return { kind: 'none' };
  }
  return { kind: 'token' };
}

/** A few words for the catalog row: how this connector is connected. */
export function connectMethodLabel(m: ConnectMethod): string {
  switch (m.kind) {
    case 'managed':
      return m.available ? 'Sign in with Google' : 'Google sign-in isn’t available with this PC yet';
    case 'device':
      return 'Sign in with a code';
    case 'discover':
      return 'Sign-in or key, found when added';
    case 'token':
      return 'Key or token';
    case 'none':
      return 'No sign-in needed';
    case 'pc_only':
      return 'Set up on your PC';
  }
}
