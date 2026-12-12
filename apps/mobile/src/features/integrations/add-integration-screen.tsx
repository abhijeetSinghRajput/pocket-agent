import {
  catalogEntries,
  connectMethod,
  connectMethodLabel,
  connectorById,
  connectorFor,
  remoteHost,
  remoteUrlProblem,
} from '@pocket-agent/core';
import { useRouter } from 'expo-router';
import { ChevronRight, FolderOpen, Globe, TriangleAlert } from 'lucide-react-native';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Banner, Command, Section } from '@/features/integrations/parts';
import { ApiClientError } from '@/lib/api';
import {
  ADD_TEMPLATES,
  friendly,
  useIntegrationActions,
  useIntegrations,
  type AddTemplate,
} from '@/lib/integrations';
import { useTheme } from '@/lib/theme';
import { Button, Card, Divider, IconTile, Press, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { NavBar } from '@/ui/screen';

type Step = { kind: 'catalog' } | { kind: 'remote' } | { kind: 'warning'; name: string; url: string };

/**
 * Add an integration (plan §3.2; Milestone 8.5): the registry's connectors this PC and server allow (catalog v2), each
 * connected the way its registry entry says (Google, a browser sign-in, a code, a key, or on the PC), and the
 * custom remote server.
 */
export function AddIntegrationScreen({
  deviceId,
  remote,
  custom,
}: {
  deviceId: string;
  /** A community server picked in Browse connectors (9.3): opens on its untrusted-server warning. */
  remote?: { name: string; url: string };
  /** "Custom connector" from the Add a connector menu: opens on the server address form. */
  custom?: boolean;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { state } = useIntegrations(deviceId);
  const actions = useIntegrationActions(deviceId);
  // A picked server's address is checked like a typed one; one the app refuses opens the form to show why.
  const [step, setStep] = useState<Step>(() =>
    remote
      ? remoteUrlProblem(remote.url)
        ? { kind: 'remote' }
        : { kind: 'warning', ...remote }
      : custom
        ? { kind: 'remote' }
        : { kind: 'catalog' },
  );
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(remote?.name ?? '');
  const [url, setUrl] = useState(remote?.url ?? '');
  const [pcOnly, setPcOnly] = useState<string | null>(null);
  const data = state.data;
  const blocked = data ? changesBlocked(data) : null;

  const openDetail = (iid: string, connect = false) =>
    router.replace({
      pathname: '/devices/[id]/integrations/[iid]',
      params: { id: deviceId, iid, ...(connect ? { connect: '1' } : {}) },
    });
  const entries = data ? catalogEntries(data.catalog) : [];
  const managed = data?.managed ?? (data?.managedGoogle === undefined ? {} : { google: data.managedGoogle });
  // The custom server's address belongs to a registry connector this PC can add: offer that instead.
  const [useInstead, setUseInstead] = useState<{ template: AddTemplate; title: string } | null>(null);

  const run = async (
    what: string,
    fn: () => Promise<{ id: string } | null | undefined>,
    opts: { connect?: boolean } = {},
  ) => {
    setPending(what);
    setError(null);
    setUseInstead(null);
    // A registry connector this phone can't add yet (its server switch is off): how to use it anyway.
    let unavailable: string | null = null;
    try {
      const added = await friendly(async () => {
        try {
          return await fn();
        } catch (err) {
          if (err instanceof ApiClientError && err.code === 'use_connector') {
            const known = connectorFor({ url: step.kind === 'warning' ? step.url : null });
            const entry = entries.find(
              (e) => e.connector === known?.id && ADD_TEMPLATES.includes(e.template),
            );
            if (entry) setUseInstead({ template: entry.template as AddTemplate, title: entry.title });
            // Its connector isn't offered here yet (its server switch is off): don't point at the catalog.
            else {
              const def = connectorById(known?.id);
              unavailable = def?.catalog
                ? `${def.name} can’t be added from the phone yet. To use it now, run on your PC: pocket-agent mcp add-template ${def.catalog.template} — then open it here and sign in.`
                : 'Pocket Agent has a built-in connector for this service, but it can’t be added from the phone yet.';
            }
          }
          throw err;
        }
      });
      buzz(true);
      if (added) openDetail(added.id, opts.connect);
      else router.back();
    } catch (err) {
      setError(unavailable ?? (err as Error).message);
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
          {useInstead && (
            <Button
              label={`Add ${useInstead.title} instead`}
              size="lg"
              full
              loading={pending === useInstead.template}
              disabled={!!pending || !!blocked}
              testID="use-connector"
              onPress={() =>
                void run(useInstead.template, () => actions.add(useInstead.template), { connect: true })
              }
            />
          )}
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
        <NavBar title="Custom MCP server" onBack={custom ? undefined : () => setStep({ kind: 'catalog' })} />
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
            {entries.map((item, n) => {
              const method = connectMethod(item, managed);
              const addable = ADD_TEMPLATES.includes(item.template);
              const onPress = () => {
                if (method.kind === 'pc_only')
                  return setPcOnly((v) => (v === item.template ? null : item.template));
                if (item.template === 'remote') return setStep({ kind: 'remote' });
                if (!addable) return setError('Update the Pocket Agent app to add this connector.');
                const template = item.template as AddTemplate;
                void run(template, () => actions.add(template), { connect: true });
              };
              return (
                <View key={item.template}>
                  {n > 0 && <Divider />}
                  <Press
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    disabled={!!pending || (!!blocked && method.kind !== 'pc_only')}
                    onPress={onPress}
                    scale={0.98}
                    testID={`catalog-${item.template}`}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
                  >
                    {item.connector && method.kind !== 'pc_only' ? (
                      <ConnectorIcon integration={{ template: item.template, url: null }} />
                    ) : (
                      <IconTile icon={method.kind === 'pc_only' ? FolderOpen : Globe} tone="muted" />
                    )}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <T variant="bodyMedium">{item.title}</T>
                      <T variant="small" tone="muted">
                        {item.description}
                      </T>
                      <T variant="caption" tone="muted" style={{ marginTop: 2 }}>
                        {connectMethodLabel(method)}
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
                  {pcOnly === item.template && (
                    <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 8 }}>
                      {item.template === 'filesystem' ? (
                        <>
                          <T variant="small" tone="muted">
                            Folders are chosen on the PC itself, never from the phone. Run there:
                          </T>
                          <Command>{'pocket-agent mcp add-template filesystem --folder <path>'}</Command>
                        </>
                      ) : (
                        <T variant="small" tone="muted">
                          {`${item.title} is set up on the PC itself. Run there:`}
                        </T>
                      )}
                      {item.template !== 'filesystem' && (
                        <Command>{`pocket-agent mcp add-template ${item.template}`}</Command>
                      )}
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
