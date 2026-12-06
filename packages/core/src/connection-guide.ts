import { connectorFor, mcpHost } from './connectors.js';

/**
 * How a connector is connected, explained to the user (docs/mcp-integrations-m6-plan.md §2). Pure functions,
 * shared by the app, the web dashboard and the PC; the PC still decides everything.
 */

/** What the PC found out about a server (plan §2.1). `manual` is NOT proof that an API key is needed. */
export type ConnectionKind = 'none' | 'oauth' | 'manual' | 'unknown';

export type CredentialKind = 'api_key' | 'personal_access_token' | 'bearer_token' | 'custom_header';

export interface GuidePermission {
  name: string;
  level: string;
  why: string;
  required: boolean;
}

/** Everything the app says about a credential the user must create and paste. */
export interface CredentialGuide {
  kind: CredentialKind;
  /** What the credential is, in one or two sentences. */
  what: string;
  /** Why Pocket Agent needs it. */
  why: string;
  where: { label: string; url: string; steps: readonly string[] };
  permissions: readonly GuidePermission[];
  format?: { prefixes?: readonly string[]; minLength?: number; maxLength?: number; example: string };
  /** Where the PC puts it; the user never types the prefix. */
  header: { name: string; prefix?: string };
  /** Who wrote this guide. 'server' guides are always labelled "Provided by <host>" and never called official. */
  source: 'registry' | 'server' | 'generic';
  /** For source 'server': the host that provided the links. */
  providedBy?: string;
}

/** A sign-in the PC can run without the user registering anything (plan §2.3). */
export interface SharedSignIn {
  flow: 'device' | 'code';
  /** Public client id of the shared Pocket Agent app (device flow), if one is needed. */
  clientId?: string;
  /** Hosts the device-verification page may be on; anything else is refused (anti-phishing). */
  verificationHosts?: readonly string[];
  scopes: readonly string[];
  /** Said before the browser opens, in plain words. */
  scopeNote: string;
  /** Where to remove Pocket Agent's access when the API can't revoke it. */
  revokeUrl?: string;
  /** Narrower access through a credential instead (the guided token). */
  limitedAlternative?: string;
  /** Device flow endpoints (RFC 8628) of the provider. */
  deviceEndpoint?: string;
  tokenEndpoint?: string;
  /** Where the PC reads the signed-in account's name, and which field. */
  account?: { url: string; field: string };
}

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

/** Curated credential guides, by connector id. */
const CREDENTIAL_GUIDES: Record<string, CredentialGuide> = { github: GITHUB_PAT };

/** Shared sign-ins, by connector id (plan §2.3, §11). */
const SHARED_SIGN_INS: Record<string, SharedSignIn> = {
  github: {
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
  },
};

export const credentialGuideFor = (connectorId: string | null | undefined) =>
  (connectorId && CREDENTIAL_GUIDES[connectorId]) || null;

export const sharedSignInFor = (connectorId: string | null | undefined) =>
  (connectorId && SHARED_SIGN_INS[connectorId]) || null;

/** A docs link a server advertised: https only, labelled with its host. */
export function serverProvidedLink(
  url: string | null | undefined,
): { url: string; host: string; label: string } | null {
  const host = mcpHost(url);
  if (!host || !url) return null;
  return { url, host, label: `Provided by ${host}` };
}

/**
 * The guide to show for a credential: curated for a known connector, else the server's documentation (labelled
 * with its host), else a generic one. A generic guide never claims to know what the server wants.
 */
export function resolveCredentialGuide(input: {
  template?: string | null;
  url?: string | null;
  serverDocs?: string | null;
}): CredentialGuide {
  const curated = credentialGuideFor(connectorFor(input)?.id);
  if (curated) return curated;
  const docs = serverProvidedLink(input.serverDocs);
  const base = {
    kind: 'bearer_token' as const,
    what: 'This server needs sign-in details that it didn’t describe: usually an API key or access token from the service that runs it.',
    why: 'Your PC sends it to the server with every request. It stays encrypted on your PC.',
    permissions: [],
    header: { name: 'Authorization', prefix: 'Bearer ' },
  };
  if (docs) {
    return {
      ...base,
      where: {
        label: docs.label,
        url: docs.url,
        steps: ['Follow the server’s documentation to create a key or token.', 'Paste it here.'],
      },
      source: 'server',
      providedBy: docs.host,
    };
  }
  return {
    ...base,
    where: {
      label: 'Check the server’s own documentation',
      url: '',
      steps: [
        'Look in the documentation of the service that runs this server for an “API key” or “access token”.',
        'If it uses a different kind of sign-in, set it up on the PC instead.',
      ],
    },
    source: 'generic',
  };
}

export type FormatProblem =
  'empty' | 'has_prefix' | 'whitespace' | 'too_short' | 'too_long' | 'unexpected_prefix';

/** Checks a pasted credential before it is sealed. Never echoes the value. */
export function checkCredentialFormat(
  guide: Pick<CredentialGuide, 'format' | 'header'>,
  raw: string,
): { ok: true; value: string } | { ok: false; problem: FormatProblem; message: string } {
  const value = raw.trim();
  if (!value) return { ok: false, problem: 'empty', message: 'Paste the key or token.' };
  const prefix = guide.header.prefix?.trim();
  if (prefix && value.toLowerCase().startsWith(prefix.toLowerCase() + ' ')) {
    return { ok: false, problem: 'has_prefix', message: `Leave out “${prefix}”: Pocket Agent adds it.` };
  }
  if (/\s/.test(value))
    return { ok: false, problem: 'whitespace', message: 'It shouldn’t contain spaces or line breaks.' };
  const f = guide.format;
  if (f?.minLength && value.length < f.minLength) {
    return {
      ok: false,
      problem: 'too_short',
      message: `That’s too short to be a valid key (it should look like ${f.example}).`,
    };
  }
  if (f?.maxLength && value.length > f.maxLength) {
    return { ok: false, problem: 'too_long', message: 'That’s longer than a valid key. Copy just the key.' };
  }
  if (f?.prefixes?.length && !f.prefixes.some((p) => value.startsWith(p))) {
    return {
      ok: false,
      problem: 'unexpected_prefix',
      message: `This doesn’t look right: it should start with ${f.prefixes.join(' or ')}.`,
    };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------- failures (plan §2.5)

export type AuthFailure =
  'bad_format' | 'rejected' | 'expired' | 'insufficient_scope' | 'forbidden' | 'signin_lost';

/** `WWW-Authenticate: Bearer a="b", c="d"` → { a: 'b', c: 'd' } (Bearer only). */
export function parseBearerChallenge(header: string | null | undefined): Record<string, string> | null {
  if (!header || !/^\s*bearer\b/i.test(header)) return null;
  const out: Record<string, string> = {};
  for (const m of header.matchAll(/([a-z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/gi)) {
    out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return out;
}

/** Classifies an authentication failure from a server's answer (status, challenge, body text). */
export function authFailureFrom(input: {
  status: number;
  wwwAuthenticate?: string | null;
  body?: string | null;
}): { failure: AuthFailure; scopes: string[] } | null {
  const c = parseBearerChallenge(input.wwwAuthenticate);
  const body = (input.body ?? '').toLowerCase();
  const desc = `${c?.['error_description'] ?? ''} ${body}`.toLowerCase();
  const scopes = (c?.['scope'] ?? '').split(/\s+/).filter(Boolean);
  if (input.status === 403 && (c?.['error'] === 'insufficient_scope' || /insufficient.scope/.test(desc))) {
    return { failure: 'insufficient_scope', scopes };
  }
  if (input.status === 400 && /badly formatted|malformed|invalid header/.test(desc)) {
    return { failure: 'bad_format', scopes: [] };
  }
  if (input.status === 401 || input.status === 400) {
    if (/expired/.test(desc)) return { failure: 'expired', scopes: [] };
    if (c?.['error'] === 'invalid_token' || input.status === 401) return { failure: 'rejected', scopes: [] };
  }
  if (input.status === 403) return { failure: 'forbidden', scopes: [] };
  return null;
}

/** What to tell the user and which single action fixes it. */
export function authFailureMessage(
  failure: AuthFailure,
  service: string,
  opts: { signIn?: boolean; scopes?: readonly string[] } = {},
): { title: string; action: 'replace' | 'sign_in' | 'docs' } {
  const again = opts.signIn ? 'sign_in' : 'replace';
  switch (failure) {
    case 'bad_format':
      return {
        title: `${service} says the key isn’t in the right format. Paste a new one.`,
        action: 'replace',
      };
    case 'rejected':
      return {
        title: opts.signIn
          ? `${service} no longer accepts this sign-in.`
          : `${service} didn’t accept this key. It may be wrong or revoked.`,
        action: again,
      };
    case 'expired':
      return {
        title: opts.signIn ? 'This sign-in expired.' : 'This key expired. Create a new one.',
        action: again,
      };
    case 'insufficient_scope':
      return {
        title: `${service} needs more access${opts.scopes?.length ? `: ${opts.scopes.join(', ')}` : ''}.`,
        action: again,
      };
    case 'forbidden':
      return { title: `Your ${service} account can’t use this.`, action: 'docs' };
    case 'signin_lost':
      return { title: `Signed out by ${service}. Sign in again.`, action: 'sign_in' };
  }
}

/** A device-verification address is opened only on a host verified for that connector (anti-phishing). */
export function deviceVerificationAllowed(connectorId: string, verificationUri: string): boolean {
  const s = sharedSignInFor(connectorId);
  const host = mcpHost(verificationUri);
  return !!s?.verificationHosts && !!host && s.verificationHosts.includes(host);
}

/** "ABCD1234" / "abcd-1234" → "ABCD-1234" for display. */
export function formatUserCode(code: string): string {
  const c = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}
