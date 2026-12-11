import { timeAgo } from '@pocket-agent/core';
import type { ProviderId } from '@pocket-agent/protocol';
import { Image } from 'expo-image';
import { Monitor } from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import { useDevices } from '@/lib/data';
import { ease, enter, exit, layout } from '@/lib/motion';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { alpha, radius, useTheme } from '@/lib/theme';
import { agentUsages } from '@/widget/data';
import { Card, Press, T } from '@/ui/core';
import { Count, Notice, Skeleton } from '@/ui/feedback';

/** "Resets at 1:30 PM" today, "Resets Fri, Nov 27 at 1:30 AM" otherwise. */
export function resetLabel(iso: string | null, now = new Date()): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() <= now.getTime()) return null;
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Resets at ${time}`;
  const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return `Resets ${day} at ${time}`;
}

/** "Max 5x plan · Claude login on this PC valid until Dec 20, 2026". */
export function planLine(plan: string | null, loginExpiresAt: string | null): string {
  const d = loginExpiresAt ? new Date(loginExpiresAt) : null;
  const until =
    d && !Number.isNaN(d.getTime())
      ? d.getTime() <= Date.now()
        ? 'PC sign-in to Claude has expired'
        : `PC sign-in to Claude valid until ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`
      : null;
  return [plan ? `${plan} plan` : null, until].filter(Boolean).join(' · ');
}

function Meter({ label, percent, resetsAt }: { label: string; percent: number; resetsAt: string | null }) {
  const { c } = useTheme();
  const value = Math.round(Math.max(0, Math.min(100, percent)));
  // Starts empty and fills to its value, so the bar is seen arriving; the number counts along.
  const fill = useSharedValue(0);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    fill.set(withDelay(60, withTiming(value / 100, { duration: 700, easing: ease.out })));
    const t = setTimeout(() => setShown(Math.round(percent)), 60);
    return () => clearTimeout(t);
  }, [value, percent, fill]);
  const bar = useAnimatedStyle(() => ({ transform: [{ scaleX: fill.value }] }));
  const color = value >= 90 ? c.destructive : value >= 75 ? c.warning : c.primary;
  const reset = resetLabel(resetsAt);
  return (
    <View testID="usage-meter">
      <View
        style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}
      >
        <T variant="smallMedium" style={{ flexShrink: 1 }} numberOfLines={1}>
          {label}
        </T>
        <Count value={shown} suffix="%" variant="small" />
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        accessibilityValue={{ min: 0, max: 100, now: value }}
        style={{
          marginTop: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: alpha(c.foreground, 0.1),
          overflow: 'hidden',
        }}
      >
        <Animated.View
          style={[
            { height: 6, borderRadius: 3, width: '100%', backgroundColor: color, transformOrigin: 'left' },
            bar,
          ]}
        />
      </View>
      {reset && (
        <T variant="caption" tone="muted" style={{ marginTop: 4 }}>
          {reset}
        </T>
      )}
    </View>
  );
}

/** A pick in a row of choices (a PC, an agent): its logo and name, the chosen one filled. */
function Choice({
  label,
  selected,
  onPress,
  logo,
  testID,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  logo?: ReactNode;
  testID?: string;
}) {
  const { c } = useTheme();
  return (
    <Press
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      onPress={onPress}
      scale={0.96}
      testID={testID}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 34,
        paddingLeft: logo ? 6 : 12,
        paddingRight: 12,
        borderRadius: radius.full,
        backgroundColor: selected ? alpha(c.primary, 0.16) : alpha(c.foreground, 0.06),
        borderWidth: 1,
        borderColor: selected ? alpha(c.primary, 0.5) : 'transparent',
      }}
    >
      {logo}
      <T variant="smallMedium" style={{ color: selected ? c.primary : c.foreground }} numberOfLines={1}>
        {label}
      </T>
    </Press>
  );
}

/** Choices in one line that scrolls sideways when they don't fit. */
function ChoiceRow({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0, marginHorizontal: -16 }}
      contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
    >
      {children}
    </ScrollView>
  );
}

function AgentChoiceLogo({ provider }: { provider: ProviderId }) {
  const { dark } = useTheme();
  return (
    <View
      style={{
        width: 24,
        height: 24,
        borderRadius: 12,
        backgroundColor: agentBackdrop(provider, dark),
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <AgentLogo provider={provider} size={15} />
    </View>
  );
}

/**
 * What each agent on each PC has used, as the agents themselves report it (Claude Code's /usage,
 * Codex's 5-hour and weekly windows, OpenCode's totals): pick the PC and the agent, with their logos.
 * Read by the PC every few minutes; nothing here is estimated.
 */
export function ClaudeUsageCard() {
  const { c } = useTheme();
  const { state } = useDevices();
  const devices = (state.data ?? []).filter((d) => d.status !== 'Revoked');
  // PCs that report anything, each with the agents that report anything (Claude Code first).
  const pcs = devices
    .map((d) => ({ device: d, agents: agentUsages(d).filter((a) => a.meters.length || a.stats.length) }))
    .filter((p) => p.agents.length);
  const [pcId, setPcId] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<ProviderId | null>(null);
  const pc = pcs.find((p) => p.device.id === pcId) ?? pcs.find((p) => p.device.status === 'Online') ?? pcs[0];
  const agent = pc?.agents.find((a) => a.provider === agentId) ?? pc?.agents[0];

  // Says exactly why there is nothing to show: the words match the status on the Devices tab.
  const empty = !devices.length
    ? { title: 'No PC paired', hint: 'Pair a PC to see your usage.' }
    : devices.some((d) => d.status === 'Online')
      ? { title: 'No usage from your PC yet', hint: 'Update Pocket Agent on it to see your usage.' }
      : { title: 'Your PC is offline', hint: 'Usage shows up when it is online.' };

  return (
    <View testID="claude-usage">
      <Card style={{ padding: 16 }}>
        <T variant="overline" tone="muted" accessibilityRole="header">
          USAGE
        </T>
        <Animated.View layout={layout}>
          {state.status === 'loading' && (
            <Animated.View key="loading" entering={enter.fade} exiting={exit.fade} style={{ marginTop: 12 }}>
              <Skeleton height={96} round={10} />
            </Animated.View>
          )}
          {state.status === 'error' && (
            <Animated.View key="error" entering={enter.fade} style={{ marginTop: 12 }}>
              <Notice>{state.error}</Notice>
            </Animated.View>
          )}
          {state.status === 'ready' && !pc && (
            <Animated.View
              key="empty"
              entering={enter.fade}
              exiting={exit.fade}
              testID="no-usage"
              style={{
                alignItems: 'center',
                paddingHorizontal: 8,
                paddingTop: 4,
                paddingBottom: 12,
                gap: 2,
              }}
            >
              {/* The same picture as the web app. */}
              <Image
                source={require('../../../assets/images/pc-offline.webp')}
                accessible={false}
                style={{ width: 240, aspectRatio: 768 / 512, borderRadius: 16 }}
                contentFit="contain"
              />
              <T variant="smallMedium" center style={{ marginTop: 4 }}>
                {empty.title}
              </T>
              <T variant="small" tone="muted" center>
                {empty.hint}
              </T>
            </Animated.View>
          )}
          {pc && agent && (
            <View style={{ marginTop: 12, gap: 14 }}>
              {pcs.length > 1 && (
                <ChoiceRow>
                  {pcs.map((p) => (
                    <Choice
                      key={p.device.id}
                      label={p.device.name}
                      selected={p.device.id === pc.device.id}
                      onPress={() => setPcId(p.device.id)}
                      logo={
                        <View
                          style={{ width: 24, height: 24, alignItems: 'center', justifyContent: 'center' }}
                        >
                          <Monitor
                            size={16}
                            color={p.device.status === 'Online' ? c.success : c.mutedForeground}
                          />
                        </View>
                      }
                      testID="usage-pc"
                    />
                  ))}
                </ChoiceRow>
              )}
              {pc.agents.length > 1 && (
                <ChoiceRow>
                  {pc.agents.map((a) => (
                    <Choice
                      key={a.provider}
                      label={a.name}
                      selected={a.provider === agent.provider}
                      onPress={() => setAgentId(a.provider)}
                      logo={<AgentChoiceLogo provider={a.provider} />}
                      testID={`usage-agent-${a.provider}`}
                    />
                  ))}
                </ChoiceRow>
              )}
              <Animated.View
                key={`${pc.device.id}-${agent.provider}`}
                entering={enter.fade}
                style={{ gap: 16 }}
              >
                {agent.meters.map((m) => (
                  <Meter key={m.label} label={m.label} percent={m.percent} resetsAt={m.resetsAt} />
                ))}
                {agent.stats.map((s) => (
                  <View
                    key={s.label}
                    style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}
                  >
                    <T variant="smallMedium">{s.label}</T>
                    <T variant="small" tone="muted">
                      {s.value}
                    </T>
                  </View>
                ))}
              </Animated.View>
              <View style={{ gap: 2 }}>
                <T variant="caption" tone="muted">
                  {pc.device.name}
                  {agent.updatedAt ? ` · Updated ${timeAgo(agent.updatedAt)}` : ''}
                </T>
                {(agent.plan || agent.loginExpiresAt) && (
                  <T variant="caption" tone="muted" testID="usage-plan">
                    {agent.provider === 'claude-code'
                      ? planLine(agent.plan, agent.loginExpiresAt ?? null)
                      : `${agent.plan} plan`}
                  </T>
                )}
              </View>
            </View>
          )}
        </Animated.View>
      </Card>
    </View>
  );
}
