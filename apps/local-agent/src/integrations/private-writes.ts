/**
 * Private writes (owner decision 2026-12-18, docs/workflow-ai-first-plan.md): a short, fixed list of
 * tools whose effect stays inside the user's own account. A workflow run may use them without asking
 * when the user approved that exact tool for that workflow. Everything else that writes keeps the
 * unattended rule (preview and ask, or refuse).
 *
 * Why these are safe enough unattended: a run reads untrusted content (mail), so it may be steered by
 * text in it. The dangerous outcomes are sending data out (mail, invites, sharing, public pages,
 * remote images that leak data in their URL) and destroying data. None of these tools do either
 * under the argument checks below; the checks fail closed (an unknown shape is not private).
 */

export type PrivateWriteCheck = { ok: true } | { ok: false; why: string };

type Args = Record<string, unknown>;
type Rule = (args: Args) => PrivateWriteCheck;

const OK: PrivateWriteCheck = { ok: true };
const no = (why: string): PrivateWriteCheck => ({ ok: false, why });

/** Markup that makes a viewer fetch a remote URL (data can leak in the URL). */
const REMOTE_FETCH = /!\[[^\]]*\]\(|<\s*(img|image|embed|video|audio|iframe|file|pdf|source|object)\b/i;

function noRemoteFetch(args: Args, fields: string[]): PrivateWriteCheck {
  for (const f of fields) {
    const v = args[f];
    if (v === undefined || v === null) continue;
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    if (REMOTE_FETCH.test(text)) return no(`${f} embeds an image or file, which isn't allowed unattended`);
  }
  return OK;
}

const empty = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

const RULES: Record<string, Record<string, Rule>> = {
  gmail: {
    // A draft is only seen by the user until they send it themselves.
    create_draft: (a) => noRemoteFetch(a, ['body', 'htmlBody', 'html', 'content']),
    update_draft: (a) => noRemoteFetch(a, ['body', 'htmlBody', 'html', 'content']),
    create_label: () => OK,
    label_message: () => OK,
    label_thread: () => OK,
    unlabel_message: () => OK,
    unlabel_thread: () => OK,
  },
  'google-calendar': {
    // An event with guests sends invitations; another calendar may belong to someone else.
    create_event: (a) => {
      if (!empty(a['attendees']) || !empty(a['attendeeEmails']))
        return no('an event with guests sends invitations');
      if (!empty(a['calendarId']) && a['calendarId'] !== 'primary')
        return no('only your primary calendar is a private write');
      if (typeof a['visibility'] === 'string' && a['visibility'].toLowerCase() === 'public')
        return no('a public event is shared');
      if (!empty(a['attachments'])) return no('attachments are shared files');
      return OK;
    },
  },
  notion: {
    // A new page under a parent the user owns. Moving, sharing, deleting and editing existing pages are not here.
    'notion-create-pages': (a) => noRemoteFetch(a, ['pages', 'content']),
  },
};

/** Whether a call is a private write. Unknown providers or tools are not. */
export function privateWrite(provider: string, tool: string, args: Args): PrivateWriteCheck {
  const rule = RULES[provider]?.[tool];
  if (!rule) return no('not a private write');
  try {
    return rule(args ?? {});
  } catch {
    return no('arguments could not be checked');
  }
}

/** Whether a tool can ever be a private write (for building and showing a workflow's policy). */
export function isPrivateWriteTool(provider: string, tool: string): boolean {
  return Boolean(RULES[provider]?.[tool]);
}
