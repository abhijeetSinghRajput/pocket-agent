import { groupConnections } from '@pocket-agent/core';
import type { DeviceDto } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ChevronRight, Monitor, ShieldCheck } from 'lucide-react-native';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PLATFORM } from '@/features/devices/device-status';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { AddConnectorButton, IntegrationsList } from '@/features/integrations/integrations-list-screen';
import { useDevices } from '@/lib/data';
import { useIntegrations } from '@/lib/integrations';
import { useTheme } from '@/lib/theme';
import { Card, IconTile, Press, T } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Screen, TAB_BAR_HEIGHT } from '@/ui/screen';

/**
 * The MCP tab (integrations): with one PC, its integrations right here; with more, pick a PC. Also where
 * `pocketagent://integrations` (the Google sign-in page's "Back to Pocket Agent") lands.
 */
export function IntegrationsTab() {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state, refresh } = useDevices();
  const pcs = (state.data ?? []).filter((d) => d.status !== 'Revoked');
  const only = state.data && pcs.length === 1 ? pcs[0]! : null;
  // Online PCs first; the API's order is kept within each group.
  const sorted = [...pcs].sort((a, b) => Number(b.status === 'Online') - Number(a.status === 'Online'));

  return (
    <Screen
      title="MCP"
      subtitle={only ? only.name : pcs.length > 1 ? 'Choose a PC' : undefined}
      scroll={false}
      actions={only ? <AddConnectorButton deviceId={only.id} /> : undefined}
    >
      {only ? (
        <IntegrationsList deviceId={only.id} bottomInset={TAB_BAR_HEIGHT} footer={<EncryptionCheckRow />} />
      ) : (
        <ScrollView
          contentContainerStyle={{
            padding: 16,
            paddingTop: 0,
            gap: 12,
            paddingBottom: insets.bottom + TAB_BAR_HEIGHT + 24,
          }}
          refreshControl={
            <RefreshControl
              refreshing={false}
              onRefresh={() => void refresh()}
              tintColor={c.primary}
              colors={[c.primary]}
              progressBackgroundColor={c.card}
            />
          }
        >
          {state.status === 'loading' && <Skeleton height={120} />}
          {state.status === 'error' && <Notice>{state.error}</Notice>}
          {state.data && pcs.length === 0 && (
            <EmptyState icon={Monitor} title="No PCs yet" body="Connect a PC under Devices first." />
          )}
          {pcs.length > 1 &&
            sorted.map((d) => (
              <PcCard
                key={d.id}
                device={d}
                onPress={() => router.push({ pathname: '/devices/[id]/integrations', params: { id: d.id } })}
              />
            ))}
          {pcs.length > 0 && <EncryptionCheckRow />}
        </ScrollView>
      )}
    </Screen>
  );
}

const ICON = 28;
const MAX_ICONS = 6;

/** One PC to pick: its icon with an online/offline dot, and the MCP servers connected on it. */
function PcCard({ device, onPress }: { device: DeviceDto; onPress: () => void }) {
  const { c } = useTheme();
  const { icon, label } = PLATFORM[device.platform];
  const online = device.status === 'Online';
  const { state } = useIntegrations(device.id);
  const data = state.data;
  // One icon per service (Milestone 7: several accounts of it share one icon); unfinished setups don't count.
  const list = data
    ? groupConnections(data.integrations, data.providers ? { providers: data.providers } : {})
        .filter((g) => g.activeCount > 0)
        .map((g) => g.connections[0]!)
    : [];
  const shown = list.slice(0, list.length > MAX_ICONS ? MAX_ICONS - 1 : MAX_ICONS);
  const more = list.length - shown.length;
  return (
    <Card style={{ overflow: 'hidden' }}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`${device.name}, ${online ? 'online' : 'offline'}, ${list.length} MCP servers`}
        testID="mcp-pc-card"
        scale={0.98}
        onPress={onPress}
        style={{ padding: 16, gap: 14 }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View>
            <IconTile icon={icon} tone="muted" />
            <View
              testID={online ? 'pc-dot-online' : 'pc-dot-offline'}
              style={{
                position: 'absolute',
                right: -3,
                bottom: -3,
                width: 14,
                height: 14,
                borderRadius: 7,
                borderWidth: 2.5,
                borderColor: c.card,
                backgroundColor: online ? c.success : c.mutedForeground,
              }}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="bodyMedium" numberOfLines={1}>
              {device.name}
            </T>
            <T variant="small" tone="muted" numberOfLines={1}>
              {label} · Agent {device.agentVersion}
            </T>
          </View>
          <ChevronRight size={18} color={c.mutedForeground} />
        </View>
        {data && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              opacity: online ? 1 : 0.55,
            }}
          >
            {!data.supported ? (
              <T variant="small" tone="muted">
                Update Pocket Agent on this PC to use MCP
              </T>
            ) : list.length === 0 ? (
              <T variant="small" tone="muted">
                No MCP servers yet
              </T>
            ) : (
              <>
                {shown.map((i) => (
                  <ConnectorIcon key={i.id} integration={i} size={ICON} />
                ))}
                {more > 0 && (
                  <View
                    style={{
                      height: ICON,
                      minWidth: ICON,
                      paddingHorizontal: 6,
                      borderRadius: Math.round(ICON * 0.3),
                      backgroundColor: c.muted,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <T variant="small" tone="muted">
                      +{more}
                    </T>
                  </View>
                )}
              </>
            )}
          </View>
        )}
      </Press>
    </Card>
  );
}

/** The phone's encryption check (tokens for your PCs are sealed on this phone). */
function EncryptionCheckRow() {
  const { c } = useTheme();
  const router = useRouter();
  return (
    <Card style={{ overflow: 'hidden', marginTop: 8 }}>
      <Press
        accessibilityRole="button"
        accessibilityLabel="Encryption check"
        onPress={() => router.push('/encryption-check')}
        scale={0.98}
        testID="encryption-check"
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: 12,
        }}
      >
        <ShieldCheck size={20} color={c.mutedForeground} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="body">Encryption check</T>
          <T variant="small" tone="muted">
            Checks this phone can encrypt tokens for your PCs
          </T>
        </View>
        <ChevronRight size={18} color={c.mutedForeground} />
      </Press>
    </Card>
  );
}
