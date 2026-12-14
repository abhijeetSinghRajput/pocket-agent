import { emailBodyText, emailFailure, emailSends } from '@pocket-agent/core';
import { EmailReceipt, GmailSenders, type EmailDraft, type GmailSender } from '@pocket-agent/protocol';
import * as Clipboard from 'expo-clipboard';
import * as Crypto from 'expo-crypto';
import { useIsFocused, useRouter } from 'expo-router';
import { Check, Copy, Mail, Send } from 'lucide-react-native';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ScrollView, View } from 'react-native';
import { useChatPlace } from '@/features/chat/chat-place';
import { Markdown } from '@/features/chat/markdown';
import { ConnectPrompt } from '@/features/integrations/connect-prompt';
import { apiRequest } from '@/lib/api';
import { clearConnectIntent, connectIntentKey, useConnectIntent } from '@/lib/connect-intents';
import { useTheme } from '@/lib/theme';
import { Avatar, Button, Card, Divider, Press, T } from '@/ui/core';
import { Sheet } from '@/ui/sheet';

/** The same sender (lists are loaded again, so not the same object). */
const same = (a: GmailSender | null, b: GmailSender) =>
  !!a && a.deviceId === b.deviceId && a.connectionId === b.connectionId;

export function EmailCard({ draft, messageId }: { draft: EmailDraft; messageId: string }) {
  const { c } = useTheme();
  const router = useRouter();
  const state = useSyncExternalStore(emailSends.subscribe, () => emailSends.get(messageId));
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<GmailSender[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<GmailSender | null>(null);
  const [copied, setCopied] = useState(false);
  // Inside a chat, Gmail can be connected right here (on the chat's PC) and the drawer comes back as it was.
  const place = useChatPlace();
  const intentKey = place ? connectIntentKey(place.chatId, `email:${messageId}`) : '';
  const intent = useConnectIntent(intentKey);
  // A Gmail account just connected: picked once its sender shows up, never sent by itself.
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  // Connected, but the PC hadn't confirmed the account's address in time: checked again on a tap.
  const [unchecked, setUnchecked] = useState<string | null>(null);

  async function load() {
    try {
      const list = await apiRequest('/integrations/gmail/senders', GmailSenders);
      setAccounts(list);
      return list;
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load Gmail accounts.');
      return null;
    }
  }

  async function choose() {
    setSelected(null);
    setLoadError('');
    setAccounts(null);
    setOpen(true);
    await load();
  }

  // Back in the chat with a Gmail connection under way for this email: from the connector's own screen (the
  // drawer made way for it), or after the app was closed. The drawer opens again where it was.
  const focused = useIsFocused();
  const under = !!intent;
  useEffect(() => {
    if (!under || !focused || open) return;
    // Once the chat is laid out again (a Modal opened during a screen change can come up behind it).
    const t = setTimeout(() => void choose(), 250);
    return () => clearTimeout(t);
    // Only when the chat is shown again or a record is found, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [under, focused]);

  // The PC checks the new account (its address) a moment after the sign-in: wait for it, then select it.
  useEffect(() => {
    if (!waitingFor) return;
    let live = true;
    let tries = 0;
    const tick = async () => {
      const list = await load();
      if (!live) return;
      const found = list?.find((a) => a.connectionId === waitingFor && a.available);
      if (found) {
        setSelected(found);
        setWaitingFor(null);
      } else if (++tries < 12) setTimeout(() => void tick(), 1500);
      else {
        setUnchecked(waitingFor);
        setWaitingFor(null);
      }
    };
    void tick();
    return () => {
      live = false;
    };
  }, [waitingFor]);

  const close = () => {
    setOpen(false);
    setWaitingFor(null);
    setUnchecked(null);
    if (intentKey) clearConnectIntent(intentKey);
  };

  async function send(sender: GmailSender, requestId: string) {
    const current = emailSends.get(messageId);
    if (current.status === 'sending' || current.status === 'sent') return;
    emailSends.set(messageId, { status: 'sending', sender, requestId });
    close();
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
        <Sheet open={open} onClose={close} title="Send from Gmail">
          <ScrollView style={{ maxHeight: 360 }} keyboardShouldPersistTaps="handled">
            {loadError ? (
              <>
                <T tone="danger">{loadError}</T>
                <Button label="Retry" onPress={() => void choose()} />
              </>
            ) : !accounts ? (
              <T tone="muted">Loading accounts…</T>
            ) : (!accounts.length || waitingFor || unchecked) && place ? (
              <View style={{ gap: 12 }}>
                <ConnectPrompt
                  plain
                  chatId={place.chatId}
                  deviceId={place.deviceId}
                  place={`email:${messageId}`}
                  focusKey={messageId}
                  target={{ kind: 'template', template: 'gmail' }}
                  title="Gmail"
                  description="Connect Gmail on this PC to send this email from your account."
                  onConnected={(connection) => {
                    if (connection.connectionId) setWaitingFor(connection.connectionId);
                    else void load();
                  }}
                  onNotNow={close}
                  onLeave={() => setOpen(false)}
                />
                {waitingFor && (
                  <T variant="small" tone="muted" accessibilityLiveRegion="polite">
                    Checking your Gmail account…
                  </T>
                )}
                {unchecked && !waitingFor && (
                  <View style={{ gap: 8 }}>
                    <T variant="small" tone="muted">
                      Gmail is connected, but your PC hasn’t confirmed the account yet.
                    </T>
                    <Button
                      label="Check again"
                      variant="secondary"
                      onPress={() => {
                        setWaitingFor(unchecked);
                        setUnchecked(null);
                      }}
                    />
                  </View>
                )}
              </View>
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
                  accessibilityState={{ checked: same(selected, account), disabled: !account.available }}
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
                  {same(selected, account) && <Check size={20} color={c.primary} />}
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
