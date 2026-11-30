import { agentProduct, installGuide, pcAgents, timeAgo, type PcAgent } from '@pocket-agent/core';
import {
  INSTALL_AGENT_VERSION,
  isInstallable,
  versionBelow,
  type DeviceDto,
  type ProviderId,
} from '@pocket-agent/protocol';
import { router } from 'expo-router';
import { ChevronRight, Download, ExternalLink, Laptop, MonitorOff, UserRound } from 'lucide-react-native';
import { useState } from 'react';
import { Linking, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useInstalls } from '@/features/agents/installs';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { enter, layout } from '@/lib/motion';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Badge, Button, Card, Divider, Press, T, type Tone } from '@/ui/core';
import { CopyIconButton } from '@/ui/copy';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { LabelSeparator } from '@/ui/separator';
import { Sheet } from '@/ui/sheet';

// Only a state that needs something gets a pill (no dot); ready says nothing, so the name and
// account get the room, and "Not installed" is the separator above those agents (each with an
// Install button; the steps are in a sheet, not repeated down the list).
const TONE: Partial<Record<PcAgent['state'], Tone>> = { 'signed-out': 'warning', update: 'warning' };
// Ready ones first, then the ones a sign-in or update away.
const ORDER: Record<PcAgent['state'], number> = { ready: 0, 'signed-out': 1, update: 2, missing: 3 };

/** A command to run on the PC, one tap to copy. */
function CommandBox({ command }: { command: string }) {
  const { c } = useTheme();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingLeft: 12,
        borderRadius: radius.md,
        backgroundColor: c.muted,
      }}
    >
      <T variant="caption" style={{ flex: 1, fontFamily: fonts.mono, paddingVertical: 9 }}>
        {command}
      </T>
      <CopyIconButton value={command} label={`Copy ${command}`} size={34} />
    </View>
  );
}

/**
 * Installing an agent the PC doesn't have. Where the PC can do it (an agent with a command-line
 * installer, a PC agent new enough): what it will run, and the button that runs it there.
 * Otherwise (Antigravity's download page, an older PC agent): the steps to do it on the PC.
 */
function InstallSheet({
  provider,
  device: d,
  onClose,
  onInstall,
}: {
  provider: ProviderId | null;
  device: DeviceDto;
  onClose: () => void;
  onInstall: (p: ProviderId) => void;
}) {
  // Kept through the closing animation, when `provider` is already null.
  const [shown, setShown] = useState(provider);
  if (provider && provider !== shown) setShown(provider);
  const p = provider ?? shown;
  if (!p) return null;
  const name = agentProduct(p);
  const g = installGuide(p, d.platform);
  const oldPc = versionBelow(d.agentVersion, INSTALL_AGENT_VERSION);
  const auto = isInstallable(p) && !oldPc && !!g.command;
  const guide = (
    <Button
      label="Open install guide"
      variant={auto ? 'ghost' : 'outline'}
      icon={ExternalLink}
      full
      onPress={() => void Linking.openURL(g.link).catch(() => undefined)}
    />
  );
  return (
    <Sheet
      open={!!provider}
      onClose={onClose}
      title={`Install ${name}`}
      description={auto ? `On ${d.name}, with ${name}’s own installer.` : 'On your PC, then come back here.'}
    >
      {auto ? (
        <View testID="install-sheet" style={{ gap: 16 }}>
          <View style={{ gap: 8 }}>
            <T variant="smallMedium">Pocket Agent runs this on the PC</T>
            <CommandBox command={g.command!} />
          </View>
          <T variant="caption" tone="muted">
            {`It takes a minute or two. ${name} shows up with your agents when it’s done; then sign in to it on the PC (${g.signIn}).`}
          </T>
          <Button
            label="Install on PC"
            icon={Download}
            full
            testID="install-confirm"
            onPress={() => {
              onInstall(p);
              onClose();
            }}
          />
          {guide}
        </View>
      ) : (
        <View testID="install-sheet" style={{ gap: 16 }}>
          {oldPc && isInstallable(p) && (
            <T variant="caption" tone="muted">
              {`Update Pocket Agent on the PC (pocket-agent update) to install ${name} from here. Until then:`}
            </T>
          )}
          <View style={{ gap: 8 }}>
            <T variant="smallMedium">
              {g.command ? '1. Run this in a terminal on the PC' : `1. Download ${name} on the PC`}
            </T>
            <CommandBox command={g.command ?? g.link} />
          </View>
          <View style={{ gap: 8 }}>
            <T variant="smallMedium">2. Sign in</T>
            <CommandBox command={g.signIn} />
          </View>
          <T variant="caption" tone="muted">
            It shows up here by itself once it’s installed. Installed it already and still not here? Run this
            on the PC to see why:
          </T>
          <CommandBox command="pocket-agent doctor" />
          {guide}
        </View>
      )}
    </Sheet>
  );
}

/** The PC is offline: when it was last seen, and the way to its device page. Not an error. */
function OfflineCard({ device: d }: { device: DeviceDto }) {
  const { c } = useTheme();
  const seen = d.lastHeartbeatAt ? `Last seen ${timeAgo(d.lastHeartbeatAt)}` : 'Never connected';
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={`Your PC is offline. ${seen}. Open Devices.`}
      testID="pc-offline"
      onPress={() => router.push('/devices')}
      scale={0.98}
    >
      <Card style={{ padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <MonitorOff size={20} color={c.warning} strokeWidth={2} />
            <T variant="subheading" numberOfLines={1} style={{ flexShrink: 1 }}>
              Your PC is offline
            </T>
          </View>
          <T variant="small" tone="muted" numberOfLines={1}>
            {seen}
          </T>
        </View>
        <ChevronRight size={20} color={c.mutedForeground} />
      </Card>
    </Press>
  );
}

/** An agent the PC doesn't have: its mark and name, muted, and Install (Installing… while it runs). */
function MissingRow({
  agent: a,
  installing,
  offline,
  onInstall,
}: {
  agent: PcAgent;
  installing: boolean;
  offline: boolean;
  onInstall: () => void;
}) {
  const { dark } = useTheme();
  const name = agentProduct(a.provider);
  return (
    <View
      testID={`connected-${a.provider}`}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 12,
      }}
    >
      <View
        accessible
        accessibilityLabel={`${name}: ${installing ? 'installing' : a.detail}.`}
        style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12, opacity: 0.5 }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: 20,
            backgroundColor: agentBackdrop(a.provider, dark),
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <AgentLogo provider={a.provider} size={22} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="subheading" numberOfLines={1}>
            {name}
          </T>
          <T variant="caption" tone="muted" numberOfLines={1}>
            {installing ? 'Installing on this PC…' : a.detail}
          </T>
        </View>
      </View>
      <Button
        label={installing ? 'Installing…' : 'Install'}
        size="sm"
        variant="secondary"
        icon={Download}
        loading={installing}
        disabled={offline}
        style={{ alignSelf: 'center' }}
        onPress={onInstall}
        testID={`install-${a.provider}`}
      />
    </View>
  );
}

/** One agent on a PC: its mark, name, where it stands, and the command that fixes it. */
function AgentRow({ agent: a }: { agent: PcAgent }) {
  const { c, dark } = useTheme();
  const name = agentProduct(a.provider);
  return (
    <View
      testID={`connected-${a.provider}`}
      accessibilityLabel={`${name}: ${a.label}.${a.account ? ` Signed in as ${a.account}.` : ''} ${a.detail}`}
      style={{ paddingHorizontal: 16, paddingVertical: 14, gap: 10 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        {/* An agent you can't chat with right now is muted; its pill and fix stay readable. */}
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            opacity: a.state === 'ready' ? 1 : 0.5,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 20,
              backgroundColor: agentBackdrop(a.provider, dark),
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <AgentLogo provider={a.provider} size={22} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="subheading" numberOfLines={1}>
              {name}
            </T>
            {a.account && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 }}>
                <UserRound size={12} color={c.mutedForeground} strokeWidth={2.4} />
                <T
                  variant="smallMedium"
                  numberOfLines={1}
                  style={{ flexShrink: 1 }}
                  testID={`account-${a.provider}`}
                >
                  {a.account}
                </T>
              </View>
            )}
            <T variant="caption" tone="muted" numberOfLines={2}>
              {a.detail}
            </T>
          </View>
        </View>
        {TONE[a.state] && <Badge label={a.label} tone={TONE[a.state]} />}
      </View>
      {a.command && (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            marginLeft: 52,
            paddingLeft: 12,
            borderRadius: radius.md,
            backgroundColor: c.muted,
          }}
        >
          <T variant="caption" style={{ flex: 1, fontFamily: fonts.mono }} numberOfLines={1}>
            {a.command}
          </T>
          <CopyIconButton value={a.command} label={`Copy ${a.command}`} size={34} />
        </View>
      )}
    </View>
  );
}

function AgentList({
  agents,
  missing,
}: {
  agents: PcAgent[];
  /** These agents aren't on the PC: each gets Install. */
  missing?: { offline: boolean; installing: (p: ProviderId) => boolean; onInstall: (p: ProviderId) => void };
}) {
  return (
    <Card>
      {agents.map((a, i) => (
        <View key={a.provider}>
          {i > 0 && <Divider inset={16} />}
          {missing ? (
            <MissingRow
              agent={a}
              offline={missing.offline}
              installing={missing.installing(a.provider)}
              onInstall={() => missing.onInstall(a.provider)}
            />
          ) : (
            <AgentRow agent={a} />
          )}
        </View>
      ))}
    </Card>
  );
}

/**
 * One PC: its name and whether it is online, then its agents as it last reported them: the ones
 * on it, and under a separator, the ones it doesn't have.
 */
function PcCard({ device: d, index }: { device: DeviceDto; index: number }) {
  const { c } = useTheme();
  const online = d.status === 'Online';
  const all = pcAgents(d);
  const agents = all.filter((a) => a.state !== 'missing').sort((x, y) => ORDER[x.state] - ORDER[y.state]);
  const missing = all.filter((a) => a.state === 'missing');
  const ready = all.filter((a) => a.state === 'ready').length;
  const [asking, setAsking] = useState<ProviderId | null>(null);
  const installs = useInstalls();
  return (
    <Animated.View entering={enter.rise(index)} layout={layout} style={{ gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4 }}>
        <Laptop size={16} color={c.mutedForeground} />
        <T
          variant="overline"
          tone="muted"
          numberOfLines={1}
          style={{ flexShrink: 1 }}
          accessibilityRole="header"
        >
          {d.name.toUpperCase()}
        </T>
        <View style={{ flex: 1 }} />
        <T variant="caption" tone="muted">
          {ready} of {all.length} ready
        </T>
      </View>
      {!online && <OfflineCard device={d} />}
      {agents.length > 0 && <AgentList agents={agents} />}
      {missing.length > 0 && (
        <>
          <View style={{ marginTop: 6 }}>
            <LabelSeparator label="Not installed" />
          </View>
          <AgentList
            agents={missing}
            missing={{
              offline: !online,
              installing: (p) => installs.isInstalling(d.id, p),
              onInstall: setAsking,
            }}
          />
          {!online && (
            <T variant="caption" tone="muted" center>
              PC is offline. Reconnect your PC to install agents.
            </T>
          )}
          <InstallSheet
            provider={asking}
            device={d}
            onClose={() => setAsking(null)}
            onInstall={(p) => void installs.install(d.id, p)}
          />
        </>
      )}
    </Animated.View>
  );
}

/**
 * The coding agents on your PCs: which are ready to chat, which are signed out or need an update
 * (with the command that fixes it, to run on the PC), and which aren't installed, with the account
 * each is signed in with where the agent names it. Signing in and out stays on the PC.
 */
export function ConnectedAgents({
  devices,
  loading,
  error,
}: {
  devices: DeviceDto[] | null | undefined;
  loading: boolean;
  error: string | null;
}) {
  const pcs = (devices ?? []).filter((d) => d.status !== 'Revoked');
  if (loading)
    return (
      <View accessibilityState={{ busy: true }} style={{ gap: 10 }}>
        <Skeleton height={14} width={120} />
        <Skeleton height={320} round={radius.xl} />
      </View>
    );
  return (
    <>
      {error && <Notice>{error}</Notice>}
      {!error && !pcs.length && (
        <View testID="no-connected-pcs">
          <EmptyState
            icon={Laptop}
            title="No PC connected"
            body="Connect your PC in Devices, and the coding agents on it show up here."
          />
        </View>
      )}
      {pcs.map((d, i) => (
        <PcCard key={d.id} device={d} index={i} />
      ))}
    </>
  );
}
