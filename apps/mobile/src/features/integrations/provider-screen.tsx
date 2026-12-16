import {
  baseName,
  connectionTitle,
  groupConnections,
  integrationErrorMessage,
  integrationStatus,
  isPendingSetup,
  managedOnPc,
  setupTimeLeft,
} from '@pocket-agent/core';
import { ACCOUNT_TEMPLATES, type AccountTemplate, type IntegrationMirror } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { Plus, Star } from 'lucide-react-native';
import { useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AccountMenu } from '@/features/integrations/account-menu';
import { DefaultSheet } from '@/features/integrations/account-parts';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { Group, RichRow, Row, Tag } from '@/features/integrations/detail-rows';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Banner, Command, StatusDot } from '@/features/integrations/parts';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions, useIntegrations } from '@/lib/integrations';
import { alpha, useTheme } from '@/lib/theme';
import { Avatar, T, buzz, thud } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';
import { ConnectorInfoButton } from '@/features/integrations/connector-info-button';
import { useToast } from '@/ui/toast';

/**
 * One provider on one PC (Milestone 7 §6): its connections (accounts, folder sets, servers), the default account
 * for reading, and "Add another …". Opened from the provider card, also with a single connection (owner D3).
 */
export function ProviderScreen({ deviceId, provider }: { deviceId: string; provider: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const device = useDevices().state.data?.find((d) => d.id === deviceId);
  const { state, refresh, refreshing } = useIntegrations(deviceId);
  const actions = useIntegrationActions(deviceId);
  const [busy, setBusy] = useState(false);
  const [pickDefault, setPickDefault] = useState(false);
  const [menu, setMenu] = useState<IntegrationMirror | null>(null);
  const data = state.data;
  const group = data
    ? groupConnections(data.integrations, {
        ...(data.providers ? { providers: data.providers } : {}),
        pcOnline: data.online,
      }).find((g) => g.provider === provider)
    : undefined;
  const first = group?.connections[0];
  const header = (
    <NavBar
      leading={first && <ConnectorIcon key={first.id} integration={first} size={36} />}
      title={
        <T variant="subheading" accessibilityRole="header" numberOfLines={1}>
          {group?.name ?? 'MCP'}
        </T>
      }
      subtitle={device?.name}
      right={first && <ConnectorInfoButton deviceId={deviceId} integration={first} />}
    />
  );

  if (!data || !group || !first) {
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        {header}
        <View style={{ padding: 16, gap: 12 }}>
          {state.status === 'loading' && <Skeleton height={160} />}
          {state.status === 'error' && <Notice>{state.error}</Notice>}
          {data && <Notice tone="warning">{integrationErrorMessage('not_found')}</Notice>}
        </View>
      </View>
    );
  }

  const blocked = changesBlocked(data);
  const multi = data.multiAccount === true;
  const caps = group.capabilities;
  const active = group.connections.filter((x) => !isPendingSetup(x));
  const template = first.template;
  const canAdd =
    caps.multiple &&
    caps.addFromPhone &&
    (template === 'remote' || (ACCOUNT_TEMPLATES as readonly string[]).includes(template));
  const defaultAccount = active.find((x) => x.connectionId && x.connectionId === group.defaultConnectionId);

  const open = (i: IntegrationMirror) =>
    router.push({ pathname: '/devices/[id]/integrations/[iid]', params: { id: deviceId, iid: i.id } });

  const add = async () => {
    setBusy(true);
    try {
      const added = await friendly(() =>
        template === 'remote'
          ? actions.addRemoteAccount({ name: baseName(first.name), url: first.url ?? '' })
          : actions.addAccount(template as AccountTemplate),
      );
      buzz(true);
      if (added) open(added);
    } catch (err) {
      buzz(false);
      toast({ title: (err as Error).message, tone: 'danger', key: 'add-account' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      {header}
      <ScrollView
        contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {blocked && <Notice tone="warning">{blocked}</Notice>}
        {multi && caps.defaultForReading && active.length >= 1 && (
          <Group>
            <Row
              key="default"
              title="Default for reading"
              subtitle={defaultAccount ? connectionTitle(defaultAccount) : 'None: agents ask which account'}
              left={<Star size={18} color={c.mutedForeground} />}
              disabled={!!blocked}
              testID="provider-default"
              onPress={() => setPickDefault(true)}
            />
          </Group>
        )}

        <Group
          title={caps.noun.one === 'account' ? 'ACCOUNTS' : 'SERVERS'}
          footer={
            active.length >= 2 && group.writesAsk
              ? 'With more than one account, every action that changes something asks you first, and shows which account it uses.'
              : undefined
          }
        >
          {group.connections.map((i) => {
            const pending = isPendingSetup(i);
            const status = integrationStatus(i, { pcOnline: data.online });
            const isDefault = Boolean(i.connectionId) && i.connectionId === group.defaultConnectionId;
            const account = caps.noun.one === 'account';
            const email =
              i.identity?.email ??
              (i.identity?.kind === 'email' ? i.identity.display : null) ??
              i.google?.email;
            const name = i.identity?.name ?? (i.identity?.kind === 'login' ? i.identity.display : null);
            const title = account
              ? (name ?? email ?? (pending ? `New ${caps.noun.one}` : connectionTitle(i)))
              : pending
                ? (i.identity?.display ?? `New ${caps.noun.one}`)
                : connectionTitle(i);
            const label = account && i.label !== title ? i.label : null;
            const subtitle = pending
              ? (setupTimeLeft(i) ?? 'Not finished')
              : [!account && i.label ? i.identity?.display : null, status.label].filter(Boolean).join(' · ');
            return (
              <RichRow
                key={i.id}
                testID="connection-row"
                accessibilityLabel={[title, email !== title ? email : null, label, subtitle]
                  .filter(Boolean)
                  .join(', ')}
                left={account ? <Avatar name={title} url={i.identity?.avatarUrl} /> : <ConnectorIcon integration={i} />}
                title={title}
                lines={[
                  account && email && email !== title ? (
                    <T key="e" variant="small" tone="muted" numberOfLines={1}>
                      {email}
                    </T>
                  ) : null,
                  <View key="s" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    {!pending && <StatusDot tone={status.tone} />}
                    <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {subtitle}
                    </T>
                  </View>,
                ]}
                tags={[
                  label && <Tag key="l" label={label} />,
                  pending && <Tag key="p" label="Finish setup" tone="warning" />,
                  isDefault && <Tag key="d" label="Default for reading" tone="primary" />,
                  managedOnPc(i) && <Tag key="m" label="Added on the PC" />,
                  i.accountError && <Tag key="r" label="Sign-in refused" tone="warning" />,
                ]}
                onPress={() => open(i)}
                onLongPress={() => {
                  thud();
                  setMenu(i);
                }}
              />
            );
          })}
          {canAdd && multi ? (
            <Row
              key="add"
              title={`Add another ${group.name} ${caps.noun.one}`}
              left={
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 20,
                    backgroundColor: alpha(c.primary, 0.14),
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {busy ? <ActivityIndicator size="small" color={c.primary} /> : <Plus size={20} color={c.primary} />}
                </View>
              }
              disabled={!!blocked || busy}
              testID="add-another"
              onPress={() => void add()}
            />
          ) : null}
        </Group>

        {canAdd && !multi && (
          <Banner>
            <View style={{ gap: 8 }}>
              <T variant="small">
                {`To add another ${caps.noun.one}, update Pocket Agent on this PC (3.4.0 or newer):`}
              </T>
              <Command>pocket-agent update</Command>
            </View>
          </Banner>
        )}
      </ScrollView>

      <AccountMenu
        deviceId={deviceId}
        account={menu}
        all={data.integrations}
        multiAccount={multi}
        defaultConnectionId={group.defaultConnectionId}
        provider={group.provider}
        blocked={blocked}
        onClose={() => setMenu(null)}
      />
      <DefaultSheet
        open={pickDefault}
        providerName={group.name}
        accounts={active.filter((x) => x.connectionId)}
        current={group.defaultConnectionId}
        onClose={() => setPickDefault(false)}
        onChoose={(id) => friendly(() => actions.setDefault(group.provider, id))}
      />
    </View>
  );
}
