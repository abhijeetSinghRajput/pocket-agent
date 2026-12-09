import { EmailDraft, type GmailSender, type IntegrationMirror } from '@pocket-agent/protocol';

/** Structured assistant output. Ordinary conversation and malformed drafts remain chat text. */
export function emailDraftParts(text: string): { draft: EmailDraft; before: string; after: string } | null {
  const fenced = /^```email[^\S\n]*\n([\s\S]+?)\n```[^\S\n]*$/im.exec(text);
  if (fenced) {
    try {
      const { data: draft } = EmailDraft.safeParse(JSON.parse(fenced[1]!));
      if (!draft) return null;
      return {
        draft,
        before: text.slice(0, fenced.index).trim(),
        after: text.slice(fenced.index + fenced[0].length).trim(),
      };
    } catch {
      return null;
    }
  }
  const lines = text.trim().split(/\r?\n/);
  const start = lines.findIndex((line) =>
    /^(?:\*\*)?(?:to|cc|bcc)(?:\*\*)?:?(?:\*\*)?\s+(?:`)?[^\s@]+@/i.test(line.trim()),
  );
  if (start < 0) return null;
  const fields: Record<string, string[]> = {};
  let subject: string | undefined;
  let idx = start;
  while (idx < lines.length) {
    const line = lines[idx++]!.trim();
    const header = /^(?:\*\*)?(to|cc|bcc|subject)(?:\*\*)?:?(?:\*\*)?\s+(.+)$/i.exec(line);
    if (!header) return null;
    const label = header[1]!.toLowerCase();
    if (label === 'subject') {
      subject = header[2]!;
      break;
    }
    if (fields[label]) return null;
    fields[label] = header[2]!
      .replaceAll('`', '')
      .split(/[,;]/)
      .map((address) => address.trim());
  }
  if (!subject || (!fields['to'] && !fields['cc'] && !fields['bcc']) || lines[idx]?.trim()) return null;
  const { data: draft } = EmailDraft.safeParse({
    to: fields['to'] ?? [],
    cc: fields['cc'],
    bcc: fields['bcc'],
    subject,
    body: lines.slice(idx + 1).join('\n'),
  });
  return draft ? { draft, before: lines.slice(0, start).join('\n').trim(), after: '' } : null;
}

export function parseEmailDraft(text: string): EmailDraft | null {
  return emailDraftParts(text)?.draft ?? null;
}

/** Use plain Gmail body text while preserving linked URLs that Markdown otherwise hides. */
export function emailBodyText(body: string): string {
  return body.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)');
}

export function gmailSender(account: IntegrationMirror) {
  const address = account.identity?.email ?? account.identity?.display;
  if (
    account.template !== 'gmail' ||
    !account.enabled ||
    account.setup?.state === 'pending' ||
    !account.connectionId ||
    !account.identity?.verified ||
    account.identity.kind !== 'email' ||
    !address ||
    !/^[^\s@]+@[^\s@]+$/.test(address) ||
    account.status.state === 'disabled' ||
    account.status.state === 'needs_auth'
  )
    return null;
  return {
    connectionId: account.connectionId,
    email: address,
    name: account.identity.name ?? account.label ?? address,
    avatarUrl: account.identity.avatarUrl,
  };
}

export type EmailSendState =
  | { status: 'draft' }
  | { status: 'sending' | 'sent'; sender: GmailSender; requestId: string }
  | {
      status: 'failed';
      sender: GmailSender;
      requestId: string;
      message: string;
      retry: 'send' | 'check' | 'none';
    };

const initial: EmailSendState = { status: 'draft' };
const sends = new Map<string, EmailSendState>();
const observers = new Set<() => void>();
export const emailSends = {
  get: (key: string): EmailSendState => sends.get(key) ?? initial,
  subscribe(listener: () => void) {
    observers.add(listener);
    return () => {
      observers.delete(listener);
    };
  },
  set(key: string, state: EmailSendState) {
    sends.set(key, state);
    for (const listener of observers) listener();
  },
};

export function emailFailure(
  err: unknown,
  sender: GmailSender,
  requestId: string,
  recovering = false,
): EmailSendState {
  const code = typeof err === 'object' && err ? (err as { code?: string }).code : undefined;
  const knownUnsent = new Set([
    'account_mismatch',
    'device_offline',
    'not_supported',
    'not_found',
    'policy_refused',
    'phone_changes_off',
  ]);
  const retry =
    code === 'delivery_unknown' || code === 'replayed' || (recovering && code && knownUnsent.has(code))
      ? 'none'
      : code && knownUnsent.has(code)
        ? 'send'
        : 'check';
  const message = err instanceof Error ? err.message : 'Gmail did not confirm delivery.';
  return { status: 'failed', sender, requestId, message, retry };
}
