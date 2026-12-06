import { useRouter } from 'expo-router';
import { ChevronRight, Monitor } from 'lucide-react-native';
import { useEffect } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PLATFORM } from '@/features/devices/device-status';
import { useDevices } from '@/lib/data';
import { useTheme } from '@/lib/theme';
import { Card, Divider, IconTile, Press, T } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';

/**
 * Integrations: pick a PC (one PC → straight to it). Also where `pocketagent://integrations` (the
 * Google sign-in page's "Back to Pocket Agent") lands.
 */
export function IntegrationsPickerScreen() {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state } = useDevices();
  const pcs = (state.data ?? []).filter((d) => d.status !== 'Revoked');
  const only = state.data && pcs.length === 1 ? pcs[0]!.id : null;

  useEffect(() => {
    if (only) router.replace({ pathname: '/devices/[id]/integrations', params: { id: only } });
  }, [only, router]);

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title="Integrations" subtitle="Choose a PC" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}>
        {state.status === 'loading' && <Skeleton height={120} />}
        {state.status === 'error' && <Notice>{state.error}</Notice>}
        {state.data && pcs.length === 0 && (
          <EmptyState icon={Monitor} title="No PCs yet" body="Connect a PC under Devices first." />
        )}
        {pcs.length > 1 && (
          <Card style={{ overflow: 'hidden' }}>
            {pcs.map((d, n) => {
              const { icon } = PLATFORM[d.platform];
              return (
                <View key={d.id}>
                  {n > 0 && <Divider />}
                  <Press
                    accessibilityRole="button"
                    accessibilityLabel={d.name}
                    scale={0.98}
                    onPress={() =>
                      router.push({ pathname: '/devices/[id]/integrations', params: { id: d.id } })
                    }
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
                  >
                    <IconTile icon={icon} tone="muted" />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <T variant="bodyMedium" numberOfLines={1}>
                        {d.name}
                      </T>
                      <T variant="small" tone="muted">
                        {d.status} · Agent {d.agentVersion}
                      </T>
                    </View>
                    <ChevronRight size={18} color={c.mutedForeground} />
                  </Press>
                </View>
              );
            })}
          </Card>
        )}
      </ScrollView>
    </View>
  );
}
