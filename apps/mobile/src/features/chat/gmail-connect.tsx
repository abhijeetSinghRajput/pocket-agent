import { isPendingSetup, setupExpired } from '@pocket-agent/core';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useState } from 'react';
import { View } from 'react-native';
import { ConnectPrompt } from '@/features/integrations/connect-prompt';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { signedInNow, useConnect } from '@/features/integrations/use-connect';
import { connectIntentKey, useConnectIntent } from '@/lib/connect-intents';
import { friendly, useIntegrationActions } from '@/lib/integrations';
import { Button, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';

const TARGET = { kind: 'template', template: 'gmail' } as const;

/** How a Gmail connection on this PC is named in the drawer: its verified address first. */
const nameOf = (i: IntegrationMirror) => i.identity?.email ?? i.google?.email ?? i.label ?? i.name;

/**
 * The email drawer's way to a sender when none is usable: the Gmail connections already on the chat's PC that
 * can't send right now (turned off: Turn on; signed out: Reconnect, on that same connection), then "Connect
 * another account" (always a new connection). Each hands the connection to `onReady`; the drawer selects the
 * account once the PC has confirmed it, and the email is still sent only from Confirm send.
 */
export function GmailConnect({
  chatId,
  deviceId,
  messageId,
  onReady,
  onNotNow,
  onLeave,
}: {
  chatId: string;
  deviceId: string;
  messageId: string;
  onReady: (connection: IntegrationMirror) => void;
  onNotNow: () => void;
  onLeave: () => void;
}) {
  const place = `email:${messageId}`;
  const key = connectIntentKey(chatId, place);
  const intent = useConnectIntent(key);
  const { connect, view } = useConnect(deviceId);
  const actions = useIntegrationActions(deviceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const signingIn = intent?.stage === 'connecting';

  // Already on this PC, not sending: turned off, or signed out. Unfinished "add account" setups are left to MCP.
  const existing = (view?.integrations ?? []).filter(
    (i) =>
      i.template === 'gmail' &&
      !isPendingSetup(i) &&
      !setupExpired(i) &&
      (!i.enabled || !signedInNow(i)) &&
      i.id !== intent?.integrationId,
  );

  const turnOn = async (i: IntegrationMirror) => {
    setBusy(i.id);
    setError(null);
    try {
      await friendly(() => actions.update(i.id, { enabled: true }));
      buzz(true);
      onReady({ ...i, enabled: true });
    } catch (err) {
      buzz(false);
      setError({ id: i.id, message: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const reconnect = (i: IntegrationMirror) =>
    void connect({ key, chatId, target: TARGET, focusKey: messageId, title: 'Gmail', reuse: i.id, onLeave });

  return (
    <View style={{ gap: 16 }}>
      {existing.length > 0 && (
        <View style={{ gap: 10 }} testID="gmail-existing">
          <T variant="overline" tone="muted">
            Gmail on this PC
          </T>
          {existing.map((i) => {
            const off = !i.enabled;
            return (
              <View key={i.id} style={{ gap: 6 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                  <ConnectorIcon integration={i} size={32} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T variant="smallMedium" numberOfLines={1}>
                      {nameOf(i)}
                    </T>
                    <T variant="caption" tone="muted">
                      {off ? 'Turned off' : 'Needs sign-in'}
                    </T>
                  </View>
                  <Button
                    label={off ? 'Turn on' : 'Reconnect'}
                    size="sm"
                    variant="secondary"
                    loading={busy === i.id}
                    disabled={!!busy || signingIn}
                    onPress={() => (off ? void turnOn(i) : reconnect(i))}
                    testID={off ? 'gmail-turn-on' : 'gmail-reconnect'}
                  />
                </View>
                {error?.id === i.id && <Notice>{error.message}</Notice>}
              </View>
            );
          })}
        </View>
      )}
      <ConnectPrompt
        plain
        chatId={chatId}
        deviceId={deviceId}
        place={place}
        focusKey={messageId}
        target={TARGET}
        title="Gmail"
        description={
          existing.length
            ? 'Or connect a different Gmail account on this PC.'
            : 'Connect Gmail on this PC to send this email from your account.'
        }
        fresh={existing.length > 0}
        connectLabel={existing.length ? 'Connect another account' : 'Connect'}
        onConnected={onReady}
        onNotNow={onNotNow}
        onLeave={onLeave}
      />
    </View>
  );
}
