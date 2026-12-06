import { useRouter } from 'expo-router';
import { ChevronRight, Plug, ShieldCheck, type LucideIcon } from 'lucide-react-native';
import { View } from 'react-native';
import { useTheme } from '@/lib/theme';
import { Card, Divider, Press, T } from '@/ui/core';

/** Profile shortcut: integrations of your PCs, and the phone's encryption check. */
export function IntegrationsCard() {
  const router = useRouter();
  return (
    <Card style={{ overflow: 'hidden' }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 }}>
        <T variant="overline" tone="muted" accessibilityRole="header">
          INTEGRATIONS
        </T>
      </View>
      <Row
        icon={Plug}
        title="Integrations"
        body="Gmail, GitHub and other tools your PCs’ agents can use"
        testID="profile-integrations"
        onPress={() => router.push('/integrations')}
      />
      <Divider />
      <Row
        icon={ShieldCheck}
        title="Encryption check"
        body="Checks this phone can encrypt tokens for your PCs"
        testID="profile-encryption-check"
        onPress={() => router.push('/encryption-check')}
      />
    </Card>
  );
}

function Row({
  icon: Icon,
  title,
  body,
  onPress,
  testID,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  onPress: () => void;
  testID: string;
}) {
  const { c } = useTheme();
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      scale={0.98}
      testID={testID}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 12,
      }}
    >
      <Icon size={20} color={c.mutedForeground} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="body">{title}</T>
        <T variant="small" tone="muted">
          {body}
        </T>
      </View>
      <ChevronRight size={18} color={c.mutedForeground} />
    </Press>
  );
}
