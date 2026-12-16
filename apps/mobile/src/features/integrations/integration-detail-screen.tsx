import {
  accountErrorText,
  agentEnabled,
  capabilitiesFor,
  googleSignInMode,
  agentProduct,
  ALL_AGENTS,
  connectionTitle,
  connectorFor,
  hasSensitiveTools,
  integrationErrorMessage,
  isPendingSetup,
  neverConnected,
  providerOf,
  integrationStatus,
  managedOnPc,
  PENDING_AGENTS,
  resolveCredentialGuide,
  setupExpired,
  sharedSignInFor,
  timeAgo,
  toggleAgent,
  type CredentialGuide,
  type StatusTone,
} from '@pocket-agent/core';
import type { IntegrationMirror, ProviderId } from '@pocket-agent/protocol';
import type { ReactNode } from 'react';
import { useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useRef, useState } from 'react';
import { Image, RefreshControl, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  canBeDefault,
  LabelSheet,
  SetupCard,
  siblingsOf,
} from '@/features/integrations/account-parts';
import { changesBlocked, useSealReadiness } from '@/features/integrations/integrations-list-screen';
import { ConnectionSetupCard, DeviceSignInSheet } from '@/features/integrations/connection-setup';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { Chip, ConfirmSheet, Section, StatusDot } from '@/features/integrations/parts';
import { TokenSheet } from '@/features/integrations/token-sheet';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions, useIntegrations, type DeviceStart } from '@/lib/integrations';
import { browserSignIn, type BrowserSignInResult } from '@/lib/oauth-session';
import { alpha, radius, useTheme } from '@/lib/theme';
import { Group, Row } from '@/features/integrations/detail-rows';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { Button, Card, Press, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { Toggle } from '@/ui/form';
import { NavBar } from '@/ui/screen';
import { ConnectorInfoButton } from '@/features/integrations/connector-info-button';
import { useToast } from '@/ui/toast';
import { ChevronRight } from 'lucide-react-native';
import { ToolPermissions } from '@/features/integrations/tool-permissions';
import { signedInNow } from '@/features/integrations/use-connect';

/** The secret slots the phone may set: declared ones, or a bearer token for a phone-added remote server. */
function tokenSlots(i: IntegrationMirror): { name: string; set: boolean }[] {
  if (i.secrets.length) return i.secrets;
  if (i.origin === 'phone' && i.template === 'remote') return [{ name: 'Authorization', set: false }];
  return [];
}

/** Runs `run` once, when first drawn. */
function AutoStart({ run }: { run: () => void }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(run, []);
  return null;
}

/** Initials of a person's name ("Abhijeet Singh Rajput" → "AR"). */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0]?.[0] ?? '';
  const last = words.length > 1 ? (words.at(-1)?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}

/**
 * The top of Connector details: who it is signed in as (the person's initials with the service's
 * mark, or the mark alone), the account's address, and how the connection is doing.
 */
function DetailsHero({
  integration: i,
  service,
  status,
  reconnect,
}: {
  integration: IntegrationMirror;
  service: string;
  status: { label: string; tone: StatusTone; hint: string | null };
  reconnect: ReactNode;
}) {
  const { c, dark } = useTheme();
  const person = i.identity?.name?.trim() || null;
  const [broken, setBroken] = useState<string | null>(null);
  const photo = i.identity?.avatarUrl && i.identity.avatarUrl !== broken ? i.identity.avatarUrl : null;
  const title = i.label ?? person ?? service;
  const address =
    i.identity?.email ?? i.google?.email ?? i.identity?.display ?? i.connection?.signIn?.account ?? null;
  const color =
    status.tone === 'success'
      ? c.success
      : status.tone === 'warning'
        ? c.warning
        : status.tone === 'danger'
          ? c.destructive
          : c.mutedForeground;
  // An authentication failure is explained by the connection card, never as the server's raw text.
  const hint = status.hint && (!i.connection?.failure || i.auth === 'google') ? status.hint : null;
  return (
    <View
      testID="details-hero"
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        padding: 16,
        borderRadius: radius.xl,
        backgroundColor: c.card,
        borderWidth: dark ? 0 : 1,
        borderColor: c.border,
      }}
    >
      {person ? (
        <View style={{ width: 52, height: 52 }}>
          <View
            style={{
              width: 52,
              height: 52,
              borderRadius: 26,
              backgroundColor: c.accent,
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
            }}
          >
            {/* The account's own photo when the PC reports one; its initials until (or if) it loads. */}
            {photo ? (
              <Image
                source={{ uri: photo }}
                style={{ width: 52, height: 52 }}
                onError={() => setBroken(photo)}
                accessibilityIgnoresInvertColors
              />
            ) : (
              <T variant="subheading" style={{ color: c.primary }}>
                {initials(person)}
              </T>
            )}
          </View>
          <View
            style={{
              position: 'absolute',
              right: -4,
              bottom: -4,
              padding: 2,
              borderRadius: radius.md,
              backgroundColor: c.card,
            }}
          >
            <ConnectorIcon integration={i} size={22} />
          </View>
        </View>
      ) : (
        <ConnectorIcon integration={i} size={52} />
      )}
      <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
        <View style={{ gap: 1 }}>
          <T variant="subheading" numberOfLines={1}>
            {title}
          </T>
          {address && address !== title && (
            <T variant="small" tone="muted" numberOfLines={1} testID="google-email">
              {address}
            </T>
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <View
            testID="integration-status"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              paddingHorizontal: 9,
              paddingVertical: 3,
              borderRadius: radius.full,
              backgroundColor: alpha(color, 0.14),
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
            <T variant="captionMedium" style={{ color }}>
              {status.label}
            </T>
          </View>
          {i.lastOkAt && (
            <T variant="caption" tone="muted">
              Worked {timeAgo(i.lastOkAt)}
            </T>
          )}
        </View>
        {hint && (
          <T variant="caption" style={{ color: status.tone === 'danger' ? c.destructive : c.mutedForeground }}>
            {hint}
          </T>
        )}
        {reconnect && <View style={{ alignSelf: 'flex-start' }}>{reconnect}</View>}
      </View>
    </View>
  );
}

export function IntegrationDetailScreen({
  deviceId,
  integrationId,
  connect = false,
  back = false,
  view = 'tools',
}: {
  deviceId: string;
  integrationId: string;
  /** Start connecting at once (just added from the catalog). */
  connect?: boolean;
  /** Opened from a chat to finish connecting: goes back to it once connected (or cancelled). */
  back?: boolean;
  /** `tools` (Claude-like: permissions first) or `details` (status, account, sign-out, tokens, agents, remove). */
  view?: 'tools' | 'details';
}) {
  const { c, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const device = useDevices().state.data?.find((d) => d.id === deviceId);
  const { state, refresh, refreshing } = useIntegrations(deviceId);
  const actions = useIntegrationActions(deviceId);
  const data = state.data;
  const readiness = useSealReadiness(deviceId, data);
  const i = data?.integrations.find((x) => x.id === integrationId);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<IntegrationMirror | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState<IntegrationMirror | null>(null);
  const [confirmAgent, setConfirmAgent] = useState<ProviderId | null>(null);
  const [token, setToken] = useState<{ name: string; replace: boolean; guide?: CredentialGuide } | null>(
    null,
  );
  const [deviceStart, setDeviceStart] = useState<DeviceStart | null>(null);
  const [confirmOAuthSignOut, setConfirmOAuthSignOut] = useState<IntegrationMirror | null>(null);
  const [rename, setRename] = useState<IntegrationMirror | null>(null);
  const [copiedFrom, setCopiedFrom] = useState<string | null>(null);
  const [googleMode, setGoogleMode] = useState<'managed' | 'custom' | null>(null);
  const [advancedGoogle, setAdvancedGoogle] = useState(false);

  const blocked = data ? changesBlocked(data) : null;
  // `connect`: opened right after adding from the catalog; its connection starts once (see AutoStart below).
  const [autoConnect, setAutoConnect] = useState(connect);
  // Opened from a chat: once connected, the chat it came from is shown again (it is still there, as it was).
  const doneHere = back && !!i && signedInNow(i);
  const returned = useRef(false);
  useEffect(() => {
    if (!doneHere || returned.current) return;
    returned.current = true;
    if (router.canGoBack()) router.back();
  }, [doneHere, router]);

  // Success shows in the screen itself (no toast); only failures are toasted.
  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await friendly(fn);
      buzz(true);
    } catch (err) {
      buzz(false);
      toast({ title: (err as Error).message, tone: 'danger', key: `integration-${what}` });
    } finally {
      setBusy(null);
    }
  };

  if (!i) {
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        <NavBar title="Integration" subtitle={device?.name} />
        <View style={{ padding: 16, gap: 12 }}>
          {state.status === 'loading' && <Skeleton height={200} />}
          {state.status === 'error' && <Notice>{state.error}</Notice>}
          {data && <Notice tone="warning">{integrationErrorMessage('not_found')}</Notice>}
        </View>
      </View>
    );
  }

  const status = integrationStatus(i, { pcOnline: data?.online !== false });
  const inDetails = view === 'details';
  // Sign-in or a key is still needed: shown on the main view too, not only under Connector details.
  const needsAction =
    i.auth === 'google'
      ? !i.google?.signedIn || i.status.state === 'needs_auth' || !!i.connection?.failure
      : status.tone !== 'success';
  const cli = managedOnPc(i);
  // Milestone 7: several accounts per provider (PCs from 3.4.0 report connection ids).
  const multi = data?.multiAccount === true && Boolean(i.connectionId);
  const pending = isPendingSetup(i);
  const siblings = data ? siblingsOf(i, data.integrations) : [];
  const isDefault =
    Boolean(i.connectionId) && data?.providers?.[providerOf(i)]?.defaultConnectionId === i.connectionId;
  const slots = tokenSlots(i);
  const accountError = accountErrorText(i.accountError ?? null);
  const disabled = !!blocked || !!busy;

  const setAgent = (agent: ProviderId, on: boolean) =>
    void act(`agent-${agent}`, () => actions.update(i.id, { agents: toggleAgent(i.agents, agent, on) }));

  const connector = connectorFor({ template: i.template, url: i.url });
  const service = connector?.name ?? i.name;
  const startSignIn = () =>
    void act('signin', async () => {
      if (i.connection?.signIn?.method === 'device') {
        setDeviceStart(await actions.deviceSignIn(i.id));
        return;
      }
      await finishBrowserSignIn(
        await browserSignIn({
          start: (hash) => actions.oauthStart(i.id, hash),
          complete: (handle, secret) => actions.completeSignIn(handle, secret),
        }),
      );
    });
  /**
   * Sign-in cancelled for a connector added just now (opened with `connect`) that never connected: it isn't added at
   * all. It is removed and the screen closes, so no "Needs sign-in" account is left behind. Returns whether it was.
   */
  const dropUnfinished = async () => {
    if (!connect || !neverConnected(i)) return false;
    try {
      await friendly(() => actions.remove(i.id));
    } catch {
      return false; // left as it is: it shows as not set up, and can be signed in or removed later
    }
    toast({ title: `${service} wasn't added: sign-in was cancelled`, key: 'integration-signin' });
    if (back && router.canGoBack()) router.back();
    else if (!siblings.some((account) => !setupExpired(account)))
      router.dismissTo({ pathname: '/devices/[id]/integrations', params: { id: deviceId } });
    else router.back();
    return true;
  };
  /** After a browser sign-in: connected (say so), cancelled (nothing to say), or an older server's flow. */
  const finishBrowserSignIn = async (r: BrowserSignInResult<unknown>) => {
    if (r.kind === 'done')
      toast({ title: `Connected to ${service}`, tone: 'success', key: 'integration-signin' });
    if (r.kind === 'cancelled') {
      await dropUnfinished();
      return;
    }
    await refresh();
  };
  // A custom server that is really a registry connector (M8.3 `suggestedConnector`): switch in place, then sign in.
  const suggested = i.connection?.suggestedConnector
    ? (data && 'catalogVersion' in data ? data.catalog : []).find(
        (e) => e.connector === i.connection?.suggestedConnector,
      )
    : undefined;
  const switchToConnector = () =>
    void act('convert', async () => {
      await actions.convert(i.id, suggested!.connector!);
    });
  const setupActions = {
    probe: () => void act('probe', () => actions.probe(i.id)),
    signIn: startSignIn,
    ...(suggested ? { switchTo: { title: suggested.title, run: switchToConnector } } : {}),
    signOut: () => setConfirmOAuthSignOut(i),
    credential: (guide: CredentialGuide) =>
      setToken({ name: 'Authorization', replace: i.secrets.some((x) => x.set), guide }),
  };
  const credentialGuide = resolveCredentialGuide({
    template: i.template,
    url: i.url,
    serverDocs: i.connection?.serverDocs ?? null,
  });

  // Pocket Agent's own Google sign-in can't be used with this PC (not Windows, or its agent is too old).
  const managedOff = data?.managedGoogle === false;
  // The owner chose (or this connection already uses) a developer's own Google client.
  const ownClient = (googleMode ?? i.google?.mode) === 'custom';
  const signIn = () =>
    void act('google', async () => {
      const mode = googleSignInMode({
        chosen: googleMode,
        saved: i.google?.mode ?? null,
        managedAvailable: data?.managedGoogle,
        defaultMode: capabilitiesFor(providerOf(i)).authentication?.defaultMode,
      });
      await finishBrowserSignIn(
        await browserSignIn({
          start: (hash) => actions.googleStart(i.id, mode, hash),
          legacyHosts: ['accounts.google.com'],
          complete: (handle, secret) => actions.completeSignIn(handle, secret),
        }),
      );
    });

  // Just added: once the PC has said how this connects, start it (or nothing: a key is never asked for by itself).
  const autoStart: (() => void) | 'skip' | null =
    !autoConnect || disabled
      ? null
      : i.auth === 'google'
        ? i.google?.signedIn
          ? 'skip'
          : signIn
        : !i.connection
          ? null
          : i.connection.kind === 'oauth' && !i.connection.signIn?.signedIn && !i.connection.signInUnavailable
            ? startSignIn
            : 'skip';

  const googleSignIn = (
    <Section title="GOOGLE ACCOUNT">
      {i.google?.signedIn ? (
        <>
          <T variant="bodyMedium" testID="google-email">
            {i.google.email ?? 'Signed in'}
          </T>
          {!i.google.email && (
            <T variant="small" tone="muted">
              Sign in again to show which account this is.
            </T>
          )}
          {(i.status.state === 'needs_auth' || i.connection?.failure) && (
            <Button
              label="Reconnect with Google"
              loading={busy === 'google'}
              disabled={disabled}
              onPress={signIn}
              style={{ marginTop: 10 }}
            />
          )}
        </>
      ) : (
        <>
          <T variant="small" tone="muted">
            {managedOff
              ? 'Signing in with Google needs a Windows PC with an up-to-date Pocket Agent. Update it on the PC (pocket-agent update), then come back here.'
              : 'Connect your Google account to this PC. You can add an optional account label afterward.'}
          </T>
          <Button
            label="Connect with Google"
            style={{ marginTop: 10 }}
            loading={busy === 'google'}
            disabled={disabled || (managedOff && ownClient !== true)}
            testID="google-sign-in"
            onPress={signIn}
          />
          {capabilitiesFor(providerOf(i)).authentication?.modes.includes('custom') && (
            <>
              <Button
                label="Advanced settings"
                variant="ghost"
                onPress={() => setAdvancedGoogle(!advancedGoogle)}
              />
              {advancedGoogle && (
                <>
                  <Toggle
                    label="Developers: use my own OAuth client"
                    value={ownClient}
                    onChange={(value) => setGoogleMode(value ? 'custom' : 'managed')}
                  />
                  <T variant="small" tone="muted">
                    Only for developers who set up their own Google OAuth client on this PC. Leave this off to
                    sign in with Google through Pocket Agent.
                  </T>
                </>
              )}
            </>
          )}
        </>
      )}
    </Section>
  );
  const googleSignedIn = i.auth === 'google' && !!i.google?.signedIn;
  const googleReconnect = googleSignedIn && (i.status.state === 'needs_auth' || !!i.connection?.failure);
  const agentsOn = ALL_AGENTS.filter((a) => agentEnabled(i.agents, a) && !PENDING_AGENTS.includes(a)).length;
  const showAccount = (multi && !pending) || googleSignedIn;

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar
        title={inDetails ? service : pending ? `New ${i.name} account` : i.name}
        subtitle={device?.name}
        leading={inDetails ? undefined : <ConnectorIcon key={i.id} integration={i} size={36} />}
        right={<ConnectorInfoButton deviceId={deviceId} integration={i} />}
      />
      {autoStart && (
        <AutoStart
          run={() => {
            setAutoConnect(false);
            if (autoStart !== 'skip') autoStart();
          }}
        />
      )}
      <ScrollView
        contentContainerStyle={{ padding: 16, gap: inDetails ? 20 : 12, paddingBottom: insets.bottom + 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {blocked && <Notice tone="warning">{blocked}</Notice>}

        {!inDetails && pending && i.auth !== 'google' && (
          <SetupCard
            integration={i}
            siblings={siblings}
            disabled={disabled}
            busy={busy}
            copied={copiedFrom}
            onCopy={(from) =>
              void act(`copy-${from.id}`, async () => {
                await actions.copyPolicies(i.id, from.connectionId!);
                setCopiedFrom(connectionTitle(from));
              })
            }
            onFinish={(label) => void act('finish', () => actions.completeSetup(i.id, label))}
          />
        )}

        {inDetails && (
          <DetailsHero
            integration={i}
            service={service}
            status={status}
            reconnect={
              googleReconnect ? (
                <Button
                  label="Reconnect with Google"
                  size="sm"
                  loading={busy === 'google'}
                  disabled={disabled}
                  onPress={signIn}
                />
              ) : null
            }
          />
        )}

        {(inDetails || needsAction) && (
          <ConnectionSetupCard
            integration={i}
            agentVersion={device?.agentVersion}
            busy={busy}
            disabled={disabled}
            actions={setupActions}
          />
        )}

        {i.auth === 'google' && (inDetails ? !i.google?.signedIn : needsAction) && googleSignIn}

        {inDetails && (
          <Group title="CONNECTION" testID="details-connection">
            <Row
              key="enabled"
              title="Enabled"
              subtitle={i.enabled ? `Agents on this PC can use ${service}` : `No agent on this PC can use ${service}`}
              right={
                <Toggle
                  label="Enabled"
                  value={i.enabled}
                  disabled={disabled || pending}
                  testID="integration-enabled"
                  onChange={(on) => void act('enable', () => actions.update(i.id, { enabled: on }))}
                />
              }
            />
            <Row
              key="health"
              title="Health"
              subtitle={i.status.checkedAt ? `Connected ${timeAgo(i.status.checkedAt)}` : 'Checks itself · Test to check now'}
              right={
                <Button
                  label="Test"
                  size="sm"
                  variant="outline"
                  loading={busy === 'test'}
                  disabled={disabled}
                  testID="integration-test"
                  onPress={() => void act('test', () => actions.test(i.id))}
                />
              }
            />
            {i.url ? (
              <Row
                key="server"
                title="Server"
                subtitle={i.url.replace(/^https?:\/\//, '')}
                mono
                right={i.status.protocolVersion ? <Chip label={`MCP ${i.status.protocolVersion}`} /> : null}
              />
            ) : null}
            {i.trust === 'untrusted' ? (
              <Row
                key="trust"
                title="Untrusted server"
                subtitle={
                  data?.trustable?.includes(i.id)
                    ? 'It is in the verified Browse list: trust it'
                    : 'Every tool asks you before it runs'
                }
                subtitleTone="warning"
                right={
                  data?.trustable?.includes(i.id) ? (
                    <Button
                      label="Trust"
                      size="sm"
                      variant="outline"
                      loading={busy === 'trust'}
                      disabled={disabled}
                      testID="integration-trust"
                      onPress={() => void act('trust', () => actions.update(i.id, { trusted: true }))}
                    />
                  ) : null
                }
              />
            ) : null}
            {cli ? <Row key="cli" title="Added on the PC" subtitle="Its address and tokens are changed there" /> : null}
          </Group>
        )}

        {inDetails && showAccount && (
          <View style={{ gap: 8 }}>
            {accountError && <Notice tone="warning">{accountError}</Notice>}
            <Group title="ACCOUNT" testID="details-account">
              {multi && !pending ? (
                <Row
                  key="nickname"
                  title="Nickname"
                  subtitle={cli ? `On the PC: pocket-agent mcp label ${i.id} <name>` : (i.label ?? 'Not set')}
                  mono={cli}
                  disabled={disabled}
                  testID="account-rename"
                  {...(cli ? {} : { onPress: () => setRename(i) })}
                />
              ) : null}
              {multi && !pending && canBeDefault(i, data?.multiAccount === true) ? (
                <Row
                  key="default"
                  title="Default for reading"
                  subtitle={`Agents read this ${i.auth === 'google' && service === 'Gmail' ? 'inbox' : 'account'} when none is named`}
                  right={
                    <Toggle
                      label="Default for reading"
                      value={isDefault}
                      disabled={disabled}
                      testID="account-default"
                      onChange={(on) =>
                        void act('default', () => actions.setDefault(providerOf(i), on ? i.connectionId! : null))
                      }
                    />
                  }
                />
              ) : null}
              {googleSignedIn ? (
                <Row
                  key="google-access"
                  title="Manage Google access"
                  subtitle="Opens your Google Account"
                  link
                  onPress={() => void WebBrowser.openBrowserAsync('https://myaccount.google.com/connections')}
                />
              ) : null}
            </Group>
          </View>
        )}

        {inDetails && slots.length > 0 && (
          <Group
            title={slots.length === 1 ? 'TOKEN' : 'TOKENS'}
            footer={cli && slots[0] ? `Added on the PC: change it there with pocket-agent mcp secret set ${i.id} ${slots[0].name}` : undefined}
          >
            {slots.map((s) => (
              <Row
                key={s.name}
                title={s.name}
                subtitle={s.set ? 'Set on the PC' : i.template === 'remote' ? 'Not set (optional)' : 'Not set'}
                right={
                  cli ? null : (
                    <Button
                      label={s.set ? 'Replace' : 'Set'}
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      testID={`token-${s.name}`}
                      onPress={() =>
                        setToken({
                          name: s.name,
                          replace: s.set,
                          ...(s.name === 'Authorization' ? { guide: credentialGuide } : {}),
                        })
                      }
                    />
                  )
                }
              />
            ))}
          </Group>
        )}

        {inDetails && (
          <Group title="AGENTS" right={`${agentsOn} of ${ALL_AGENTS.length} on`} testID="details-agents">
            {ALL_AGENTS.map((agent) => {
              const held = PENDING_AGENTS.includes(agent);
              return (
                <Row
                  key={agent}
                  title={agentProduct(agent)}
                  subtitle={held ? 'Not available yet' : null}
                  subtitleTone="warning"
                  left={
                    <View
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: radius.md,
                        backgroundColor: agentBackdrop(agent, dark),
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <AgentLogo provider={agent} size={18} />
                    </View>
                  }
                  right={
                    <Toggle
                      label={agentProduct(agent)}
                      value={agentEnabled(i.agents, agent) && !held}
                      disabled={disabled || held}
                      testID={`agent-${agent}`}
                      onChange={(next) => {
                        if (next && hasSensitiveTools(i)) setConfirmAgent(agent);
                        else setAgent(agent, next);
                      }}
                    />
                  }
                />
              );
            })}
          </Group>
        )}

        {!inDetails && (
          <>
            <Card style={{ overflow: 'hidden' }}>
              <Press
                accessibilityRole="button"
                accessibilityLabel={`Connector details, ${status.label}`}
                testID="connector-details"
                scale={0.99}
                onPress={() =>
                  router.push({
                    pathname: '/devices/[id]/integrations/[iid]',
                    params: { id: deviceId, iid: i.id, view: 'details' },
                  })
                }
                style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <T variant="body">Connector details</T>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <StatusDot tone={status.tone} />
                    <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {[status.label, i.google?.email ?? i.connection?.signIn?.account ?? null]
                        .filter(Boolean)
                        .join(' · ')}
                    </T>
                  </View>
                </View>
                <ChevronRight size={18} color={c.mutedForeground} />
              </Press>
            </Card>
            <ToolPermissions
              integration={i}
              disabled={disabled}
              onSet={(tools) => act('tools', () => actions.update(i.id, { tools }))}
            />
          </>
        )}

        {inDetails && (
          <Group
            testID="details-danger"
            footer={
              pending
                ? undefined
                : `Removing disconnects this ${multi ? 'account' : 'connector'} from every agent on ${device?.name ?? 'this PC'}.` +
                  (i.auth === 'google' ? ' Revoking Google access can also disconnect it on your other PCs.' : '')
            }
          >
            {googleSignedIn ? (
              <Row
                key="signout"
                title="Sign out of Google"
                plain
                disabled={disabled}
                onPress={() => setConfirmSignOut(i)}
              />
            ) : null}
            <Row
              key="remove"
              title={pending ? 'Cancel adding this account' : multi ? 'Remove account' : 'Remove connector'}
              danger
              plain
              disabled={disabled}
              testID="integration-remove"
              onPress={() => setConfirmRemove(i)}
            />
          </Group>
        )}
      </ScrollView>

      <ConfirmSheet
        subject={confirmRemove}
        onClose={() => setConfirmRemove(null)}
        title={(s) => (isPendingSetup(s) ? 'Cancel adding this account?' : `Remove “${connectionTitle(s)}”?`)}
        description={(s) =>
          (managedOnPc(s)
            ? 'It was added on the PC: adding it back needs the pocket-agent command there. Its sign-in and tokens are deleted from the PC.'
            : 'Its sign-in and tokens are deleted from the PC, and no agent can use it any more.') +
          (siblings.length ? ' Your other accounts stay connected.' : '')
        }
        confirmLabel={() => 'Remove'}
        destructive
        onConfirm={async (s) => {
          await friendly(() => actions.remove(s.id));
          if (!siblings.some((account) => !setupExpired(account))) {
            router.dismissTo({ pathname: '/devices/[id]/integrations', params: { id: deviceId } });
            return;
          }
          // From Connector details, the connection's tools page underneath is gone too: close both.
          if (inDetails && router.canDismiss()) router.dismiss(2);
          else router.back();
        }}
      />
      <ConfirmSheet
        subject={confirmSignOut}
        onClose={() => setConfirmSignOut(null)}
        title={() => 'Sign out of Google?'}
        description={(s) =>
          `${s.google?.email ?? 'The account'} is signed out on the PC and its tokens are deleted there. Agents can’t use ${s.name} until you sign in again.`
        }
        confirmLabel={() => 'Sign out'}
        destructive
        onConfirm={(s) => friendly(() => actions.googleSignOut(s.id))}
      />
      <ConfirmSheet
        subject={confirmAgent}
        onClose={() => setConfirmAgent(null)}
        title={(a) => `Let ${agentProduct(a)} use ${i.name}?`}
        description={(a) =>
          `${i.name} has tools that send, delete or share. They always ask you first, but ${agentProduct(a)} will be able to request them.`
        }
        confirmLabel={() => 'Allow access'}
        onConfirm={(a) =>
          friendly(() => actions.update(i.id, { agents: toggleAgent(i.agents, a, true) })).then(
            () => undefined,
          )
        }
      />
      <TokenSheet
        target={token ? { integration: i, ...token } : null}
        readiness={readiness}
        onClose={() => setToken(null)}
        onVerify={() => {
          setToken(null);
          router.push({ pathname: '/devices/[id]/verify-key', params: { id: deviceId } });
        }}
        onSend={async (name, value) => {
          await friendly(() => actions.setSecret(i.id, name, value));
          // Check it at once, so a wrong key shows up now rather than in a chat later.
          void act('test', () => actions.test(i.id));
        }}
      />
      <ConfirmSheet
        subject={confirmOAuthSignOut}
        onClose={() => setConfirmOAuthSignOut(null)}
        title={() => `Sign out of ${service}?`}
        description={(s) => {
          const revoke = sharedSignInFor(connector?.id)?.revokeUrl;
          return `The sign-in is deleted from the PC at once and agents can’t use ${s.name} until you sign in again.${
            revoke
              ? ` To also remove Pocket Agent’s access on ${service}’s side, open ${revoke.replace(/^https:\/\//, '')} afterwards.`
              : ''
          }`;
        }}
        confirmLabel={() => 'Sign out'}
        destructive
        onConfirm={async (s) => {
          await friendly(() => actions.oauthSignOut(s.id));
          const revoke = sharedSignInFor(connector?.id)?.revokeUrl;
          if (revoke) {
            toast({
              title: `Signed out. Tap to remove Pocket Agent on ${service}`,
              tone: 'success',
              key: 'oauth-revoke',
              onPress: () => void WebBrowser.openBrowserAsync(revoke),
            });
          }
        }}
      />
      <LabelSheet
        target={rename}
        siblings={siblings}
        onClose={() => setRename(null)}
        onSave={async (label) => {
          await friendly(() => actions.setLabel(i.id, label));
        }}
      />
      <DeviceSignInSheet
        start={deviceStart}
        service={service}
        connectorId={connector?.id ?? ''}
        pcName={device?.name ?? 'this PC'}
        signedIn={Boolean(i.connection?.signIn?.signedIn)}
        onClose={() => setDeviceStart(null)}
        onCancel={() => {
          setDeviceStart(null);
          void act('cancel', async () => {
            await actions.oauthCancel(i.id);
            await dropUnfinished();
          });
        }}
        onNewCode={() => void act('signin', async () => setDeviceStart(await actions.deviceSignIn(i.id)))}
      />
    </View>
  );
}
