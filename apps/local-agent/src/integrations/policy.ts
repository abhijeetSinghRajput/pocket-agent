import type { IntegrationConfig, ToolPolicy } from './config.js';

/**
 * Per-tool permissions for integration tools: `allow` (runs), `ask` (the user decides each call),
 * `off` (hidden from agents and refused).
 *
 * Owner rule: sensitive operations (sending, deleting, …) are never pre-approved. A sensitive tool
 * can be `ask` or `off` only: setting `allow` is refused, and an `allow` found in the file is
 * treated as `ask`.
 */

export interface ToolInfo {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined;
}

/**
 * Names that say a tool acts on the outside world or destroys something: send/reply/forward,
 * delete/remove/trash/purge, publishing, payments, sharing, permission changes, pushes/merges.
 * Matched as whole words in snake_case, kebab-case or camelCase names.
 */
const SENSITIVE_WORDS = [
  'send',
  'reply',
  'forward',
  'delete',
  'remove',
  'trash',
  'destroy',
  'purge',
  'erase',
  'wipe',
  'drop',
  'spam',
  'publish',
  'post',
  'tweet',
  'transfer',
  'pay',
  'payment',
  'charge',
  'refund',
  'share',
  'invite',
  'revoke',
  'grant',
  'merge',
  'push',
  'deploy',
  'execute',
  'exec',
  'run',
  'shell',
  'sensitive',
  'kill',
  'unsubscribe',
];

/** A name starting with one of these only reads (list_filters, get_post, search_spam). */
const READ_VERBS = [
  'get',
  'list',
  'search',
  'read',
  'fetch',
  'find',
  'query',
  'describe',
  'view',
  'show',
  'count',
  'lookup',
];

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Whether a tool is sensitive: by the integration's list, the server's own hint, or its name. */
export function isSensitive(config: Pick<IntegrationConfig, 'sensitive'>, tool: ToolInfo): boolean {
  if (config.sensitive.includes(tool.name)) return true;
  if (tool.annotations?.destructiveHint === true) return true;
  const w = words(tool.name);
  if (READ_VERBS.includes(w[0] ?? '')) return false;
  return w.some((x) => SENSITIVE_WORDS.includes(x));
}

/** The policy a tool runs under. Unknown tools: read-only ones are allowed, everything else asks. */
export function effectivePolicy(
  config: Pick<IntegrationConfig, 'sensitive' | 'tools'> & { trust?: IntegrationConfig['trust'] },
  tool: ToolInfo,
): ToolPolicy {
  const set = config.tools[tool.name];
  const sensitive = isSensitive(config, tool);
  if (set === 'off') return 'off';
  if (set === 'ask') return 'ask';
  if (set === 'allow') return sensitive ? 'ask' : 'allow';
  if (sensitive) return 'ask';
  // An untrusted server's own hints are not believed: every tool asks until the owner allows it.
  if (config.trust === 'untrusted') return 'ask';
  return tool.annotations?.readOnlyHint === true ? 'allow' : 'ask';
}

/** Throws when a policy may not be set for a tool (allow on a sensitive tool). */
export function assertPolicyAllowed(
  config: Pick<IntegrationConfig, 'sensitive'>,
  tool: ToolInfo,
  policy: ToolPolicy,
): void {
  if (policy === 'allow' && isSensitive(config, tool)) {
    throw new Error(`${tool.name} is a sensitive tool: it can be "ask" or "off", never "allow"`);
  }
}

/**
 * The choices of an upstream server's confirmation prompt (MCP elicitation), as offered to the
 * user. For a sensitive tool every "always" choice is removed: only once / deny remain.
 */
export interface ApprovalChoice {
  value: string;
  label: string;
}

export function filterChoices(choices: ApprovalChoice[], sensitive: boolean): ApprovalChoice[] {
  if (!sensitive) return choices;
  return choices.filter((c) => !/ALWAYS/i.test(c.value));
}

/** Google-style choice values: what "allow once" and "deny" are called in a prompt. */
export function onceChoice(choices: ApprovalChoice[]): ApprovalChoice | undefined {
  return (
    choices.find((c) => /^ALLOW_ONCE$/i.test(c.value)) ??
    choices.find((c) => /once/i.test(c.value) && !/deny|reject/i.test(c.value))
  );
}

export function denyChoice(choices: ApprovalChoice[]): ApprovalChoice | undefined {
  return (
    choices.find((c) => /^DENY/i.test(c.value)) ??
    choices.find((c) => /deny|reject|don.?t/i.test(`${c.value} ${c.label}`))
  );
}
