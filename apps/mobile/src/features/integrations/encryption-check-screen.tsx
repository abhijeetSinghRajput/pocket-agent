import type { SelfTestResult } from '@pocket-agent/core/seal-guard';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import { Check, X } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { onHermes, sealSelfTest } from '@/lib/crypto';
import { useTheme } from '@/lib/theme';
import { Button, Card, Divider, T } from '@/ui/core';
import { Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';

/**
 * Encryption check: runs the fixed sealed-secret vectors and live sealing on this phone, the same
 * check the app runs before it seals a secret. Nothing leaves the phone.
 */
export function EncryptionCheckScreen({ standalone = false }: { standalone?: boolean }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const [result, setResult] = useState<SelfTestResult | null>(null);
  const [runs, setRuns] = useState(0);

  useEffect(() => {
    // After the first frame, so the screen shows before the work starts.
    const t = setTimeout(() => setResult(sealSelfTest(runs > 0)), 50);
    return () => clearTimeout(t);
  }, [runs]);

  const facts: [string, string][] = [
    ['App', `${Application.nativeApplicationVersion ?? '—'} (${Application.nativeBuildVersion ?? '—'})`],
    ['Package', Application.applicationId ?? '—'],
    ['Phone', [Device.manufacturer, Device.modelName].filter(Boolean).join(' ') || '—'],
    ['Android', Device.osVersion ?? '—'],
    ['JavaScript engine', onHermes() ? 'Hermes' : 'not Hermes'],
  ];

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      {standalone ? (
        <View style={{ paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: 8 }}>
          <T variant="title">Encryption check</T>
          <T variant="small" tone="muted">
            Test build for Milestone 5. Nothing is sent anywhere.
          </T>
        </View>
      ) : (
        <NavBar title="Encryption check" subtitle="Runs on this phone only" />
      )}
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}>
        <Card style={{ padding: 16, gap: 6 }}>
          {result ? (
            <>
              <T variant="heading" tone={result.ok ? 'success' : 'danger'} testID="encryption-check-summary">
                {result.ok
                  ? 'All checks passed'
                  : `${result.steps.filter((s) => !s.ok).length} check(s) failed`}
              </T>
              <T variant="small" tone="muted">
                {result.ok
                  ? 'This phone can encrypt secrets for your PCs.'
                  : 'Secrets can’t be encrypted on this phone, so the app won’t send any.'}{' '}
                {Math.round(result.ms)} ms in total.
              </T>
            </>
          ) : (
            <Skeleton height={44} />
          )}
        </Card>
        <Card style={{ padding: 16 }}>
          {facts.map(([k, v], i) => (
            <View key={k}>
              {i > 0 && <Divider />}
              <View
                style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8, gap: 12 }}
              >
                <T variant="small" tone="muted">
                  {k}
                </T>
                <T variant="smallMedium" style={{ flexShrink: 1, textAlign: 'right' }}>
                  {v}
                </T>
              </View>
            </View>
          ))}
        </Card>
        <Card style={{ padding: 16 }}>
          <T variant="overline" tone="muted" accessibilityRole="header" style={{ marginBottom: 4 }}>
            CHECKS
          </T>
          {!result && <Skeleton height={240} />}
          {result?.steps.map((s, i) => (
            <View key={s.name}>
              {i > 0 && <Divider />}
              <View
                style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 10 }}
                accessible
                accessibilityLabel={`${s.name}: ${s.ok ? 'passed' : 'failed'}`}
              >
                {s.ok ? (
                  <Check size={18} color={c.success} style={{ marginTop: 1 }} />
                ) : (
                  <X size={18} color={c.destructive} style={{ marginTop: 1 }} />
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T variant="smallMedium">{s.name}</T>
                  {s.detail ? (
                    <T variant="caption" tone={s.ok ? 'muted' : 'danger'}>
                      {s.detail}
                    </T>
                  ) : null}
                </View>
                <T variant="caption" tone="muted">
                  {s.ms < 1 ? '<1' : Math.round(s.ms)} ms
                </T>
              </View>
            </View>
          ))}
        </Card>
        <Button
          label="Run again"
          variant="outline"
          onPress={() => {
            setResult(null);
            setRuns((n) => n + 1);
          }}
          disabled={!result}
        />
      </ScrollView>
    </View>
  );
}
