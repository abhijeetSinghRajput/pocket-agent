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
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ChevronRight, Plug, Plus, Star } from 'lucide-react-native';
import { useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DefaultSheet } from '@/features/integrations/account-parts';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Banner, Chip, Command, StatusDot } from '@/features/integrations/parts';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions, useIntegrations } from '@/lib/integrations';
import { enter } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { Avatar, Button, Card, Press, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';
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
  const data = state.data;
  const group = data
    ? groupConnections(data.integrations, {
        ...(data.providers ? { providers: data.providers } : {}),
        pcOnline: data.online,
      }).find((g) => g.provider === provider)
    : undefined;
  const header = (
    <NavBar
      title={
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Plug size={21} color={c.primary} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="subheading" accessibilityRole="header" numberOfLines={1}>
              {group?.name ?? 'MCP'}
            </T>
            {device?.name && (
              <T variant="caption" tone="muted" numberOfLines={1}>
                {device.name}
              </T>
            )}
          </View>
        </View>
      }
    />
  );

  if (!data || !group) {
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
  const first = group.connections[0]!;
  const template = first.template;
  const canAdd = caps.multiple && caps.addFromPhone && ['gmail', 'github', 'remote'].includes(template);
  const defaultAccount = active.find((x) => x.connectionId && x.connectionId === group.defaultConnectionId);

  const open = (i: IntegrationMirror) =>
    router.push({ pathname: '/devices/[id]/integrations/[iid]', params: { id: deviceId, iid: i.id } });

  const add = async () => {
    setBusy(true);
    try {
      const added = await friendly(() =>
        template === 'remote'
          ? actions.addRemoteAccount({ name: baseName(first.name), url: first.url ?? '' })
          : actions.addAccount(template as 'gmail' | 'github'),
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
        {active.length >= 2 && group.writesAsk && (
          <Notice tone="primary">
            With more than one account, every action that changes something asks you first, and shows which
            account it uses.
          </Notice>
        )}

        {multi && caps.defaultForReading && active.length >= 1 && (
          <Card style={{ overflow: 'hidden' }}>
            <Press
              accessibilityRole="button"
              accessibilityLabel="Default account for reading"
              testID="provider-default"
              disabled={!!blocked}
              onPress={() => setPickDefault(true)}
              style={{ padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }}
            >
              <Star size={18} color={c.mutedForeground} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T variant="smallMedium">Default for reading</T>
                <T variant="small" tone="muted" numberOfLines={1}>
                  {defaultAccount ? connectionTitle(defaultAccount) : 'None: agents ask which account'}
                </T>
              </View>
              <ChevronRight size={18} color={c.mutedForeground} />
            </Press>
          </Card>
        )}

        {group.connections.map((i, n) => {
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
            <Animated.View key={i.id} entering={enter.rise(n)}>
              <Card style={{ overflow: 'hidden' }}>
                <Press
                  accessibilityRole="button"
                  accessibilityLabel={[title, email !== title ? email : null, label, subtitle]
                    .filter(Boolean)
                    .join(', ')}
                  testID="connection-row"
                  scale={0.98}
                  onPress={() => open(i)}
                  style={{ padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }}
                >
                  {account ? (
                    <Avatar name={title} url={i.identity?.avatarUrl} />
                  ) : (
                    <ConnectorIcon integration={i} />
                  )}
                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <T variant="bodyMedium" numberOfLines={1}>
                      {title}
                    </T>
                    {account && email && email !== title && (
                      <T variant="small" tone="muted" numberOfLines={1}>
                        {email}
                      </T>
                    )}
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      {!pending && <StatusDot tone={status.tone} />}
                      <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {subtitle}
                      </T>
                    </View>
                    {(label || pending || isDefault || managedOnPc(i) || i.accountError) && (
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                        {label && <Chip label={label} />}
                        {pending && <Chip label="Finish setup" tone="warning" />}
                        {isDefault && <Chip label="Default for reading" />}
                        {managedOnPc(i) && <Chip label="Added on the PC" />}
                        {i.accountError && <Chip label="Sign-in refused" tone="warning" />}
                      </View>
                    )}
                  </View>
                  <ChevronRight size={18} color={c.mutedForeground} />
                </Press>
              </Card>
            </Animated.View>
          );
        })}

        {canAdd &&
          (multi ? (
            <Button
              label={`Add another ${group.name} ${caps.noun.one}`}
              icon={Plus}
              variant="outline"
              size="lg"
              full
              loading={busy}
              disabled={!!blocked || busy}
              testID="add-another"
              onPress={() => void add()}
            />
          ) : (
            <Banner>
              <View style={{ gap: 8 }}>
                <T variant="small">
                  {`To add another ${caps.noun.one}, update Pocket Agent on this PC (3.4.0 or newer):`}
                </T>
                <Command>pocket-agent update</Command>
              </View>
            </Banner>
          ))}
      </ScrollView>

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
