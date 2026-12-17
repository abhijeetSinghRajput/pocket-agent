import { builtinFor } from '@pocket-agent/core';
import type { IntegrationConfig, ToolPolicy } from './config.js';

/** What decides whether a tool is sensitive: the stored list, plus (for built-in servers) the registry's own. */
type SensitivityConfig = Pick<IntegrationConfig, 'sensitive'> &
  Partial<Pick<IntegrationConfig, 'template' | 'transport'>>;

/**
 * A built-in server's sensitive tools come from the registry in code, not only from the config file: editing the
 * file can't turn a change into a pre-approved action.
 */
function registrySensitive(config: SensitivityConfig): readonly string[] {
  const t = config.transport;
  if (!config.template || !t || t.type === 'stdio') return [];
  return builtinFor({ template: config.template, url: t.url })?.sensitive ?? [];
}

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
export function isSensitive(config: SensitivityConfig, tool: ToolInfo): boolean {
  if (config.sensitive.includes(tool.name) || registrySensitive(config).includes(tool.name)) return true;
  if (tool.annotations?.destructiveHint === true) return true;
  const w = words(tool.name);
  if (READ_VERBS.includes(w[0] ?? '')) return false;
  return w.some((x) => SENSITIVE_WORDS.includes(x));
}

/**
 * Whether a tool is recognised as only reading: not sensitive, and either the server marks it
 * read-only or its name starts with a read verb with no sensitive word after it (`get_and_delete`
 * is not recognised). Unattended workflow runs treat every other tool as potentially sensitive
 * (owner decision 2026-12-17: unrecognised tools fail closed, never run automatically).
 */
export function isRecognisedRead(config: SensitivityConfig, tool: ToolInfo): boolean {
  if (isSensitive(config, tool)) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  const w = words(tool.name);
  return READ_VERBS.includes(w[0] ?? '') && !w.slice(1).some((x) => SENSITIVE_WORDS.includes(x));
}

/**
 * Connections added from 3.7.0 on (Milestone 9.1): every tool starts at Ask, read-only ones included. Kept as an
 * entry of `tools` rather than a new field so that an older agent (3.6.1) keeps it when it rewrites the file (it
 * drops unknown fields, but keeps every `tools` entry). It is never a real tool: MCP tool names can't contain ':'.
 * Older agents ignore it; they still respect the explicit Ask that `reconcileTools` writes for each tool it sees.
 */
export const NEW_TOOLS_ASK = 'pocket-agent:new-tools';

/** Whether this connection's tools start at Ask (added from 3.7.0 on). Older connections keep their behaviour. */
export const asksByDefault = (config: Pick<IntegrationConfig, 'tools'>): boolean =>
  config.tools[NEW_TOOLS_ASK] === 'ask';

/**
 * The policy a tool runs under. Unknown tools: on connections added from 3.7.0 on, Ask; on older ones, read-only
 * tools are allowed and everything else asks (unchanged).
 */
export function effectivePolicy(
  config: SensitivityConfig & Pick<IntegrationConfig, 'tools'> & { trust?: IntegrationConfig['trust'] },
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
  if (asksByDefault(config)) return 'ask';
  return tool.annotations?.readOnlyHint === true ? 'allow' : 'ask';
}

/** Throws when a policy may not be set for a tool (allow on a sensitive tool). */
export function assertPolicyAllowed(config: SensitivityConfig, tool: ToolInfo, policy: ToolPolicy): void {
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
