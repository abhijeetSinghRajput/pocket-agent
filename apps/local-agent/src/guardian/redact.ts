import os from 'node:os';

/**
 * Removes anything secret-shaped from text that leaves the PC (the diagnostics bundle, G2), and the
 * Windows user name from paths. Errs on the side of removing too much: a redacted hash costs a
 * little diagnosis, a leaked token costs an account.
 */
export const REDACTED = '[redacted]';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rules in order: the specific shapes first, the generic blobs last. */
const RULES: Array<[RegExp, string | ((m: string, ...g: string[]) => string)]> = [
  // Chat fragments in logs: what a user sent that could not be read, a session host's start
  // arguments (the host's name stays), and any text field of agent output. The rest of the line
  // is blanked.
  [/(sent something unreadable: ).*/g, `$1${REDACTED}`],
  [/(\bhost .*? started \(PID \d+\): ).*/g, `$1${REDACTED}`],
  [/("text"\s*:\s*).*/g, `$1${REDACTED}`],
  // PEM private keys, whole.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // The device credential header: PocketAgent-Device <uuid>:<secret>.
  [/(PocketAgent-Device\s+[0-9a-fA-F-]{36}:)[A-Za-z0-9_\-+/=]+/g, `$1${REDACTED}`],
  // Credentials in URLs: scheme://user:password@host.
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, `$1${REDACTED}@`],
  // JWTs (and JWT-shaped tokens).
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, REDACTED],
  // Provider tokens.
  [/\bya29\.[A-Za-z0-9._-]+/g, REDACTED], // Google OAuth access token
  [/\b1\/\/[0-9A-Za-z_-]{20,}/g, REDACTED], // Google refresh token
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED], // Google API key
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED], // GitHub
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED], // GitLab
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED], // OpenAI, Anthropic (sk-ant-…), Stripe-like
  [/\b[rp]k_(live|test)_[A-Za-z0-9]{16,}/g, REDACTED], // Stripe
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED], // Slack
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED], // AWS access key id
  [/\bnpm_[A-Za-z0-9]{30,}/g, REDACTED],
  // Authorization schemes.
  [/\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Cookies: the whole value list.
  [/\b((?:set-)?cookie["']?\s*[:=]\s*)[^\r\n]+/gi, `$1${REDACTED}`],
  // key = value / "key": "value" for names that hold secrets.
  [
    /\b(access_token|refresh_token|id_token|client_secret|api[_-]?key|apikey|auth[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|signature|authorization|x-api-key|deviceSecret|secretKey|accessKey)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic|Token|Digest|PocketAgent-Device)\s)(?!\[redacted\])([^\s"',;&}]{4,})/gi,
    `$1$2${REDACTED}`,
  ],
  // Email addresses.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '<email>'],
  // Long hex (hashes, keys).
  [/(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g, REDACTED],
  // Long base64 / base64url blobs (the device secret is 43 base64url characters): mixed case and a
  // digit, as random text always has; words, paths and identifiers in lower case survive.
  [
    /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_=-])/g,
    (m) => {
      if (UUID.test(m)) return m;
      const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((c) => c.test(m)).length;
      // Exactly the device secret's shape (32 random bytes, base64url): two classes are enough.
      if (m.length === 43 && /^[A-Za-z0-9_-]+$/.test(m)) return classes >= 2 ? REDACTED : m;
      return classes === 3 ? REDACTED : m;
    },
  ],
];

export interface RedactOptions {
  /** Windows user names to take out of paths (default: this process's user). */
  userNames?: string[];
}

function currentUserNames(): string[] {
  const names = new Set<string>();
  for (const n of [
    process.env['USERNAME'],
    (() => {
      try {
        return os.userInfo().username;
      } catch {
        return undefined;
      }
    })(),
  ])
    if (n && n.length >= 2) names.add(n);
  return [...names];
}

export function redact(text: string, opts: RedactOptions = {}): string {
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to as string);
  // The user name: in profile paths (any user), then wherever it follows a backslash or slash
  // (DOMAIN\name, /home/name).
  for (const name of opts.userNames ?? currentUserNames()) {
    const n = escapeRe(name);
    out = out.replace(new RegExp(`([A-Za-z]:[\\\\/]+Users[\\\\/]+)${n}(?=[\\\\/"'\\s]|$)`, 'gi'), '$1<user>');
    out = out.replace(new RegExp(`([\\\\/])${n}(?![A-Za-z0-9_.-])`, 'gi'), '$1<user>');
  }
  out = out.replace(
    /([A-Za-z]:[\\/]+Users[\\/]+)(?!<user>|Public[\\/]|Default[\\/])[^\\/"'\s<>]+/gi,
    '$1<user>',
  );
  return out;
}
