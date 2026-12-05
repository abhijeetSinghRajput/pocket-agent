import { agentProduct, deviceList, installGuide, pcAgents, timeAgo, type PcAgent } from '@pocket-agent/core';
import {
  INSTALL_AGENT_VERSION,
  isInstallable,
  versionBelow,
  type DeviceDto,
  type ProviderId,
} from '@pocket-agent/protocol';
import { ChevronDown, Download, ExternalLink, Laptop, MonitorOff, UserRound } from 'lucide-react-native';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react';
import { Linking, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useInstalls } from '@/features/agents/installs';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { dur, ease, enter, exit, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Badge, Button, Card, Divider, Dot, Press, T, tap, type Tone } from '@/ui/core';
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

/**
 * The icons' morph when a PC card opens or closes: each small mark in the closed card flies and
 * grows into its agent's mark in the list (and back when it closes). Every mark registers its spot;
 * the card measures them, hides the real ones and flies copies between the two, then shows them.
 */
type Spot = 'small' | 'big';
type NativeView = ComponentRef<typeof View>;
const MorphContext = createContext<{
  register: (spot: Spot, provider: ProviderId, view: NativeView | null) => void;
  hidden: ReadonlySet<string>;
} | null>(null);

/** An agent's mark spot (a round backdrop with its logo), as the morph knows it. */
function MorphSpot({
  provider,
  spot,
  style,
  children,
}: {
  provider: ProviderId;
  spot: Spot;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const morph = useContext(MorphContext);
  const hidden = morph?.hidden.has(`${spot}:${provider}`) ?? false;
  return (
    <View ref={(v) => morph?.register(spot, provider, v)} style={[style, hidden && { opacity: 0 }]}>
      {children}
    </View>
  );
}

type Box = { x: number; y: number; w: number; h: number };
type Flight = { provider: ProviderId; from: Box; to: Box; fromOpacity: number; toOpacity: number };

/** One mark in flight: it starts where it was and lands, resized, where it goes. */
function Flyer({ f, progress, dark }: { f: Flight; progress: SharedValue<number>; dark: boolean }) {
  const style = useAnimatedStyle(() => {
    const t = progress.value;
    const s = f.from.w / f.to.w;
    const dx = f.from.x + f.from.w / 2 - (f.to.x + f.to.w / 2);
    const dy = f.from.y + f.from.h / 2 - (f.to.y + f.to.h / 2);
    return {
      opacity: f.fromOpacity + (f.toOpacity - f.fromOpacity) * t,
      transform: [{ translateX: dx * (1 - t) }, { translateY: dy * (1 - t) }, { scale: s + (1 - s) * t }],
    };
  });
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: 'absolute',
          left: f.to.x,
          top: f.to.y,
          width: f.to.w,
          height: f.to.h,
          borderRadius: f.to.w / 2,
          backgroundColor: agentBackdrop(f.provider, dark),
          alignItems: 'center',
          justifyContent: 'center',
        },
        style,
      ]}
    >
      <AgentLogo provider={f.provider} size={Math.round(f.to.w * 0.55)} />
    </Animated.View>
  );
}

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
        <MorphSpot
          provider={a.provider}
          spot="big"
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
        </MorphSpot>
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
          <MorphSpot
            provider={a.provider}
            spot="big"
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
          </MorphSpot>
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
  flat = false,
}: {
  agents: PcAgent[];
  /** Part of the card it sits in (the PC's open card): no card of its own. */
  flat?: boolean;
  /** These agents aren't on the PC: each gets Install. */
  missing?: { offline: boolean; installing: (p: ProviderId) => boolean; onInstall: (p: ProviderId) => void };
}) {
  const Box = flat ? View : Card;
  return (
    <Box>
      {agents.map((a, i) => (
        <View key={a.provider}>
          {(i > 0 || flat) && <Divider inset={16} />}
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
    </Box>
  );
}

/**
 * One PC as an accordion: closed, its name, whether it is online, how many agents are ready and
 * all of their marks (the ones it can't chat with yet muted); tapped, it opens on its agents as it
 * last reported them, and under a separator the ones it doesn't have, each with Install.
 */
function PcCard({ device: d, index, startOpen }: { device: DeviceDto; index: number; startOpen: boolean }) {
  const { c, dark } = useTheme();
  const online = d.status === 'Online';
  const all = pcAgents(d);
  const agents = all.filter((a) => a.state !== 'missing').sort((x, y) => ORDER[x.state] - ORDER[y.state]);
  const missing = all.filter((a) => a.state === 'missing');
  // The closed card shows the marks in the order the open one lists them (installed first, by state).
  const marks = [...agents, ...missing];
  const ready = all.filter((a) => a.state === 'ready').length;
  const [asking, setAsking] = useState<ProviderId | null>(null);
  const installs = useInstalls();
  const [open, setOpen] = useState(startOpen);
  const reduceMotion = useReducedMotion();
  // The morph: every mark's spot, which ones are hidden while copies fly, and the flights.
  const card = useRef<NativeView>(null);
  const spots = useRef(new Map<string, NativeView>());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [flights, setFlights] = useState<Flight[]>([]);
  const progress = useSharedValue(0);
  const pending = useRef<{ from: Map<ProviderId, Box>; to: Spot } | null>(null);
  const [morph] = useState(() => ({
    register: (spot: Spot, provider: ProviderId, view: NativeView | null) => {
      if (view) spots.current.set(`${spot}:${provider}`, view);
      else spots.current.delete(`${spot}:${provider}`);
    },
  }));
  const inWindow = (v: NativeView) =>
    new Promise<Box>((res) => v.measureInWindow((x, y, w, h) => res({ x, y, w, h })));
  /** Where each mark of one kind is, in the card. */
  const measure = async (spot: Spot) => {
    const out = new Map<ProviderId, Box>();
    if (!card.current) return out;
    const origin = await inWindow(card.current);
    for (const a of all) {
      const v = spots.current.get(`${spot}:${a.provider}`);
      if (!v) continue;
      const b = await inWindow(v);
      if (b.w > 0) out.set(a.provider, { x: b.x - origin.x, y: b.y - origin.y, w: b.w, h: b.h });
    }
    return out;
  };
  // How see-through each mark is where it sits: muted when it can't chat now.
  const looks = (spot: Spot, provider: ProviderId) => {
    const a = all.find((x) => x.provider === provider)!;
    if (spot === 'small') return a.state === 'ready' && online ? 1 : 0.32;
    return a.state === 'ready' ? 1 : 0.5;
  };
  const toggle = async () => {
    tap();
    if (reduceMotion || flights.length) return setOpen((o) => !o);
    const to: Spot = open ? 'small' : 'big';
    pending.current = { from: await measure(open ? 'big' : 'small'), to };
    // The real marks it lands on stay hidden until the copies are there.
    setHidden(new Set(all.map((a) => `${to}:${a.provider}`)));
    setOpen((o) => !o);
  };
  const landed = () => {
    setFlights([]);
    setHidden(new Set());
  };
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    // After the newly shown marks are laid out.
    const id = requestAnimationFrame(() => {
      void measure(p.to).then((to) => {
        const list = [...to].flatMap(([provider, box]): Flight[] => {
          const from = p.from.get(provider);
          return from
            ? [
                {
                  provider,
                  from,
                  to: box,
                  fromOpacity: looks(p.to === 'big' ? 'small' : 'big', provider),
                  toOpacity: looks(p.to, provider),
                },
              ]
            : [];
        });
        if (!list.length) return landed();
        progress.set(0);
        setFlights(list);
        progress.set(
          withTiming(1, { duration: 360, easing: ease.move }, (done) => {
            if (done) scheduleOnRN(landed);
          }),
        );
      });
    });
    return () => cancelAnimationFrame(id);
    // Runs when the card opens or closes; measure/looks read the current render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // The chevron turns with the card as it opens and closes.
  const turn = useSharedValue(startOpen ? 1 : 0);
  useEffect(() => {
    turn.set(withTiming(open ? 1 : 0, { duration: dur.enter, easing: ease.move }));
  }, [open, turn]);
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value * 180}deg` }] }));
  const seen = d.lastHeartbeatAt ? `last seen ${timeAgo(d.lastHeartbeatAt)}` : 'never connected';
  const status = online ? `Online · ${ready} of ${all.length} ready` : `Offline · ${seen}`;

  return (
    <Animated.View entering={enter.rise(index)} layout={layout} testID={`pc-${d.id}`}>
      <MorphContext.Provider value={{ ...morph, hidden }}>
        <View ref={card} collapsable={false}>
          <Card style={{ overflow: 'hidden' }}>
            <Press
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              accessibilityLabel={`${d.name}. ${status}. ${open ? 'Hide' : 'Show'} its agents.`}
              testID="pc-card-toggle"
              onPress={() => void toggle()}
              haptic={false}
              scale={0.99}
              style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 14, gap: 12 }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: radius.md,
                    backgroundColor: c.muted,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Laptop size={20} color={c.mutedForeground} strokeWidth={2} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T variant="subheading" numberOfLines={1} accessibilityRole="header">
                    {d.name}
                  </T>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 }}>
                    {online ? (
                      <Dot color={c.success} />
                    ) : (
                      <MonitorOff size={13} color={c.warning} strokeWidth={2.2} />
                    )}
                    <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {status}
                    </T>
                  </View>
                </View>
                <Animated.View style={chevron}>
                  <ChevronDown size={20} color={c.mutedForeground} />
                </Animated.View>
              </View>
              {/* Every agent at a glance: the ones it can chat with now in colour, the rest muted. */}
              {!open && (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginLeft: 52 }}>
                  {marks.map((a) => (
                    <MorphSpot
                      key={a.provider}
                      provider={a.provider}
                      spot="small"
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 15,
                        backgroundColor: agentBackdrop(a.provider, dark),
                        alignItems: 'center',
                        justifyContent: 'center',
                        opacity: a.state === 'ready' && online ? 1 : 0.32,
                      }}
                    >
                      <AgentLogo provider={a.provider} size={17} />
                    </MorphSpot>
                  ))}
                </View>
              )}
            </Press>
            {open && (
              <Animated.View entering={enter.fade} exiting={exit.fade} layout={layout}>
                {agents.length > 0 && <AgentList agents={agents} flat />}
                {missing.length > 0 && (
                  <>
                    <View
                      style={{
                        paddingHorizontal: 16,
                        paddingTop: 10,
                        paddingBottom: 2,
                        backgroundColor: alpha(c.muted, 0.35),
                      }}
                    >
                      <LabelSeparator label="Not installed" />
                    </View>
                    <View style={{ backgroundColor: alpha(c.muted, 0.35) }}>
                      <AgentList
                        agents={missing}
                        flat
                        missing={{
                          offline: !online,
                          installing: (p) => installs.isInstalling(d.id, p),
                          onInstall: setAsking,
                        }}
                      />
                      {!online && (
                        <T
                          variant="caption"
                          tone="muted"
                          center
                          style={{ paddingHorizontal: 16, paddingBottom: 14 }}
                        >
                          PC is offline. Reconnect your PC to install agents.
                        </T>
                      )}
                    </View>
                  </>
                )}
              </Animated.View>
            )}
            {flights.map((f) => (
              <Flyer key={f.provider} f={f} progress={progress} dark={dark} />
            ))}
          </Card>
        </View>
      </MorphContext.Provider>
      <InstallSheet
        provider={asking}
        device={d}
        onClose={() => setAsking(null)}
        onInstall={(p) => void installs.install(d.id, p)}
      />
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
  // Revoked PCs left out; online ones first (as on Devices).
  const pcs = deviceList(devices ?? []);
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
      {/* One PC: open. Several: closed, each opens on a tap (online ones first). */}
      {pcs.map((d, i) => (
        <PcCard key={d.id} device={d} index={i} startOpen={pcs.length === 1} />
      ))}
    </>
  );
}
