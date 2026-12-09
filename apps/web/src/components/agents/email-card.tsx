'use client';

import { emailBodyText, emailFailure, emailSends } from '@pocket-agent/core';
import { EmailReceipt, GmailSenders, type EmailDraft, type GmailSender } from '@pocket-agent/protocol';
import { Check, Copy, Mail, Send } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { Markdown } from '@/components/agents/markdown';
import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import { apiRequest } from '@/lib/api';

export function EmailCard({ draft, messageId }: { draft: EmailDraft; messageId: string }) {
  const state = useSyncExternalStore(
    emailSends.subscribe,
    () => emailSends.get(messageId),
    () => emailSends.get(''),
  );
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<GmailSender[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<GmailSender | null>(null);
  const [copied, setCopied] = useState(false);

  async function choose() {
    setSelected(null);
    setLoadError('');
    setAccounts(null);
    setOpen(true);
    try {
      setAccounts(await apiRequest('/integrations/gmail/senders', GmailSenders));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load Gmail accounts.');
    }
  }

  async function send(sender: GmailSender, requestId: string) {
    const current = emailSends.get(messageId);
    if (current.status === 'sending' || current.status === 'sent') return;
    emailSends.set(messageId, { status: 'sending', sender, requestId });
    setOpen(false);
    try {
      const result = await apiRequest(
        `/devices/${sender.deviceId}/integrations/${sender.connectionId}/gmail/send`,
        EmailReceipt,
        {
          method: 'POST',
          body: {
            idempotencyKey: requestId,
            senderEmail: sender.email,
            draft: { ...draft, body: emailBodyText(draft.body) },
          },
        },
      );
      if (result.senderEmail !== sender.email) throw new Error('Gmail did not confirm the selected sender.');
      emailSends.set(messageId, { status: 'sent', sender, requestId });
    } catch (err) {
      emailSends.set(
        messageId,
        emailFailure(err, sender, requestId, current.status === 'failed' && current.retry === 'check'),
      );
    }
  }

  const fields = [
    ['To', draft.to.join(', ')],
    ['CC', draft.cc?.join(', ')],
    ['BCC', draft.bcc?.join(', ')],
    ['Subject', draft.subject],
  ];
  const check = state.status === 'failed' && state.retry === 'check';
  const blocked =
    state.status === 'sent' ||
    state.status === 'sending' ||
    (state.status === 'failed' && state.retry === 'none');
  const status =
    state.status === 'sent'
      ? 'Sent'
      : state.status === 'failed'
        ? 'Failed'
        : state.status === 'sending'
          ? 'Sending…'
          : 'Draft';
  return (
    <section className="flex flex-col gap-3 rounded-2xl border bg-card p-4" data-testid="email-card">
      <div className="flex items-center gap-2">
        <Mail className="size-[18px] text-muted-foreground" aria-hidden />
        <h3 className="flex-1 text-sm font-semibold">Email</h3>
        <span
          className={state.status === 'failed' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
          role="status"
        >
          {status}
        </span>
      </div>
      <dl className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2 text-sm">
        {fields.map(([label, value]) =>
          value ? (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
      <div className="border-t pt-3">
        <Markdown text={draft.body} />
      </div>
      {state.status !== 'draft' && <p className="text-sm text-muted-foreground">From {state.sender.email}</p>}
      {state.status === 'failed' && (
        <p className="text-sm text-destructive" role="alert">
          {state.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .writeText(
                fields
                  .filter(([, value]) => value)
                  .map(([label, value]) => `${label}: ${value}`)
                  .join('\n') +
                  '\n\n' +
                  emailBodyText(draft.body),
              )
              .then(() => setCopied(true))
              .catch(() => setCopied(false))
          }
        >
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
        {!blocked && (
          <Button onClick={() => (check ? void send(state.sender, state.requestId) : void choose())}>
            <Send />
            {check ? 'Retry safely' : state.status === 'failed' ? 'Retry' : 'Send email'}
          </Button>
        )}
      </div>
      <Sheet open={open} onOpenChange={setOpen} title="Send from Gmail" placement="bottom">
        <div className="flex max-h-96 flex-col gap-2 overflow-y-auto">
          {loadError ? (
            <>
              <p role="alert" className="text-destructive">
                {loadError}
              </p>
              <Button onClick={() => void choose()}>Retry</Button>
            </>
          ) : !accounts ? (
            <p role="status" className="py-3 text-muted-foreground">
              Loading accounts…
            </p>
          ) : !accounts.length ? (
            <Button asChild>
              <a href="pocketagent://integrations">Connect Gmail in Pocket Agent</a>
            </Button>
          ) : (
            accounts.map((account) => (
              <button
                type="button"
                key={`${account.deviceId}/${account.connectionId}`}
                role="radio"
                aria-checked={selected === account}
                disabled={!account.available}
                onClick={() => setSelected(account)}
                className="flex items-center gap-3 rounded-xl bg-card p-3 text-left disabled:opacity-60"
              >
                <span className="relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-full bg-secondary">
                  {account.name[0]?.toUpperCase()}
                  {account.avatarUrl && (
                    // The original verified account photo is already hosted by Google.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={account.avatarUrl}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="absolute inset-0 size-full object-cover"
                      onError={(event) => {
                        event.currentTarget.hidden = true;
                      }}
                    />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium">{account.name}</span>
                  <span className="block break-words text-sm text-muted-foreground">{account.email}</span>
                  <span className="block text-xs text-muted-foreground">
                    {account.unavailableReason ?? account.deviceName}
                  </span>
                </span>
                {selected === account && <Check className="size-5 text-primary" aria-hidden />}
              </button>
            ))
          )}
        </div>
        {selected && (
          <Button
            className="mt-3 w-full"
            onClick={() => void send(selected, state.status === 'draft' ? messageId : crypto.randomUUID())}
          >
            <Send />
            Confirm send
          </Button>
        )}
      </Sheet>
    </section>
  );
}
