/**
 * Chat approvals (docs/mcp-chat-grants-plan.md §3.1): which kind of work a tool belongs to, so one
 * approval in a chat covers labelling 176 threads instead of asking 176 times.
 *
 * The map is fixed and reviewed here, by provider and tool name; it never comes from the server's
 * own descriptions. Anything not listed (and every send / reply / forward / filter tool) is never
 * covered by a chat approval: each call asks.
 */

export type GrantGroup = 'read' | 'organise' | 'drafts' | 'trash';

export const GRANT_GROUPS: readonly GrantGroup[] = ['read', 'organise', 'drafts', 'trash'];

/** How long a chat approval lasts at most (owner decision G-D4). */
export const GRANT_TTL_MS = 60 * 60 * 1000;
/** Trash / spam calls one "Allow for this chat" covers when the agent didn't say how many (G-D6). */
export const DEFAULT_TRASH_COUNT = 25;
/** The most trash / spam calls one approval can cover. */
export const MAX_TRASH_COUNT = 500;

/** Google's official Gmail MCP server. */
const GMAIL: Record<string, GrantGroup> = {
  search_threads: 'read',
  get_thread: 'read',
  get_message: 'read',
  list_labels: 'read',
  list_filters: 'read',
  list_drafts: 'read',
  get_draft: 'read',
  create_label: 'organise',
  update_label: 'organise',
  label_thread: 'organise',
  unlabel_thread: 'organise',
  label_message: 'organise',
  unlabel_message: 'organise',
  update_message_labels: 'organise',
  create_draft: 'drafts',
  update_draft: 'drafts',
  trash_thread: 'trash',
  trash_message: 'trash',
  untrash_thread: 'trash',
  untrash_message: 'trash',
  mark_thread_spam: 'trash',
  mark_message_spam: 'trash',
  unmark_thread_spam: 'trash',
  unmark_message_spam: 'trash',
};

/** Providers whose tools are grouped (and that get the request_access tool). */
const GROUPED: Record<string, Record<string, GrantGroup>> = { gmail: GMAIL };

/** Gmail tools that are never part of a chat approval, whatever else changes (tests pin these). */
export const NEVER_GRANTED_GMAIL = [
  'send_message',
  'reply',
  'forward',
  'create_filter',
  'apply_sensitive_message_label',
  'apply_sensitive_thread_label',
];

export function hasGroups(provider: string): boolean {
  return provider in GROUPED;
}

/**
 * The chat-approval key of a tool: its group for a grouped provider, `tool:<name>` for a
 * non-sensitive tool of any other provider, or null when every call must ask (sensitive tools of
 * other providers, unlisted tools of grouped ones, a tool whose definition changed).
 */
export function grantKeyOf(
  provider: string,
  tool: string,
  opts: { sensitive: boolean; changed: boolean },
): string | null {
  if (opts.changed) return null;
  const map = GROUPED[provider];
  if (map) return Object.hasOwn(map, tool) ? map[tool]! : null;
  return opts.sensitive ? null : `tool:${tool}`;
}

/** Whether a grant key is counted (trash and spam: G-D2). */
export const isCounted = (key: string) => key === 'trash';

/** What a group lets the agent do, in plain words, for a connection ("Gmail · Work"). */
export function grantText(key: string, name: string, count?: number): string {
  switch (key) {
    case 'read':
      return `Read ${name} without asking again`;
    case 'organise':
      return `Organise ${name}: create and apply labels, archive`;
    case 'drafts':
      return `Write drafts in ${name} (never sends)`;
    case 'trash':
      return `Move up to ${count ?? DEFAULT_TRASH_COUNT} more emails to Trash or Spam in ${name}`;
    default:
      return `${name}: ${key.replace(/^tool:/, '').replace(/[_-]+/g, ' ')}`;
  }
}

/** The "Allow for this chat" text the phone shows (≤ 300 characters). */
export function rememberText(key: string, name: string, count?: number): string {
  return `${grantText(key, name, count)} — in this chat, for up to 1 hour`.slice(0, 300);
}
