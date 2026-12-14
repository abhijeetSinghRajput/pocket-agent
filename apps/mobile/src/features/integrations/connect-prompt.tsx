import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { CircleCheck } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { signedInNow, useConnect } from '@/features/integrations/use-connect';
import {
  clearConnectIntent,
  connectIntentKey,
  updateConnectIntent,
  useConnectIntent,
  type ConnectTarget,
} from '@/lib/connect-intents';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions } from '@/lib/integrations';
import { enter, exit, layout } from '@/lib/motion';
import { radius, useTheme } from '@/lib/theme';
import { Button, Card, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';

/**
 * "Connect X?" inside a chat: the connector's mark, what it is for, and Not now / Connect. It knows nothing about
 * any one connector: what to connect (`target`) and where it was asked from (`place`, unique in the chat) are all it
 * needs. Connecting happens on the chat's PC and comes back to this same card, which then says Connected and hands
 * the connection to `onConnected` (the email drawer selects the new account; P2's agent card answers the agent).
 * Drawn as a card in the conversation, or `plain` inside a drawer.
 */
export function ConnectPrompt({
  chatId,
  deviceId,
  place,
  focusKey,
  target,
  title,
  description,
  onConnected,
  onNotNow,
  onLeave,
  fresh = false,
  connectLabel = 'Connect',
  plain = false,
}: {
  chatId: string;
  deviceId: string;
  place: string;
  /** The chat row it is drawn in (the chat comes back to it). */
  focusKey: string;
  target: ConnectTarget;
  title: string;
  description?: string;
  onConnected?: (connection: IntegrationMirror) => void;
  onNotNow?: () => void;
  /** Before its connector's screen opens over the chat (a drawer makes way; it comes back when the chat shows). */
  onLeave?: () => void;
  /** Always a new connection, never one already on the PC ("Connect another account"). */
  fresh?: boolean;
  connectLabel?: string;
  plain?: boolean;
}) {
  const { c } = useTheme();
  const router = useRouter();
  const key = connectIntentKey(chatId, place);
  const intent = useConnectIntent(key);
  const { connect, view } = useConnect(deviceId);
  const actions = useIntegrationActions(deviceId);
  const [turning, setTurning] = useState(false);
  const turnOnTarget = intent?.turnOn ? view?.integrations.find((i) => i.id === intent.turnOn) : undefined;
  /** The account signed in is the turned-off one already here (same verified email): turned on, nothing added. */
  const turnOn = async () => {
    if (!turnOnTarget) return;
    setTurning(true);
    try {
      await friendly(() => actions.update(turnOnTarget.id, { enabled: true }));
      updateConnectIntent(key, { stage: 'connected', integrationId: turnOnTarget.id, error: '' });
    } catch (err) {
      updateConnectIntent(key, { error: (err as Error).message });
    } finally {
      setTurning(false);
    }
  };
  const device = useDevices().state.data?.find((d) => d.id === deviceId);
  const offline = device ? device.status !== 'Online' : view?.online === false;

  const connection = intent?.integrationId
    ? view?.integrations.find((i) => i.id === intent.integrationId)
    : undefined;
  const live = !!connection && signedInNow(connection);
  // The PC confirms a sign-in a moment after the browser closes; a connection finished on its own screen arrives
  // the same way. Either way the card follows the connection itself.
  useEffect(() => {
    if (live && intent && intent.stage !== 'connected') updateConnectIntent(key, { stage: 'connected' });
  }, [live, intent, key]);
  // Connected only as the PC reports it. Signed in but not usable yet (a new account's setup, a key still missing):
  // finished on its own screen.
  const connected = live;
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (!connected || !connection || told.current === connection.id) return;
    told.current = connection.id;
    buzz(true);
    onConnected?.(connection);
  }, [connected, connection, onConnected]);

  const stage = connected
    ? 'connected'
    : intent?.stage === 'connected'
      ? connection
        ? 'finishing'
        : 'connecting'
      : (intent?.stage ?? 'idle');
  const busy = stage === 'connecting';
  const start = () =>
    void connect({ key, chatId, target, focusKey, title, fresh, ...(onLeave ? { onLeave } : {}) });

  const body = (
    <View style={{ gap: 16 }} testID="connect-prompt">
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
        <View
          style={{
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: c.border,
            padding: 4,
          }}
        >
          <ConnectorIcon
            integration={target.kind === 'template' ? { template: target.template } : { url: target.url }}
            size={44}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T variant="subheading" numberOfLines={1}>
            {title}
          </T>
          {description && (
            <T variant="small" tone="muted" numberOfLines={2}>
              {description}
            </T>
          )}
        </View>
      </View>

      {stage === 'connected' ? (
        <Animated.View
          entering={enter.pop}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
          accessibilityLiveRegion="polite"
          testID="connect-prompt-connected"
        >
          <CircleCheck size={18} color={c.success} />
          <T variant="smallMedium" style={{ color: c.success }}>
            Connected
          </T>
          {connection?.identity?.email && (
            <T variant="small" tone="muted" numberOfLines={1} style={{ flex: 1 }}>
              {connection.identity.email}
            </T>
          )}
        </Animated.View>
      ) : offline ? (
        <Notice tone="warning">Your PC is offline. Start Pocket Agent on it to connect {title}.</Notice>
      ) : (
        <Animated.View layout={layout} style={{ gap: 10 }}>
          {(stage === 'interrupted' || stage === 'failed') && (
            <Animated.View entering={enter.fade} exiting={exit.fade}>
              <Notice tone={stage === 'failed' ? 'danger' : 'warning'}>
                {stage === 'failed'
                  ? (intent?.error ?? `Couldn’t connect ${title}.`)
                  : 'The sign-in didn’t finish because the app was closed. Connect again to continue.'}
              </Notice>
            </Animated.View>
          )}
          {stage === 'failed' && turnOnTarget && !turnOnTarget.enabled && (
            <Button
              label={`Turn on ${turnOnTarget.identity?.email ?? title}`}
              size="lg"
              full
              loading={turning}
              disabled={turning}
              onPress={() => void turnOn()}
              style={{ borderRadius: radius.full }}
              testID="connect-turn-on"
            />
          )}
          {stage === 'finishing' && connection && (
            <T variant="small" tone="muted">
              Finish connecting {title} on its screen.
            </T>
          )}
          {onNotNow && (
            <Button
              label="Not now"
              variant="outline"
              size="lg"
              full
              disabled={busy}
              onPress={() => {
                clearConnectIntent(key);
                onNotNow();
              }}
              style={{ borderRadius: radius.full }}
              testID="connect-not-now"
            />
          )}
          <Button
            label={
              busy
                ? 'Waiting for sign-in…'
                : stage === 'finishing'
                  ? 'Continue'
                  : stage === 'interrupted' || stage === 'failed'
                    ? 'Connect again'
                    : connectLabel
            }
            size="lg"
            full
            loading={busy}
            disabled={busy}
            onPress={() =>
              stage === 'finishing' && connection
                ? (onLeave?.(),
                  router.push({
                    pathname: '/devices/[id]/integrations/[iid]',
                    params: { id: deviceId, iid: connection.id, connect: '1', back: '1' },
                  }))
                : start()
            }
            style={{ borderRadius: radius.full }}
            testID="connect-prompt-connect"
          />
        </Animated.View>
      )}
    </View>
  );

  if (plain) return body;
  return <Card style={{ padding: 16 }}>{body}</Card>;
}
