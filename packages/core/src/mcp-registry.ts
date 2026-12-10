import type { ProviderCapabilities } from '@pocket-agent/protocol';
import { BRANDS, type Brand } from './connector-brands.js';
import type { CredentialGuide, SharedSignIn } from './connection-guide.js';
import { mcpHost } from './mcp-host.js';

/**
 * The MCP connector registry (Milestone 8.1): every service and local program Pocket Agent knows,
 * in one reviewed list. The older lookups (`CONNECTORS`, `connectorFor`, `PROVIDER_CAPABILITIES`,
 * `PROVIDER_READ_TOOLS`, `sharedSignInFor`, `credentialGuideFor`) are derived from it and give the same results
 * as before. A service is matched only by a catalog template or an exact verified MCP host, never by what a server
 * says its name is.
 *
 * Add a connector: one entry here, reviewed like code; `validateRegistry` must report no problems.
 */

/** Scopes a strategy asks for. `required` must all be granted; nothing beyond required + optional may be. */
export interface ScopeSet {
  required: readonly string[];
  optional?: readonly string[];
  /** Said before the browser opens, in plain words. */
  note: string;
}

/** Sign-in apps Pocket Agent owns centrally (secret on the server, tokens only on the PC). */
export type ManagedProviderId = 'google';

/**
 * How a connector authenticates, in order of preference (OAuth first). The first usable strategy wins; a key or
 * token (`manual`) is the fallback, last, unless the service can't accept one (`unsupported` says why).
 */
export type AuthStrategy =
  | { kind: 'none' }
  /** Pocket Agent's own app for this provider, through the server's broker. */
  | { kind: 'managed'; provider: ManagedProviderId; scopes: ScopeSet }
  /** A shared public client (the connector's `sharedSignIn` holds its client id and endpoints). */
  | { kind: 'shared' }
  /** The MCP authorization spec: Protected Resource Metadata → Authorization Server → a client (CIMD / DCR). */
  | { kind: 'discover'; scopes?: ScopeSet }
  | { kind: 'manual'; unsupported?: string };

export type ManagedStrategy = Extract<AuthStrategy, { kind: 'managed' }>;

export interface ManagedProvider {
  id: ManagedProviderId;
  /** The authorization server's issuer: discovery naming it on any other host is refused (`provider_reserved`). */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  identity: 'oidc';
  /** Asked for with every connector's scopes (the account's identity). */
  baseScopes: readonly string[];
}

export const MANAGED_PROVIDERS: Readonly<Record<ManagedProviderId, ManagedProvider>> = {
  google: {
    id: 'google',
    issuer: 'https://accounts.google.com',
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
    identity: 'oidc',
    baseScopes: ['openid', 'email', 'profile'],
  },
};

export interface ConnectorDefinition {
  /** Stable provider key (grouping, defaults, vault provider); never reused. */
  id: string;
  /** `service`: a remote MCP service; `local`: a program on the PC (not matched by host). */
  kind: 'service' | 'local';
  /**
   * `active`: part of every lookup. `planned`: defined and validated, but invisible to the older lookups
   * (`CONNECTORS`, `connectorFor`, capabilities, icons) until a milestone turns it on.
   */
  release: 'active' | 'planned';
  /** How it authenticates, in order of preference. */
  auth: readonly AuthStrategy[];
  name: string;
  /** The service's main site (shown as "Official site"); null for local programs. */
  website: string | null;
  brand: Brand;
  match: {
    /** Catalog templates that are this connector. */
    templates: readonly string[];
    /** Exact hosts of the service's official MCP server (lower case, no port). */
    hosts: readonly string[];
  };
  /** What the app offers for it (accounts, identity, wording). Absent: the generic unknown provider. */
  capabilities?: ProviderCapabilities;
  tools?: {
    /** Tools that only read, on top of a trusted server's `readOnlyHint` (M7 plan §8.3). */
    read?: readonly string[];
  };
  /** A shared Pocket Agent sign-in (public client) for this service. */
  sharedSignIn?: SharedSignIn;
  /** A curated guide for the credential alternative. */
  credentialGuide?: CredentialGuide;
}

// ---------------------------------------------------------------- capabilities

const account = { one: 'account', many: 'accounts' };

const oauthAccount = (identity: ProviderCapabilities['identity']): ProviderCapabilities => ({
  multiple: true,
  identity,
  reconnect: true,
  independentPermissions: true,
  defaultForReading: true,
  noun: account,
  addFromPhone: true,
});

// ---------------------------------------------------------------- GitHub sign-in and token guide

const GITHUB_PAT: CredentialGuide = {
  kind: 'personal_access_token',
  what: 'A GitHub personal access token: a password-like key you create on GitHub, limited to the repositories and permissions you choose.',
  why: 'Your PC sends it to GitHub so your coding agents can read (and, if you allow it, change) those repositories. It stays encrypted on your PC.',
  where: {
    label: 'Create a token on GitHub',
    url: 'https://github.com/settings/personal-access-tokens/new',
    steps: [
      'Give it a name, for example “Pocket Agent”, and an expiry date.',
      'Repository access: “Only select repositories”, then pick the ones your agents may use.',
      'Repository permissions: set the ones below.',
      'Tap “Generate token” and copy it (it starts with github_pat_). GitHub shows it only once.',
      'Paste it here.',
    ],
  },
  permissions: [
    {
      name: 'Metadata',
      level: 'Read-only',
      why: 'Always needed: lets agents see the repositories exist.',
      required: true,
    },
    {
      name: 'Contents',
      level: 'Read-only',
      why: 'Read code and files. Choose “Read and write” only if agents should push changes.',
      required: true,
    },
    {
      name: 'Issues',
      level: 'Read-only',
      why: 'Read issues. “Read and write” lets agents open or update them.',
      required: false,
    },
    {
      name: 'Pull requests',
      level: 'Read-only',
      why: 'Read pull requests. “Read and write” lets agents open or update them.',
      required: false,
    },
  ],
  format: { prefixes: ['github_pat_', 'ghp_'], minLength: 40, maxLength: 255, example: 'github_pat_11ABC…' },
  header: { name: 'Authorization', prefix: 'Bearer ' },
  source: 'registry',
};

/** Shared GitHub sign-in (plan M6 §2.3, §11): device flow with Pocket Agent's public client. */
const GITHUB_SIGN_IN: SharedSignIn = {
  flow: 'device',
  clientId: 'Ov23liGmlD0bNsXESjNp',
  verificationHosts: ['github.com'],
  scopes: ['repo'],
  scopeNote:
    'GitHub gives Pocket Agent access to all your repositories. Changes like pushing, merging or deleting still ask you first.',
  revokeUrl: 'https://github.com/settings/applications',
  limitedAlternative: 'Limit to specific repositories (use a token instead)',
  deviceEndpoint: 'https://github.com/login/device/code',
  tokenEndpoint: 'https://github.com/login/oauth/access_token',
  account: { url: 'https://api.github.com/user', field: 'login' },
};

// ---------------------------------------------------------------- the registry

const brand = (id: string): Brand => BRANDS[id] ?? { icon: null, asset: null };

const GOOGLE_TOKENS_ONLY =
  'Google MCP servers accept only Google sign-in tokens, which expire every hour, so a pasted token would stop working.';

export const CONNECTOR_DEFINITIONS: readonly ConnectorDefinition[] = [
  {
    id: 'github',
    release: 'active',
    auth: [{ kind: 'shared' }, { kind: 'manual' }],
    kind: 'service',
    name: 'GitHub',
    website: 'https://github.com',
    brand: brand('github'),
    match: { templates: ['github'], hosts: ['api.githubcopilot.com'] },
    capabilities: oauthAccount('github'),
    sharedSignIn: GITHUB_SIGN_IN,
    credentialGuide: GITHUB_PAT,
  },
  {
    id: 'gmail',
    release: 'active',
    auth: [
      {
        kind: 'managed',
        provider: 'google',
        scopes: {
          required: ['https://www.googleapis.com/auth/gmail.modify'],
          note: 'Pocket Agent can read, draft, label and send your Gmail. Sending, deleting and filters still ask you first.',
        },
      },
      { kind: 'manual', unsupported: GOOGLE_TOKENS_ONLY },
    ],
    kind: 'service',
    name: 'Gmail',
    website: 'https://mail.google.com',
    brand: brand('gmail'),
    match: { templates: ['gmail'], hosts: ['gmailmcp.googleapis.com'] },
    capabilities: {
      ...oauthAccount('oidc'),
      authentication: { defaultMode: 'managed', modes: ['managed', 'custom'] },
    },
    tools: {
      read: [
        'search_threads',
        'get_thread',
        'get_message',
        'list_labels',
        'list_drafts',
        'get_draft',
        'list_filters',
      ],
    },
  },
  {
    id: 'google-drive',
    release: 'active',
    // Scopes not reviewed yet (D9): discovery finds Google's reserved issuer, so no sign-in is offered.
    auth: [{ kind: 'discover' }, { kind: 'manual', unsupported: GOOGLE_TOKENS_ONLY }],
    kind: 'service',
    name: 'Google Drive',
    website: 'https://drive.google.com',
    brand: brand('google-drive'),
    match: { templates: [], hosts: ['drivemcp.googleapis.com'] },
    capabilities: oauthAccount('oidc'),
  },
  {
    id: 'notion',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    kind: 'service',
    name: 'Notion',
    website: 'https://www.notion.so',
    brand: brand('notion'),
    match: { templates: [], hosts: ['mcp.notion.com'] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'linear',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    kind: 'service',
    name: 'Linear',
    website: 'https://linear.app',
    brand: brand('linear'),
    match: { templates: [], hosts: ['mcp.linear.app'] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'discord',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    kind: 'service',
    name: 'Discord',
    website: 'https://discord.com',
    brand: brand('discord'),
    match: { templates: [], hosts: [] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'slack',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    kind: 'service',
    name: 'Slack',
    website: 'https://slack.com',
    brand: brand('slack'),
    match: { templates: [], hosts: ['mcp.slack.com'] },
    capabilities: { ...oauthAccount('registry'), noun: { one: 'workspace', many: 'workspaces' } },
  },
  {
    id: 'deepwiki',
    release: 'active',
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
    kind: 'service',
    name: 'DeepWiki',
    website: 'https://deepwiki.com',
    brand: brand('deepwiki'),
    match: { templates: [], hosts: ['mcp.deepwiki.com'] },
  },
  {
    // Planned (M8.2 turns it on): Google's Calendar MCP server, signed in with Pocket Agent's Google app. The scopes
    // cover all 9 tools (test/fixtures/google-calendar-auth.json: Google's own per-tool metadata, 2026-12-10).
    id: 'google-calendar',
    release: 'planned',
    auth: [
      {
        kind: 'managed',
        provider: 'google',
        scopes: {
          required: [
            'https://www.googleapis.com/auth/calendar.events',
            'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
          ],
          note: 'Pocket Agent can see your calendars and read, create and change events. Changes still ask you first.',
        },
      },
      { kind: 'manual', unsupported: GOOGLE_TOKENS_ONLY },
    ],
    kind: 'service',
    name: 'Google Calendar',
    website: 'https://calendar.google.com',
    brand: brand('google-calendar'),
    match: { templates: ['google_calendar'], hosts: ['calendarmcp.googleapis.com'] },
    capabilities: oauthAccount('oidc'),
    tools: { read: ['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time'] },
  },
  {
    // Local folders, set up on the PC only (D7): granting disk access is the owner's decision there.
    id: 'filesystem',
    release: 'active',
    auth: [{ kind: 'none' }],
    kind: 'local',
    name: 'Filesystem',
    website: null,
    brand: brand('filesystem'),
    match: { templates: ['filesystem'], hosts: [] },
    capabilities: {
      multiple: true,
      identity: 'folders',
      reconnect: false,
      independentPermissions: true,
      defaultForReading: false,
      noun: { one: 'folder set', many: 'folder sets' },
      addFromPhone: false,
    },
  },
];

/** The entries every existing lookup uses (planned ones excluded). */
export const ACTIVE_CONNECTORS: readonly ConnectorDefinition[] = CONNECTOR_DEFINITIONS.filter(
  (d) => d.release === 'active',
);

/** The registry entry with this provider key (services and local programs); planned ones only on request. */
export function connectorById(
  id: string | null | undefined,
  opts: { includePlanned?: boolean } = {},
): ConnectorDefinition | null {
  if (!id) return null;
  return (opts.includePlanned ? CONNECTOR_DEFINITIONS : ACTIVE_CONNECTORS).find((d) => d.id === id) ?? null;
}

/** Every scope a managed strategy asks for: the provider's base scopes, then the connector's. */
export function managedScopes(strategy: ManagedStrategy): string[] {
  const s = strategy.scopes;
  return [
    ...new Set([...MANAGED_PROVIDERS[strategy.provider].baseScopes, ...s.required, ...(s.optional ?? [])]),
  ];
}

// ---------------------------------------------------------------- validation

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const TEMPLATE = /^[a-z][a-z0-9_]{1,31}$/;
const isHttps = (u: string) => {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && !x.username && !x.password;
  } catch {
    return false;
  }
};

/**
 * Problems with a registry (none expected for the shipped one; tests keep it that way): ids, templates and hosts
 * unique across all entries; hosts exact (lower case, no port, no trailing dot); only https links and endpoints;
 * local programs never matched by host; a brand icon only with a recorded asset.
 */
export function validateRegistry(defs: readonly ConnectorDefinition[] = CONNECTOR_DEFINITIONS): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const templates = new Map<string, string>();
  const hosts = new Map<string, string>();
  for (const d of defs) {
    const at = `connector "${d.id}"`;
    if (!ID.test(d.id)) problems.push(`${at}: id must be lower-case letters, digits or -, up to 40`);
    if (ids.has(d.id)) problems.push(`${at}: duplicate id`);
    ids.add(d.id);
    if (!d.name.trim()) problems.push(`${at}: empty name`);
    if (d.website !== null && !isHttps(d.website)) problems.push(`${at}: website must be https`);
    if (d.kind === 'service' && d.website === null) problems.push(`${at}: a service needs its website`);
    for (const t of d.match.templates) {
      if (!TEMPLATE.test(t)) problems.push(`${at}: invalid template "${t}"`);
      const other = templates.get(t);
      if (other) problems.push(`${at}: template "${t}" already belongs to "${other}"`);
      templates.set(t, d.id);
    }
    if (d.kind === 'local' && d.match.hosts.length) problems.push(`${at}: a local program has no hosts`);
    for (const h of d.match.hosts) {
      if (mcpHost(`https://${h}/`) !== h || h.includes('*')) {
        problems.push(`${at}: host "${h}" must be an exact lower-case host without port`);
      }
      const other = hosts.get(h);
      if (other) problems.push(`${at}: host "${h}" already belongs to "${other}"`);
      hosts.set(h, d.id);
    }
    if (d.brand.icon && !d.brand.asset) problems.push(`${at}: an icon needs its recorded asset`);
    if (d.brand.asset && !isHttps(d.brand.asset.source)) problems.push(`${at}: asset source must be https`);
    const s = d.sharedSignIn;
    if (s) {
      for (const u of [s.deviceEndpoint, s.tokenEndpoint, s.revokeUrl, s.account?.url]) {
        if (u !== undefined && !isHttps(u)) problems.push(`${at}: sign-in endpoint "${u}" must be https`);
      }
      if (s.flow === 'device' && (!s.clientId || !s.deviceEndpoint || !s.tokenEndpoint)) {
        problems.push(`${at}: a device sign-in needs its client id and endpoints`);
      }
      if (s.flow === 'device' && !s.verificationHosts?.length) {
        problems.push(`${at}: a device sign-in needs its verification hosts`);
      }
    }
    const g = d.credentialGuide;
    if (g && !isHttps(g.where.url)) problems.push(`${at}: credential guide link must be https`);
    const read = d.tools?.read ?? [];
    if (new Set(read).size !== read.length || read.some((t) => !t.trim())) {
      problems.push(`${at}: read tools must be unique names`);
    }
    problems.push(...authProblems(d).map((p) => `${at}: ${p}`));
  }
  return problems;
}

const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/; // RFC 6749 scope-token characters

function scopeProblems(s: ScopeSet, required: boolean): string[] {
  const out: string[] = [];
  const all = [...s.required, ...(s.optional ?? [])];
  if (required && !s.required.length) out.push('a managed sign-in needs its required scopes');
  if (all.some((x) => !SCOPE.test(x))) out.push('scopes must be single RFC 6749 scope tokens');
  if (new Set(all).size !== all.length)
    out.push('scopes must be unique (required and optional never overlap)');
  if (!s.note.trim()) out.push('scopes need a plain-words note');
  return out;
}

/** The auth rules (M8.1.2): OAuth strategies first, a key last, `none` alone, managed/shared on exact matches only. */
function authProblems(d: ConnectorDefinition): string[] {
  const out: string[] = [];
  const a = d.auth;
  if (!a.length) return ['needs at least one auth strategy'];
  const kinds = a.map((s) => s.kind);
  if (new Set(kinds).size !== kinds.length) out.push('each auth strategy kind may appear once');
  if (kinds.includes('none') && a.length !== 1) out.push('`none` must be the only auth strategy');
  if (!kinds.includes('none')) {
    if (kinds[kinds.length - 1] !== 'manual') {
      out.push('the key or token fallback (`manual`) must come last, or be marked unsupported with a reason');
    }
  }
  const manual = a.find((s) => s.kind === 'manual');
  if (manual?.kind === 'manual' && manual.unsupported !== undefined && !manual.unsupported.trim()) {
    out.push('an unsupported key fallback needs its reason');
  }
  const exact = d.kind === 'service' && (d.match.hosts.length > 0 || d.match.templates.length > 0);
  for (const s of a) {
    if (s.kind === 'managed') {
      if (!MANAGED_PROVIDERS[s.provider]) out.push(`unknown managed provider "${s.provider}"`);
      if (!exact) out.push('managed sign-in needs an exact host or template');
      out.push(...scopeProblems(s.scopes, true));
    }
    if (s.kind === 'shared') {
      if (!d.sharedSignIn) out.push('a shared sign-in strategy needs the connector’s sharedSignIn');
      if (!exact) out.push('shared sign-in needs an exact host or template');
    }
    if (s.kind === 'discover' && s.scopes) out.push(...scopeProblems(s.scopes, false));
    if (s.kind === 'discover' && d.kind === 'local') out.push('a local program has no sign-in to discover');
  }
  if (d.sharedSignIn && !kinds.includes('shared'))
    out.push('sharedSignIn is set but no `shared` strategy uses it');
  return out;
}

/** Managed-provider issuers and endpoints: https, and no two providers sharing an issuer. */
export function validateManagedProviders(
  providers: Readonly<Record<string, ManagedProvider>> = MANAGED_PROVIDERS,
): string[] {
  const out: string[] = [];
  const issuers = new Set<string>();
  for (const [key, p] of Object.entries(providers)) {
    if (p.id !== key) out.push(`provider "${key}": id must match its key`);
    for (const u of [p.issuer, p.authorizationEndpoint, p.tokenEndpoint, p.revocationEndpoint]) {
      if (!isHttps(u)) out.push(`provider "${key}": "${u}" must be https`);
    }
    if (issuers.has(p.issuer)) out.push(`provider "${key}": issuer already used`);
    issuers.add(p.issuer);
    if (p.baseScopes.some((x) => !SCOPE.test(x))) out.push(`provider "${key}": invalid base scope`);
  }
  return out;
}
