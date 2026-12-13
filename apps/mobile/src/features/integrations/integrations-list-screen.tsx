import { groupConnections, integrationErrorMessage, isPendingSetup, timeAgo } from '@pocket-agent/core';
import type { SealReadiness } from '@pocket-agent/core/seal-guard';
import { useRouter } from 'expo-router';
import { Plug, Plus } from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AddConnectorMenu,
  recommendedConnectors,
  useAddTemplate,
} from '@/features/integrations/add-connector';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { CountBadge, Group, RichRow, Tag } from '@/features/integrations/detail-rows';
import { Banner, Command, StatusDot } from '@/features/integrations/parts';
import { useDevices } from '@/lib/data';
import { pinStateFor, useIntegrations, type IntegrationsView } from '@/lib/integrations';
import { enter } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { Button, IconButton, T } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';

/** Whether changes can be sent to this PC now, and if not, why. */
export function changesBlocked(data: IntegrationsView): string | null {
  if (!data.supported) return integrationErrorMessage('agent_outdated');
  if (!data.online) return integrationErrorMessage('device_offline');
  if (!data.phoneChanges) return integrationErrorMessage('phone_changes_off');
  return null;
}

/** The PC's key and this phone's pin, re-read whenever the server's key or verification changes. */
export function useSealReadiness(deviceId: string, data: IntegrationsView | null): SealReadiness | null {
  const [readiness, setReadiness] = useState<SealReadiness | null>(null);
  const keyId = data?.key?.keyId;
  const verified = data?.key?.verified;
  const serverKey = data?.key ?? null;
  useEffect(() => {
    if (!data) return;
    let alive = true;
    void pinStateFor(deviceId, serverKey).then((r) => alive && setReadiness(r));
    return () => {
      alive = false;
    };
    // Re-read only when the key or its verification changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, keyId, verified, !!data]);
  return readiness;
}

function KeyBanner({ deviceId, readiness }: { deviceId: string; readiness: SealReadiness | null }) {
  const router = useRouter();
  if (!readiness || readiness.ok) return null;
  if (readiness.reason === 'no_key') return null;
  const verify = () => router.push({ pathname: '/devices/[id]/verify-key', params: { id: deviceId } });
  const text =
    readiness.reason === 'self_test_failed'
      ? integrationErrorMessage('self_test_failed')
      : readiness.reason === 'key_changed'
        ? "This PC's key changed. Compare the new code with the PC's screen before setting any token."
        : readiness.reason === 'pin_unavailable' || readiness.reason === 'key_invalid'
          ? integrationErrorMessage(readiness.reason)
          : 'Verify this PC to set tokens from this phone: compare a code with the PC’s screen.';
  return (
    <Banner>
      <View style={{ gap: 10 }}>
        <T variant="small">{text}</T>
        {readiness.reason !== 'self_test_failed' && (
          <Button
            label="Verify this PC"
            size="sm"
            variant="outline"
            onPress={verify}
            testID="verify-pc-banner"
          />
        )}
      </View>
    </Banner>
  );
}

export function IntegrationsListScreen({ deviceId }: { deviceId: string }) {
  const { c } = useTheme();
  const devices = useDevices();
  const device = devices.state.data?.find((d) => d.id === deviceId);
  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar
        title="MCP"
        subtitle={device?.name ?? 'PC'}
        right={<AddConnectorButton deviceId={deviceId} />}
      />
      <IntegrationsList deviceId={deviceId} />
    </View>
  );
}

/** The header's "+": opens the Add a connector menu (hidden until the PC can manage connectors). */
export function AddConnectorButton({ deviceId }: { deviceId: string }) {
  const { state } = useIntegrations(deviceId);
  const data = state.data;
  const [menu, setMenu] = useState(false);
  if (!data?.supported) return null;
  return (
    <Animated.View entering={enter.fade}>
      <IconButton
        icon={Plus}
        label="Add a connector"
        tone="default"
        filled
        testID="add-integration"
        onPress={() => setMenu(true)}
      />
      <AddConnectorMenu
        deviceId={deviceId}
        open={menu}
        blocked={changesBlocked(data)}
        onClose={() => setMenu(false)}
      />
    </Animated.View>
  );
}

/** One PC's integrations as a scrolling list (its own screen, or the Integrations tab with one PC). */
export function IntegrationsList({
  deviceId,
  bottomInset = 0,
  footer,
}: {
  deviceId: string;
  /** Extra room at the bottom (the tab bar). */
  bottomInset?: number;
  footer?: ReactNode;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state, refresh, refreshing } = useIntegrations(deviceId);
  const data = state.data;
  const readiness = useSealReadiness(deviceId, data);
  const blocked = data ? changesBlocked(data) : null;
  const adding = useAddTemplate(deviceId);
  // Verified connectors not on this PC yet, one tap to add (hidden while changes can't reach the PC).
  const recommended = data && data.supported && !blocked ? recommendedConnectors(data) : [];

  return (
    <ScrollView
      contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + bottomInset + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          tintColor={c.primary}
          colors={[c.primary]}
          progressBackgroundColor={c.card}
        />
      }
    >
      {state.status === 'loading' && (
        <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
          <Skeleton height={72} />
          <Skeleton height={72} />
        </View>
      )}
      {state.status === 'error' && <Notice>{state.error}</Notice>}
      {data && (
        <>
          {!data.supported ? (
            <Banner>
              <View style={{ gap: 8 }}>
                <T variant="small">
                  Update Pocket Agent on this PC to manage its integrations from here (needs 3.1.0 or newer).
                </T>
                <Command>pocket-agent update</Command>
              </View>
            </Banner>
          ) : !data.online ? (
            <Notice tone="warning">
              {`PC offline · updated ${data.updatedAt ? timeAgo(data.updatedAt) : 'never'}. Changes are off until it’s back.`}
            </Notice>
          ) : !data.phoneChanges ? (
            <Banner>
              <View style={{ gap: 8 }}>
                <T variant="small">
                  Changes from the app are turned off on this PC. To allow them, run there:
                </T>
                <Command>pocket-agent mcp phone-changes enable</Command>
              </View>
            </Banner>
          ) : null}
          {data.supported && <KeyBanner deviceId={deviceId} readiness={readiness} />}
          {data.integrations.length === 0 && data.supported && recommended.length === 0 ? (
            <EmptyState
              icon={Plug}
              title="No integrations on this PC"
              body="Connect Gmail, GitHub or another MCP server once, and every coding agent on this PC can use it."
            />
          ) : data.integrations.length === 0 ? null : (
            // One row per service (Milestone 7): its accounts are inside, on the provider screen.
            (() => {
              const groups = groupConnections(data.integrations, {
                ...(data.providers ? { providers: data.providers } : {}),
                pcOnline: data.online,
              });
              return (
                <Animated.View entering={enter.rise(0)}>
                  <Group
                    title="CONNECTED"
                    right={`${groups.length} ${groups.length === 1 ? 'connector' : 'connectors'}`}
                  >
                    {groups.map((g) => {
                      const all = g.connections;
                      const changed = all.some((i) => i.tools.some((t) => t.changed));
                      const untrusted = all.some((i) => i.trust === 'untrusted');
                      const unfinished = all.some(isPendingSetup);
                      const summary =
                        g.activeCount === 0 ? 'Not set up yet' : `${g.status.label} · ${g.countText}`;
                      // Tools of its set-up accounts, each tool once (every account of a service has the same).
                      const tools = new Set(
                        all.filter((i) => !isPendingSetup(i)).flatMap((i) => i.tools.map((t) => t.name)),
                      ).size;
                      const toolsText = `${tools} ${tools === 1 ? 'tool' : 'tools'}`;
                      return (
                        <RichRow
                          key={g.provider}
                          testID="integration-card"
                          accessibilityLabel={`${g.name}, ${summary}${g.activeCount ? `, ${toolsText}` : ''}${untrusted ? ', untrusted' : ''}`}
                          left={<ConnectorIcon integration={all[0]!} size={32} />}
                          title={g.name}
                          lines={[
                            <View key="s" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                              <StatusDot tone={g.status.tone} />
                              <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                                {summary}
                              </T>
                            </View>,
                          ]}
                          right={
                            g.activeCount === 0 ? (
                              <T variant="bodyMedium" tone="muted">
                                Set up
                              </T>
                            ) : (
                              <CountBadge count={tools} label={toolsText} />
                            )
                          }
                          tags={[
                            untrusted && <Tag key="u" label="Untrusted" tone="warning" />,
                            changed && <Tag key="c" label="Tools changed" tone="warning" />,
                            unfinished && <Tag key="f" label="Setup not finished" tone="warning" />,
                            g.cliManaged && <Tag key="p" label="Added on the PC" />,
                          ]}
                          onPress={() =>
                            router.push({
                              pathname: '/devices/[id]/integrations/p/[provider]',
                              params: { id: deviceId, provider: g.provider },
                            })
                          }
                        />
                      );
                    })}
                  </Group>
                </Animated.View>
              );
            })()
          )}
          {recommended.length > 0 && (
            <Animated.View entering={enter.rise(1)}>
              <Group title="RECOMMENDED" testID="recommended-connectors">
                {recommended.map((r) => (
                  <RichRow
                    key={r.connector}
                    testID={`recommended-${r.connector}`}
                    accessibilityLabel={`${r.title}, verified, connect`}
                    left={<ConnectorIcon integration={{ template: r.template, url: null }} size={40} />}
                    title={r.title}
                    lines={[
                      <T key="s" variant="small" tone="muted" numberOfLines={1}>
                        {adding.pending === r.connector ? 'Adding…' : 'Verified · tap to connect'}
                      </T>,
                    ]}
                    onPress={() => void adding.add(r.connector, r.template)}
                  />
                ))}
              </Group>
            </Animated.View>
          )}
          {!!adding.error && recommended.length > 0 && <Notice>{adding.error}</Notice>}
        </>
      )}
      {footer}
    </ScrollView>
  );
}
