import { useRouter } from 'expo-router';
import { ShieldCheck } from 'lucide-react-native';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Banner, Command, Section } from '@/features/integrations/parts';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions, useIntegrations } from '@/lib/integrations';
import { radius, useTheme } from '@/lib/theme';
import { Button, IconTile, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';

/**
 * Verify this PC (plan §3.5, §9.1): the user compares the PC key's fingerprint shown here with the
 * one `pocket-agent mcp key` prints on the PC. Only "They match" pins the key on this phone.
 */
export function VerifyKeyScreen({ deviceId }: { deviceId: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const device = useDevices().state.data?.find((d) => d.id === deviceId);
  const { state } = useIntegrations(deviceId);
  const actions = useIntegrationActions(deviceId);
  const [pending, setPending] = useState<'yes' | 'no' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<'verified' | 'rejected' | null>(null);
  const key = state.data?.key ?? null;

  const answer = async (matches: boolean) => {
    if (!key) return;
    setPending(matches ? 'yes' : 'no');
    setError(null);
    try {
      const verified = await friendly(() => actions.verifyKey(key, matches));
      setResult(matches && verified ? 'verified' : 'rejected');
      buzz(matches && verified);
    } catch (err) {
      setError((err as Error).message);
      buzz(false);
    } finally {
      setPending(null);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title="Verify this PC" subtitle={device?.name} />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}>
        {state.status === 'loading' && <Skeleton height={200} />}
        {state.status === 'error' && <Notice>{state.error}</Notice>}
        {state.data && !key && (
          <Notice tone="warning">
            This PC hasn’t reported its key yet. Make sure it runs Pocket Agent 3.1.0 or newer and is online.
          </Notice>
        )}
        {key && result === 'verified' ? (
          <Section title="VERIFIED">
            <View style={{ alignItems: 'center', gap: 10, paddingVertical: 8 }}>
              <IconTile icon={ShieldCheck} tone="success" size={48} />
              <T variant="bodyMedium" center>
                This PC is verified on this phone.
              </T>
              <T variant="small" tone="muted" center>
                Tokens you enter here are encrypted so that only this PC can read them.
              </T>
              <Button label="Done" full size="lg" onPress={() => router.back()} />
            </View>
          </Section>
        ) : key && result === 'rejected' ? (
          <Banner tone="danger">
            <T variant="small" style={{ color: c.destructive }}>
              Not verified. Don’t set tokens for this PC from the phone. If you just rotated the key on the
              PC, refresh and compare again; otherwise check who has access to this PC.
            </T>
            <Button label="Back" variant="outline" size="sm" onPress={() => router.back()} />
          </Banner>
        ) : key ? (
          <>
            <Section title="1. ON THE PC, RUN">
              <Command>pocket-agent mcp key</Command>
            </Section>
            <Section title="2. COMPARE THE CODE">
              <View
                style={{ backgroundColor: c.muted, borderRadius: radius.md, padding: 14, gap: 6 }}
                accessible
                accessibilityLabel={`Code: ${key.fingerprint.split('-').join(', ')}`}
                testID="key-fingerprint"
              >
                {[0, 1].map((row) => (
                  <View key={row} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    {key.fingerprint
                      .split('-')
                      .slice(row * 4, row * 4 + 4)
                      .map((g, i) => (
                        <T key={i} variant="mono" style={{ fontSize: 20, letterSpacing: 1 }}>
                          {g}
                        </T>
                      ))}
                  </View>
                ))}
              </View>
              <T variant="small" tone="muted" style={{ marginTop: 10 }}>
                All 32 characters must be the same as on the PC’s screen. If anything differs, tap “They don’t
                match”.
              </T>
            </Section>
            {key.verified && (
              <T variant="caption" tone="muted" center>
                The server lists this key as verified; confirm it on this phone too.
              </T>
            )}
            {error && <Notice>{error}</Notice>}
            <Button
              label="They match"
              size="lg"
              full
              loading={pending === 'yes'}
              disabled={!!pending}
              testID="key-match"
              onPress={() => void answer(true)}
            />
            <Button
              label="They don’t match"
              variant="outline"
              size="lg"
              full
              loading={pending === 'no'}
              disabled={!!pending}
              testID="key-no-match"
              onPress={() => void answer(false)}
            />
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
