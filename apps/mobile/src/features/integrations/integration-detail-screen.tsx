import {
  agentEnabled,
  capabilitiesFor,
  googleSignInMode,
  agentProduct,
  ALL_AGENTS,
  connectionTitle,
  hasSensitiveTools,
  integrationErrorMessage,
  isPendingSetup,
  providerOf,
  integrationStatus,
  managedOnPc,
  PENDING_AGENTS,
  policyChoices,
  timeAgo,
  toggleAgent,
  toolGroups,
} from '@pocket-agent/core';
import type {
  IntegrationMirror,
  IntegrationToolMirror,
  ProviderId,
  ToolPolicyValue,
} from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AccountSection,
  canBeDefault,
  LabelSheet,
  SetupCard,
  siblingsOf,
} from '@/features/integrations/account-parts';
import { changesBlocked, useSealReadiness } from '@/features/integrations/integrations-list-screen';
import { ConnectionSetupCard, DeviceSignInSheet } from '@/features/integrations/connection-setup';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { Chip, Command, ConfirmSheet, Section, StatusDot } from '@/features/integrations/parts';
import { TokenSheet } from '@/features/integrations/token-sheet';
import { useDevices } from '@/lib/data';
import { friendly, useIntegrationActions, useIntegrations, type DeviceStart } from '@/lib/integrations';
import {
  connectorFor,
  resolveCredentialGuide,
  sharedSignInFor,
  type CredentialGuide,
} from '@pocket-agent/core';
import { browserSignIn, type BrowserSignInResult } from '@/lib/oauth-session';
import { useTheme } from '@/lib/theme';
import { Button, Divider, T, buzz } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Segmented, Toggle } from '@/ui/form';
import { NavBar } from '@/ui/screen';
import { useToast } from '@/ui/toast';
import { Wrench } from 'lucide-react-native';

const POLICY_LABEL: Record<ToolPolicyValue, string> = { allow: 'Allow', ask: 'Ask', off: 'Off' };
const GROUP_TITLE: Record<ToolPolicyValue, string> = { allow: 'ALLOWED', ask: 'ASK FIRST', off: 'OFF' };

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

export function IntegrationDetailScreen({
  deviceId,
  integrationId,
  connect = false,
}: {
  deviceId: string;
  integrationId: string;
  /** Start connecting at once (just added from the catalog). */
  connect?: boolean;
}) {
  const { c } = useTheme();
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
  const cli = managedOnPc(i);
  // Milestone 7: several accounts per provider (PCs from 3.4.0 report connection ids).
  const multi = data?.multiAccount === true && Boolean(i.connectionId);
  const pending = isPendingSetup(i);
  const siblings = data ? siblingsOf(i, data.integrations) : [];
  const isDefault =
    Boolean(i.connectionId) && data?.providers?.[providerOf(i)]?.defaultConnectionId === i.connectionId;
  const groups = toolGroups(i.tools);
  const slots = tokenSlots(i);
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
  /** After a browser sign-in: connected (say so), cancelled (nothing to say), or an older server's flow. */
  const finishBrowserSignIn = async (r: BrowserSignInResult<unknown>) => {
    if (r.kind === 'done')
      toast({ title: `Connected to ${service}`, tone: 'success', key: 'integration-signin' });
    if (r.kind !== 'cancelled') await refresh();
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

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar
        title={pending ? `New ${i.name} account` : i.name}
        subtitle={device?.name}
        leading={<ConnectorIcon key={i.id} integration={i} size={36} />}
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
        contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: insets.bottom + 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {blocked && <Notice tone="warning">{blocked}</Notice>}

        {pending && i.auth !== 'google' && (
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

        <Section title="STATUS">
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <StatusDot tone={status.tone} size={10} />
            <T variant="bodyMedium" testID="integration-status">
              {status.label}
            </T>
          </View>
          {/* An authentication failure is explained by the connection card, never as the server's raw text. */}
          {status.hint && (!i.connection?.failure || i.auth === 'google') && (
            <T variant="small" tone={status.tone === 'danger' ? 'danger' : 'muted'} style={{ marginTop: 4 }}>
              {status.hint}
            </T>
          )}
          {i.url && (
            <T variant="caption" tone="muted" style={{ marginTop: 6 }} selectable>
              {i.url}
            </T>
          )}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
            {i.trust === 'untrusted' && <Chip label="Untrusted" tone="warning" />}
            {cli && <Chip label="Added on the PC" />}
            {i.status.protocolVersion && <Chip label={`MCP ${i.status.protocolVersion}`} />}
          </View>
          {i.status.checkedAt && (
            <T variant="caption" tone="muted" style={{ marginTop: 6 }}>
              Checked {timeAgo(i.status.checkedAt)}
            </T>
          )}
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginTop: 12,
            }}
          >
            <T variant="body">Enabled</T>
            <Toggle
              label="Enabled"
              value={i.enabled}
              disabled={disabled || pending}
              testID="integration-enabled"
              onChange={(on) => void act('enable', () => actions.update(i.id, { enabled: on }))}
            />
          </View>
          <Button
            label="Test connection"
            variant="outline"
            style={{ marginTop: 12 }}
            full
            loading={busy === 'test'}
            disabled={disabled}
            testID="integration-test"
            onPress={() => void act('test', () => actions.test(i.id))}
          />
        </Section>

        {multi && !pending && (
          <AccountSection
            integration={i}
            isDefault={isDefault}
            canDefault={canBeDefault(i, data?.multiAccount === true)}
            disabled={disabled}
            onRename={() => setRename(i)}
            onDefault={(on) =>
              void act('default', () => actions.setDefault(providerOf(i), on ? i.connectionId! : null))
            }
          />
        )}

        <ConnectionSetupCard
          integration={i}
          agentVersion={device?.agentVersion}
          busy={busy}
          disabled={disabled}
          actions={setupActions}
        />

        {i.auth === 'google' && (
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
                <Button
                  label="Sign out"
                  variant="outline"
                  style={{ marginTop: 10 }}
                  disabled={disabled}
                  onPress={() => setConfirmSignOut(i)}
                />
                <Button
                  label="Manage Google access"
                  variant="ghost"
                  onPress={() => void WebBrowser.openBrowserAsync('https://myaccount.google.com/connections')}
                />
                <T variant="small" tone="muted">
                  Revoking Google access can disconnect this account on your other PCs too.
                </T>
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
                          Only for developers who set up their own Google OAuth client on this PC. Leave this
                          off to sign in with Google through Pocket Agent.
                        </T>
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </Section>
        )}

        {slots.length > 0 && (
          <Section title={slots.length === 1 ? 'TOKEN' : 'TOKENS'}>
            {slots.map((s, n) => (
              <View key={s.name}>
                {n > 0 && <Divider />}
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T variant="bodyMedium">{s.name}</T>
                    <T variant="small" tone="muted">
                      {s.set ? 'Set on the PC' : i.template === 'remote' ? 'Not set (optional)' : 'Not set'}
                    </T>
                  </View>
                  {!cli && (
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
                  )}
                </View>
              </View>
            ))}
            {cli && slots[0] && (
              <View style={{ gap: 6, marginTop: 6 }}>
                <T variant="small" tone="muted">
                  Added on the PC: change its token there.
                </T>
                <Command>{`pocket-agent mcp secret set ${i.id} ${slots[0].name}`}</Command>
              </View>
            )}
          </Section>
        )}

        <Section title="AGENTS">
          {ALL_AGENTS.map((agent, n) => {
            const pending = PENDING_AGENTS.includes(agent);
            const on = agentEnabled(i.agents, agent);
            return (
              <View key={agent}>
                {n > 0 && <Divider />}
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T variant="body">{agentProduct(agent)}</T>
                    {pending && (
                      <T variant="caption" tone="muted">
                        Pending verification
                      </T>
                    )}
                  </View>
                  <Toggle
                    label={agentProduct(agent)}
                    value={on && !pending}
                    disabled={disabled || pending}
                    testID={`agent-${agent}`}
                    onChange={(next) => {
                      if (next && hasSensitiveTools(i)) setConfirmAgent(agent);
                      else setAgent(agent, next);
                    }}
                  />
                </View>
              </View>
            );
          })}
        </Section>

        <Section title="TOOLS" right={<T variant="caption" tone="muted">{`${i.tools.length}`}</T>}>
          {i.tools.length === 0 ? (
            <EmptyState
              icon={Wrench}
              title="No tools listed yet"
              body="Test the connection to list its tools."
            />
          ) : (
            (['allow', 'ask', 'off'] as const).map((g) =>
              groups[g].length ? (
                <View key={g} style={{ marginBottom: 8 }}>
                  <T variant="overline" tone="muted" style={{ marginTop: 8, marginBottom: 4 }}>
                    {`${GROUP_TITLE[g]} · ${groups[g].length}`}
                  </T>
                  {groups[g].map((t, n) => (
                    <ToolRow
                      key={t.name}
                      tool={t}
                      first={n === 0}
                      disabled={disabled}
                      onChange={(policy) =>
                        void act(`tool-${t.name}`, () =>
                          actions.update(i.id, { tools: { [t.name]: policy } }),
                        )
                      }
                    />
                  ))}
                </View>
              ) : null,
            )
          )}
        </Section>

        <Button
          label={
            pending ? 'Cancel adding this account' : multi ? 'Remove this account' : 'Remove integration'
          }
          variant="destructive"
          size="lg"
          full
          disabled={disabled}
          testID="integration-remove"
          onPress={() => setConfirmRemove(i)}
        />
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
          router.back();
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
          void act('cancel', () => actions.oauthCancel(i.id));
        }}
        onNewCode={() => void act('signin', async () => setDeviceStart(await actions.deviceSignIn(i.id)))}
      />
    </View>
  );
}

function ToolRow({
  tool,
  first,
  disabled,
  onChange,
}: {
  tool: IntegrationToolMirror;
  first: boolean;
  disabled: boolean;
  onChange: (p: ToolPolicyValue) => void;
}) {
  const choices = policyChoices(tool);
  return (
    <View>
      {!first && <Divider />}
      <View style={{ paddingVertical: 10, gap: 8 }} testID="tool-row">
        <View style={{ gap: 2 }}>
          <T variant="smallMedium" numberOfLines={1}>
            {tool.title || tool.name}
          </T>
          {tool.title && tool.title !== tool.name && (
            <T variant="caption" tone="muted" numberOfLines={1}>
              {tool.name}
            </T>
          )}
          {tool.description && (
            <T variant="caption" tone="muted" numberOfLines={2}>
              {tool.description}
            </T>
          )}
          {(tool.changed || tool.sensitive) && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
              {tool.changed && <Chip label="Changed — reset to Ask" tone="warning" />}
              {tool.sensitive && <Chip label="Always asks you" />}
            </View>
          )}
        </View>
        <Segmented
          compact
          label={`${tool.name} permission`}
          options={choices.map((p) => ({ value: p, label: POLICY_LABEL[p] }))}
          value={tool.policy}
          disabled={disabled}
          onChange={(p) => {
            if (p !== tool.policy) onChange(p);
          }}
        />
      </View>
    </View>
  );
}
