import { INTEGRATION_PREVIEW_BODY_MAX, type IntegrationPreview } from '@pocket-agent/protocol';

/**
 * What the phone shows for an integration approval (owner decision 2026-12-06, option A): the
 * integration and the action in plain words; for email, To / Cc / Bcc / Subject and the first 300
 * characters of the body; for a Notion page update, the page and each change. Nothing else of the
 * arguments: any other tool shows no values.
 */

const MAX = INTEGRATION_PREVIEW_BODY_MAX;

/** Gmail tools whose arguments are an email being written. */
const EMAIL_COMPOSE = new Set(['send_message', 'reply', 'forward', 'create_draft', 'update_draft']);

const GMAIL_ACTIONS: Record<string, string> = {
  send_message: 'send an email',
  reply: 'reply to an email',
  forward: 'forward an email',
  create_draft: 'create an email draft',
  update_draft: 'change an email draft',
  search_threads: 'search your email',
  get_thread: 'read an email conversation',
  get_message: 'read an email',
  list_drafts: 'list your drafts',
  get_draft: 'read a draft',
  trash_message: 'move an email to Trash',
  trash_thread: 'move a conversation to Trash',
  mark_message_spam: 'mark an email as spam',
  mark_thread_spam: 'mark a conversation as spam',
  create_filter: 'create an email filter',
  list_labels: 'list your labels',
};

function clip(text: string, max = MAX): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function asText(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(', ');
  return undefined;
}

/** "create_label" → "create label". */
function humanize(tool: string): string {
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
}

export function actionOf(template: string, tool: string): string {
  // The gateway's own tool (chat approvals, plan §3.3 b).
  if (tool === 'pocket_agent_request_access') return 'get your approval for this chat';
  return (
    (template === 'gmail' ? GMAIL_ACTIONS[tool] : undefined) ??
    NOTION_ACTIONS[tool] ??
    `use ${humanize(tool) || 'a tool'}`
  );
}

/** HTML body → plain text, for a preview only. */
function plain(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

export function emailFields(args: Record<string, unknown>): IntegrationPreview['fields'] {
  const fields: IntegrationPreview['fields'] = [];
  for (const [key, label] of [
    ['to', 'To'],
    ['cc', 'Cc'],
    ['bcc', 'Bcc'],
    ['subject', 'Subject'],
  ] as const) {
    const v = asText(args[key]);
    if (v) fields.push({ label, value: clip(v) });
  }
  const body =
    asText(args['body']) ?? (typeof args['htmlBody'] === 'string' ? plain(args['htmlBody']) : undefined);
  if (body) fields.push({ label: 'Body', value: clip(body) });
  return fields;
}

export function buildPreview(req: {
  integrationId: string;
  integrationName: string;
  template: string;
  tool?: string;
  args?: Record<string, unknown>;
  message?: string;
  kind: 'tool' | 'server';
  sensitive: boolean;
  /** Milestone 7: the account that acts (from the PC's verified identity, never from the call's arguments). */
  account?: {
    connectionId: string;
    label: string | null;
    identity: string | null;
    isDefault: boolean;
    providerConnections: number;
  };
  /** The gateway's own card text (request_access): used instead of fields from the arguments. */
  fields?: Array<{ label: string; value: string }>;
}): IntegrationPreview {
  const tool = req.tool ?? 'confirm';
  const message = req.message ? clip(req.message.replace(/\*\*/g, '')) : '';
  const email = req.template === 'gmail' && EMAIL_COMPOSE.has(tool);
  const fields = req.fields
    ? req.fields.map((f) => ({ label: clip(f.label, 40), value: clip(f.value) }))
    : email && req.args
      ? emailFields(req.args)
      : req.args
        ? notionFields(tool, req.args)
        : [];
  // "From" is the connection's verified address: an agent can't make an email look like it comes from elsewhere.
  if (email && req.account?.identity) fields.unshift({ label: 'From', value: clip(req.account.identity) });
  return {
    integration: req.integrationId,
    integrationName: clip(req.integrationName, 80),
    tool: tool.slice(0, 128),
    action: clip(actionOf(req.template, tool), 120),
    sensitive: req.sensitive,
    kind: req.kind,
    ...(message ? { message } : {}),
    fields: fields.slice(0, 6),
    ...(req.account
      ? {
          connection: {
            connectionId: req.account.connectionId,
            label: req.account.label,
            identity: req.account.identity ? clip(req.account.identity, 200) : null,
            isDefault: req.account.isDefault,
            providerConnections: Math.min(50, Math.max(1, req.account.providerConnections)),
          },
        }
      : {}),
  };
}

/** Gmail tools that send at once. */
const EMAIL_SENDS = new Set(['send_message', 'reply', 'forward']);

/**
 * Why a preview of this email call would not show what is actually sent, or null when it does.
 * Workflow runs refuse such calls rather than ask with a preview that misleads (owner decision
 * 2026-12-17: no blind approval of a sensitive tool). Checked against Gmail's tool schemas:
 * `draftId` sends a saved draft and ignores every other field; `htmlBody` is what mail apps show
 * when `body` is also given; a reply without `to` goes to the original sender (or everyone);
 * a forward includes the original message; attachments aren't shown.
 */
export function emailPreviewGap(tool: string, args: Record<string, unknown>): string | null {
  if (!EMAIL_COMPOSE.has(tool)) return null;
  const has = (k: string) => {
    const v = args[k];
    return v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
  };
  if (EMAIL_SENDS.has(tool) && has('draftId')) return "it sends a saved draft, whose content can't be shown";
  if (tool === 'forward') return "it forwards a message whose content can't be shown";
  if (tool === 'reply' && (args['replyAll'] === true || !has('to')))
    return "its recipients come from the original email and can't be shown";
  if (tool === 'send_message' && !has('to') && !has('cc') && !has('bcc')) return 'it names no recipient';
  if (has('attachments')) return "it has attachments, which can't be shown";
  if (has('body') && has('htmlBody')) return 'it has both a text and an HTML body, and only one can be shown';
  return null;
}

// ───────────── Notion (remote MCP, matched by tool name) ─────────────

const NOTION_UPDATE = 'notion-update-page';

const NOTION_ACTIONS: Record<string, string> = {
  'notion-update-page': 'change a Notion page',
  'notion-create-pages': 'create Notion pages',
  'notion-move-pages': 'move Notion pages',
  'notion-duplicate-page': 'duplicate a Notion page',
  'notion-delete-pages': 'delete Notion pages',
};

const NOTION_COMMANDS: Record<string, string> = {
  update_properties: 'Change properties',
  update_content: 'Edit text',
  replace_content: 'Replace all content',
  insert_content: 'Add content',
};

/** Page settings an update_properties call may carry besides `properties`. */
const NOTION_PAGE_FLAGS = ['icon', 'cover', 'full_width', 'small_text', 'is_skill'] as const;

/** At most this many property or text changes fit the preview (6 fields, one for the page). */
const NOTION_MAX_CHANGES = 4;

function notionValue(v: unknown): string {
  if (v === null) return '(cleared)';
  if (v === '__YES__') return 'checked';
  if (v === '__NO__') return 'unchecked';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v.join(', ');
  return JSON.stringify(v);
}

/** The fields of a Notion page update: the page, what changes, and the new values. */
export function notionFields(tool: string, args: Record<string, unknown>): IntegrationPreview['fields'] {
  if (tool !== NOTION_UPDATE) return [];
  const command = typeof args['command'] === 'string' ? args['command'] : '';
  const fields: IntegrationPreview['fields'] = [];
  const page = asText(args['page_id']);
  if (page) fields.push({ label: 'Page', value: clip(page) });
  const props = args['properties'];
  if (command === 'update_properties') {
    if (props && typeof props === 'object' && !Array.isArray(props))
      for (const [k, v] of Object.entries(props as Record<string, unknown>))
        fields.push({ label: clip(k.replace(/^userDefined:/, ''), 40), value: clip(notionValue(v)) });
    for (const flag of NOTION_PAGE_FLAGS)
      if (args[flag] !== undefined)
        fields.push({ label: humanize(flag), value: clip(notionValue(args[flag])) });
  } else if (command === 'insert_content' && typeof args['content'] === 'string') {
    fields.push({ label: 'Add', value: clip(args['content']) });
  } else if (command === 'replace_content' && typeof args['new_str'] === 'string') {
    fields.push({ label: 'New content', value: clip(args['new_str']) });
  } else if (command === 'update_content' && Array.isArray(args['content_updates'])) {
    for (const u of args['content_updates'] as Array<Record<string, unknown>>)
      fields.push({
        label: 'Replace',
        value: clip(`${notionValue(u['old_str'])} → ${notionValue(u['new_str'])}`),
      });
  }
  if (NOTION_COMMANDS[command])
    fields.splice(page ? 1 : 0, 0, { label: 'Change', value: NOTION_COMMANDS[command] });
  return fields;
}

/**
 * Why a preview of this Notion update would not show what it does, or null when it does (same rule
 * as emailPreviewGap: no blind approval of a sensitive tool). Other Notion tools have no preview.
 */
export function notionPreviewGap(tool: string, args: Record<string, unknown>): string | null {
  if (tool !== NOTION_UPDATE) return null;
  const command = typeof args['command'] === 'string' ? args['command'] : '';
  if (!NOTION_COMMANDS[command]) return `its "${command || 'unknown'}" change can't be shown`;
  if (!asText(args['page_id'])) return 'it names no page';
  const known = new Set([
    'page_id',
    'command',
    'properties',
    'content',
    'new_str',
    'content_updates',
    'position',
  ]);
  for (const f of NOTION_PAGE_FLAGS) known.add(f);
  const extra = Object.keys(args).find((k) => !known.has(k) && args[k] !== undefined);
  if (extra) return `it sets "${extra}", which can't be shown`;
  if (command === 'update_properties') {
    const props = args['properties'];
    const n =
      (props && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props).length : 0) +
      NOTION_PAGE_FLAGS.filter((f) => args[f] !== undefined).length;
    if (n === 0) return 'it changes nothing that can be shown';
    if (n > NOTION_MAX_CHANGES) return `it changes ${n} things at once, more than a preview can show`;
    if (['icon', 'cover'].some((f) => args[f] !== undefined && typeof args[f] !== 'string'))
      return "its icon or cover can't be shown";
  }
  if (command === 'update_content') {
    const ops = args['content_updates'];
    if (!Array.isArray(ops) || ops.length === 0) return 'it changes nothing that can be shown';
    if (ops.length > NOTION_MAX_CHANGES)
      return `it makes ${ops.length} edits at once, more than a preview can show`;
  }
  return null;
}
