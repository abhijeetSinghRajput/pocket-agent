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

export interface ConnectorDefinition {
  /** Stable provider key (grouping, defaults, vault provider); never reused. */
  id: string;
  /** `service`: a remote MCP service; `local`: a program on the PC (not matched by host). */
  kind: 'service' | 'local';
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

export const CONNECTOR_DEFINITIONS: readonly ConnectorDefinition[] = [
  {
    id: 'github',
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
    kind: 'service',
    name: 'Google Drive',
    website: 'https://drive.google.com',
    brand: brand('google-drive'),
    match: { templates: [], hosts: ['drivemcp.googleapis.com'] },
    capabilities: oauthAccount('oidc'),
  },
  {
    id: 'notion',
    kind: 'service',
    name: 'Notion',
    website: 'https://www.notion.so',
    brand: brand('notion'),
    match: { templates: [], hosts: ['mcp.notion.com'] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'linear',
    kind: 'service',
    name: 'Linear',
    website: 'https://linear.app',
    brand: brand('linear'),
    match: { templates: [], hosts: ['mcp.linear.app'] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'discord',
    kind: 'service',
    name: 'Discord',
    website: 'https://discord.com',
    brand: brand('discord'),
    match: { templates: [], hosts: [] },
    capabilities: oauthAccount('registry'),
  },
  {
    id: 'slack',
    kind: 'service',
    name: 'Slack',
    website: 'https://slack.com',
    brand: brand('slack'),
    match: { templates: [], hosts: ['mcp.slack.com'] },
    capabilities: { ...oauthAccount('registry'), noun: { one: 'workspace', many: 'workspaces' } },
  },
  {
    id: 'deepwiki',
    kind: 'service',
    name: 'DeepWiki',
    website: 'https://deepwiki.com',
    brand: brand('deepwiki'),
    match: { templates: [], hosts: ['mcp.deepwiki.com'] },
  },
  {
    // Local folders, set up on the PC only (D7): granting disk access is the owner's decision there.
    id: 'filesystem',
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

/** The registry entry with this provider key (services and local programs). */
export function connectorById(id: string | null | undefined): ConnectorDefinition | null {
  if (!id) return null;
  return CONNECTOR_DEFINITIONS.find((d) => d.id === id) ?? null;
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
  }
  return problems;
}
