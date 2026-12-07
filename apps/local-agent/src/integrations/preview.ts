import { INTEGRATION_PREVIEW_BODY_MAX, type IntegrationPreview } from '@pocket-agent/protocol';

/**
 * What the phone shows for an integration approval (owner decision 2026-12-06, option A): the
 * integration and the action in plain words; for email, To / Cc / Bcc / Subject and the first 300
 * characters of the body. Nothing else of the arguments: any other tool shows no values.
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
  return (template === 'gmail' ? GMAIL_ACTIONS[tool] : undefined) ?? `use ${humanize(tool) || 'a tool'}`;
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
