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
