import { emailBodyText, emailFailure, emailSends } from '@pocket-agent/core';
import { EmailReceipt, GmailSenders, type EmailDraft, type GmailSender } from '@pocket-agent/protocol';
import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { useRouter } from 'expo-router';
import { Check, Copy, Mail, Send } from 'lucide-react-native';
import { useState, useSyncExternalStore } from 'react';
import { ScrollView, View } from 'react-native';
import { Markdown } from '@/features/chat/markdown';
import { apiRequest } from '@/lib/api';
import { useTheme } from '@/lib/theme';
import { Avatar, Button, Card, Divider, Press, T } from '@/ui/core';
import { Sheet } from '@/ui/sheet';

export function EmailCard({ draft, messageId }: { draft: EmailDraft; messageId: string }) {
  const { c } = useTheme();
  const router = useRouter();
  const state = useSyncExternalStore(emailSends.subscribe, () => emailSends.get(messageId));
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
    <View testID="email-card">
      <Card style={{ padding: 16, gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Mail size={18} color={c.mutedForeground} />
          <T variant="smallMedium" style={{ flex: 1 }}>
            Email
          </T>
          <T variant="small" tone={state.status === 'failed' ? 'danger' : 'muted'}>
            {status}
          </T>
        </View>
        {fields.map(([label, value]) =>
          value ? (
            <View key={label} style={{ flexDirection: 'row', gap: 8 }}>
              <T variant="small" tone="muted" style={{ width: 56 }}>
                {label}
              </T>
              <T variant="small" style={{ flex: 1 }}>
                {value}
              </T>
            </View>
          ) : null,
        )}
        <Divider />
        <Markdown text={draft.body} contained />
        {state.status !== 'draft' && (
          <T variant="small" tone="muted">
            From {state.sender.email}
          </T>
        )}
        {state.status === 'failed' && (
          <T variant="small" tone="danger" accessibilityLiveRegion="polite">
            {state.message}
          </T>
        )}
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            label={copied ? 'Copied' : 'Copy'}
            variant="secondary"
            icon={copied ? Check : Copy}
            style={{ flex: 1 }}
            onPress={() =>
              void Clipboard.setStringAsync(
                fields
                  .filter(([, value]) => value)
                  .map(([label, value]) => `${label}: ${value}`)
                  .join('\n') +
                  '\n\n' +
                  emailBodyText(draft.body),
              ).then(() => setCopied(true))
            }
          />
          {!blocked && (
            <Button
              label={check ? 'Retry safely' : state.status === 'failed' ? 'Retry' : 'Send email'}
              icon={Send}
              style={{ flex: 1 }}
              onPress={() => (check ? void send(state.sender, state.requestId) : void choose())}
            />
          )}
        </View>
        <Sheet open={open} onClose={() => setOpen(false)} title="Send from Gmail">
          <ScrollView style={{ maxHeight: 360 }} keyboardShouldPersistTaps="handled">
            {loadError ? (
              <>
                <T tone="danger">{loadError}</T>
                <Button label="Retry" onPress={() => void choose()} />
              </>
            ) : !accounts ? (
              <T tone="muted">Loading accounts…</T>
            ) : !accounts.length ? (
              <Button
                label="Connect Gmail"
                onPress={() => {
                  setOpen(false);
                  router.push('/integrations');
                }}
              />
            ) : (
              accounts.map((account) => (
                <Press
                  key={`${account.deviceId}/${account.connectionId}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected === account, disabled: !account.available }}
                  disabled={!account.available}
                  onPress={() => setSelected(account)}
                  style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 12, gap: 12 }}
                >
                  <Avatar name={account.name} url={account.avatarUrl} />
                  <View style={{ flex: 1 }}>
                    <T variant="smallMedium">{account.name}</T>
                    <T variant="small" tone="muted">
                      {account.email}
                    </T>
                    <T variant="small" tone="muted">
                      {account.unavailableReason ?? account.deviceName}
                    </T>
                  </View>
                  {selected === account && <Check size={20} color={c.primary} />}
                </Press>
              ))
            )}
          </ScrollView>
          {selected && (
            <Button
              label="Confirm send"
              icon={Send}
              full
              onPress={() => void send(selected, state.status === 'draft' ? messageId : Crypto.randomUUID())}
            />
          )}
        </Sheet>
      </Card>
    </View>
  );
}
