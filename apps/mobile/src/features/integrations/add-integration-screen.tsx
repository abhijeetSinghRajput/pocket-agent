import { remoteHost, remoteUrlProblem } from '@pocket-agent/core';
import { useRouter } from 'expo-router';
import { ChevronRight, FolderOpen, GitBranch, Globe, Mail, TriangleAlert } from 'lucide-react-native';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Banner, Command, Section } from '@/features/integrations/parts';
import { friendly, useIntegrationActions, useIntegrations } from '@/lib/integrations';
import { useTheme } from '@/lib/theme';
import { Button, Card, Divider, IconTile, Press, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { NavBar } from '@/ui/screen';

const ICONS = { gmail: Mail, github: GitBranch, filesystem: FolderOpen, remote: Globe } as const;

type Step = { kind: 'catalog' } | { kind: 'remote' } | { kind: 'warning'; name: string; url: string };

/** Add an integration (plan §3.2): Gmail, GitHub, a custom remote server; Filesystem from the PC only. */
export function AddIntegrationScreen({ deviceId }: { deviceId: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state } = useIntegrations(deviceId);
  const actions = useIntegrationActions(deviceId);
  const [step, setStep] = useState<Step>({ kind: 'catalog' });
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [showFs, setShowFs] = useState(false);
  const data = state.data;
  const blocked = data ? changesBlocked(data) : null;

  const openDetail = (iid: string) =>
    router.replace({ pathname: '/devices/[id]/integrations/[iid]', params: { id: deviceId, iid } });

  const run = async (what: string, fn: () => Promise<{ id: string } | null | undefined>) => {
    setPending(what);
    setError(null);
    try {
      const added = await friendly(fn);
      buzz(true);
      if (added) openDetail(added.id);
      else router.back();
    } catch (err) {
      setError((err as Error).message);
      buzz(false);
    } finally {
      setPending(null);
    }
  };

  if (step.kind === 'warning') {
    // Full screen, the server's address in large type (plan §3.2, §13).
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        <NavBar title="Untrusted server" onBack={() => setStep({ kind: 'remote' })} />
        <ScrollView contentContainerStyle={{ padding: 24, gap: 16, paddingBottom: insets.bottom + 24 }}>
          <View style={{ alignItems: 'center', gap: 12, paddingTop: 12 }}>
            <IconTile icon={TriangleAlert} tone="warning" size={56} />
            <T variant="title" center selectable testID="untrusted-host">
              {remoteHost(step.url)}
            </T>
            <T variant="small" tone="muted" center>
              {step.url}
            </T>
          </View>
          <Banner>
            <T variant="bodyMedium">This server is not checked by Pocket Agent.</T>
            <T variant="small">
              Every tool will ask you before it runs, and it can see what your agents send to it. Only add
              servers you trust.
            </T>
          </Banner>
          {error && <Notice>{error}</Notice>}
          <Button
            label="I trust it, add server"
            size="lg"
            full
            loading={pending === 'remote'}
            disabled={!!pending || !!blocked}
            testID="untrusted-confirm"
            onPress={() => void run('remote', () => actions.addRemote({ name: step.name, url: step.url }))}
          />
          <Button
            label="Cancel"
            variant="outline"
            size="lg"
            full
            disabled={!!pending}
            onPress={() => router.back()}
          />
        </ScrollView>
      </View>
    );
  }

  if (step.kind === 'remote') {
    const urlProblem = url ? remoteUrlProblem(url) : null;
    const ready = name.trim().length > 0 && url.trim().length > 0 && !remoteUrlProblem(url);
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        <NavBar title="Custom MCP server" onBack={() => setStep({ kind: 'catalog' })} />
        <ScrollView
          contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}
          keyboardShouldPersistTaps="handled"
        >
          <Field
            label="Name"
            value={name}
            onChangeText={setName}
            maxLength={80}
            placeholder="Linear"
            autoCapitalize="words"
            testID="remote-name"
          />
          <Field
            label="Server address"
            value={url}
            onChangeText={setUrl}
            maxLength={300}
            placeholder="https://mcp.example.com/mcp"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            error={urlProblem}
            hint="Public https servers only. A token, if it needs one, is set after adding."
            testID="remote-url"
          />
          <Button
            label="Continue"
            size="lg"
            full
            disabled={!ready || !!blocked}
            testID="remote-continue"
            onPress={() => setStep({ kind: 'warning', name: name.trim(), url: url.trim() })}
          />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title="Add integration" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}>
        {state.status === 'loading' && <Skeleton height={240} />}
        {state.status === 'error' && <Notice>{state.error}</Notice>}
        {blocked && <Notice tone="warning">{blocked}</Notice>}
        {error && <Notice>{error}</Notice>}
        {data && (
          <Card style={{ overflow: 'hidden' }}>
            {data.catalog.map((item, n) => {
              const Icon = ICONS[item.template];
              const onPress = () => {
                if (item.template === 'filesystem') return setShowFs((v) => !v);
                if (item.template === 'remote') return setStep({ kind: 'remote' });
                const template = item.template;
                void run(template, () => actions.add(template));
              };
              return (
                <View key={item.template}>
                  {n > 0 && <Divider />}
                  <Press
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    disabled={!!pending || (!!blocked && item.template !== 'filesystem')}
                    onPress={onPress}
                    scale={0.98}
                    testID={`catalog-${item.template}`}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
                  >
                    {item.template === 'gmail' || item.template === 'github' ? (
                      <ConnectorIcon integration={{ template: item.template, url: null }} />
                    ) : (
                      <IconTile icon={Icon} tone="muted" />
                    )}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <T variant="bodyMedium">{item.title}</T>
                      <T variant="small" tone="muted">
                        {item.fromPhone ? item.description : 'Set up on your PC'}
                      </T>
                    </View>
                    {pending === item.template ? (
                      <T variant="caption" tone="muted">
                        Adding…
                      </T>
                    ) : (
                      <ChevronRight size={18} color={c.mutedForeground} />
                    )}
                  </Press>
                  {item.template === 'filesystem' && showFs && (
                    <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 8 }}>
                      <T variant="small" tone="muted">
                        Folders are chosen on the PC itself, never from the phone. Run there:
                      </T>
                      <Command>{'pocket-agent mcp add-template filesystem --folder <path>'}</Command>
                    </View>
                  )}
                </View>
              );
            })}
          </Card>
        )}
        {data && (
          <Section title="GOOD TO KNOW">
            <T variant="small" tone="muted">
              Integrations live on this PC: their sign-ins and tokens are stored there, encrypted, and never
              on the server. Tools that send, delete or share always ask you first.
            </T>
          </Section>
        )}
      </ScrollView>
    </View>
  );
}
