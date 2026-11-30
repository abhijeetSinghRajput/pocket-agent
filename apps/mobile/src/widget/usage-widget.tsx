// Not compiled by the React Compiler: the widget library calls these components as plain
// functions, outside React, so the compiler's memo hooks would crash and the widget stay blank.
'use no memo';

import { FlexWidget, SvgWidget, TextWidget, type ColorProp } from 'react-native-android-widget';
import type { ProviderId } from '@pocket-agent/protocol';
import type { AgentUsageView, UsageMeter, WidgetUsage } from '@/widget/data';

/**
 * The home-screen usage widget: each agent on your PC, picked with the chips at the top. Claude's
 * plan limits (as on Profile) and Codex's (its 5-hour and weekly windows), each with when it
 * resets; OpenCode's week of cost and tokens; an agent that reports nothing says so.
 * Drawn by Android from this description: no hooks, no animation, only the widget primitives.
 */

export interface Palette {
  bg: ColorProp;
  onPrimary: ColorProp;
  fg: ColorProp;
  muted: ColorProp;
  track: ColorProp;
  primary: ColorProp;
  warning: ColorProp;
  danger: ColorProp;
  success: ColorProp;
}
export const LIGHT: Palette = {
  bg: '#ffffff',
  onPrimary: '#fcfcfc',
  fg: '#151619',
  muted: '#616369',
  track: '#e6e7ea',
  primary: '#c64200',
  warning: '#da950b',
  danger: '#d02b31',
  success: '#1c985a',
};
export const DARK: Palette = {
  bg: '#202020',
  onPrimary: '#0a0a0a',
  fg: '#f2f2f2',
  muted: '#a6a6a6',
  track: '#3a3a3a',
  primary: '#f67f2f',
  warning: '#edb345',
  danger: '#ed5350',
  success: '#43c07a',
};

/** The click action of the refresh button (handled in task-handler). */
export const REFRESH_ACTION = 'REFRESH';

/** Lucide's rotate-cw in `color`, with room around it so the arrow head is never clipped. */
export const refreshSvg = (color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="-2 -2 28 28" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>`;

export const SEMIBOLD = 'Geist_600SemiBold';
export const MEDIUM = 'Geist_500Medium';
export const REGULAR = 'Geist_400Regular';

export function time(d: Date) {
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "Resets at 11:09 PM" today, "Resets Fri, Nov 27 at 1:29 AM" otherwise (as on Profile). */
function resetText(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() <= now) return null;
  if (d.toDateString() === new Date(now).toDateString()) return `Resets at ${time(d)}`;
  const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return `Resets ${day} at ${time(d)}`;
}

function Meter({ m, p, reset }: { m: UsageMeter; p: Palette; reset: string | null }) {
  const value = Math.round(Math.max(0, Math.min(100, m.percent)));
  const color = value >= 90 ? p.danger : value >= 75 ? p.warning : p.primary;
  return (
    <FlexWidget style={{ width: 'match_parent', flexDirection: 'column', marginTop: 10 }}>
      <FlexWidget
        style={{
          width: 'match_parent',
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <TextWidget text={m.label} style={{ fontSize: 13, fontFamily: MEDIUM, color: p.fg }} maxLines={1} />
        <TextWidget text={`${value}%`} style={{ fontSize: 14, fontFamily: SEMIBOLD, color: p.fg }} />
      </FlexWidget>
      <FlexWidget
        style={{
          width: 'match_parent',
          height: 6,
          marginTop: 5,
          borderRadius: 3,
          backgroundColor: p.track,
          flexDirection: 'row',
          overflow: 'hidden',
        }}
      >
        {value > 0 && (
          <FlexWidget style={{ flex: value, height: 6, borderRadius: 3, backgroundColor: color }} />
        )}
        {value < 100 && <FlexWidget style={{ flex: 100 - value, height: 6 }} />}
      </FlexWidget>
      {reset && (
        <TextWidget
          text={reset}
          style={{ fontSize: 11, fontFamily: REGULAR, color: p.muted, marginTop: 3 }}
          maxLines={1}
          truncate="END"
        />
      )}
    </FlexWidget>
  );
}

/** The header: the widget's name, and the refresh button (a generous tap target, fully inside). */
export function Header({
  p,
  refreshing,
  plan,
  title = 'Usage',
}: {
  p: Palette;
  refreshing: boolean;
  plan?: string | null;
  title?: string;
}) {
  return (
    <FlexWidget
      style={{
        width: 'match_parent',
        height: 24,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
      }}
    >
      <FlexWidget style={{ flexDirection: 'row', alignItems: 'center' }}>
        <TextWidget
          text={title}
          style={{ fontSize: 13, fontFamily: SEMIBOLD, color: p.primary }}
          maxLines={1}
        />
        {plan ? (
          <TextWidget
            text={`  ·  ${plan}`}
            style={{ fontSize: 12, fontFamily: MEDIUM, color: p.muted }}
            maxLines={1}
          />
        ) : null}
      </FlexWidget>
      <FlexWidget
        clickAction={REFRESH_ACTION}
        accessibilityLabel={refreshing ? 'Updating' : 'Refresh'}
        style={{
          width: 30,
          height: 30,
          borderRadius: 15,
          justifyContent: 'center',
          alignItems: 'center',
          backgroundColor: refreshing ? p.track : '#00000000',
        }}
      >
        <SvgWidget svg={refreshSvg(String(refreshing ? p.muted : p.fg))} style={{ width: 20, height: 20 }} />
      </FlexWidget>
    </FlexWidget>
  );
}

export function Frame({
  p,
  children,
  label = 'Agent usage',
}: {
  p: Palette;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <FlexWidget
      clickAction="OPEN_APP"
      accessibilityLabel={`${label}. Opens Pocket Agent.`}
      style={{
        width: 'match_parent',
        height: 'match_parent',
        backgroundColor: p.bg,
        borderRadius: 24,
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 14,
        flexDirection: 'column',
        justifyContent: 'flex-start',
      }}
    >
      {children}
    </FlexWidget>
  );
}

export function Message({
  p,
  title,
  body,
  refreshing,
  heading,
}: {
  p: Palette;
  title: string;
  body: string;
  refreshing: boolean;
  heading?: string;
}) {
  return (
    <Frame p={p} {...(heading ? { label: heading } : {})}>
      <Header p={p} refreshing={refreshing} {...(heading ? { title: heading } : {})} />
      <TextWidget
        text={title}
        style={{ fontSize: 15, fontFamily: SEMIBOLD, color: p.fg, marginTop: 10 }}
        maxLines={1}
      />
      <TextWidget
        text={body}
        style={{ fontSize: 12, fontFamily: REGULAR, color: p.muted, marginTop: 2 }}
        maxLines={2}
      />
    </Frame>
  );
}

/** "PC sign-in valid until Dec 20" (the closest thing to an end date Claude Code shares). */
function loginText(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  if (d.getTime() <= now) return 'PC sign-in to Claude expired';
  return `PC sign-in valid until ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** "Updated 3:42 PM" (today) or "Updated Fri 3:42 PM": when the PC last reported these numbers. */
export function updatedText(iso: string, now: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (d.toDateString() === new Date(now).toDateString()) return `Updated ${time(d)}`;
  return `Updated ${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time(d)}`;
}

/** The click action of an agent's chip: AGENT:<provider> (handled in task-handler). */
export const AGENT_ACTION = 'AGENT:';

/** The agents on the PC, as chips: tap one to see its usage. */
function Chips({ agents, selected, p }: { agents: AgentUsageView[]; selected: ProviderId; p: Palette }) {
  if (agents.length < 2) return null;
  return (
    <FlexWidget style={{ width: 'match_parent', flexDirection: 'row', marginTop: 8 }}>
      {agents.slice(0, 5).map((a) => {
        const on = a.provider === selected;
        return (
          <FlexWidget
            key={a.provider}
            clickAction={`${AGENT_ACTION}${a.provider}`}
            accessibilityLabel={`${a.name} usage`}
            style={{
              height: 26,
              paddingHorizontal: 10,
              marginRight: 6,
              borderRadius: 13,
              justifyContent: 'center',
              alignItems: 'center',
              backgroundColor: on ? p.primary : p.track,
            }}
          >
            <TextWidget
              text={a.name}
              style={{ fontSize: 12, fontFamily: on ? SEMIBOLD : MEDIUM, color: on ? p.onPrimary : p.fg }}
              maxLines={1}
            />
          </FlexWidget>
        );
      })}
    </FlexWidget>
  );
}

/** A figure an agent keeps without a limit (OpenCode's cost, tokens). */
function Stat({ s, p }: { s: { label: string; value: string }; p: Palette }) {
  return (
    <FlexWidget
      style={{
        width: 'match_parent',
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginTop: 10,
      }}
    >
      <TextWidget text={s.label} style={{ fontSize: 13, fontFamily: MEDIUM, color: p.muted }} maxLines={1} />
      <TextWidget text={s.value} style={{ fontSize: 14, fontFamily: SEMIBOLD, color: p.fg }} maxLines={1} />
    </FlexWidget>
  );
}

function Usage({
  usage,
  selected,
  p,
  now,
  refreshing,
  height,
}: {
  usage: WidgetUsage;
  selected: ProviderId;
  p: Palette;
  now: number;
  refreshing: boolean;
  height: number;
}) {
  if (usage.state === 'signed-out') {
    return (
      <Message p={p} refreshing={refreshing} title="Not signed in" body="Open Pocket Agent and sign in." />
    );
  }
  if (usage.state === 'none' || !usage.agents?.length) {
    return (
      <Message
        p={p}
        refreshing={refreshing}
        title="No PC yet"
        body="Connect your PC; the usage of its agents shows here."
      />
    );
  }
  const agent = usage.agents.find((a) => a.provider === selected) ?? usage.agents[0]!;
  // As many rows as the widget's height has room for (a short widget shows the first ones).
  const room = height && height < 230 ? 2 : 4;
  const login = agent.provider === 'claude-code' ? loginText(agent.loginExpiresAt ?? null, now) : null;
  const empty = !agent.meters.length && !agent.stats.length;
  return (
    <Frame p={p}>
      <Header p={p} refreshing={refreshing} title={`${agent.name} usage`} plan={agent.plan} />
      <Chips agents={usage.agents} selected={agent.provider} p={p} />
      {empty ? (
        <FlexWidget style={{ width: 'match_parent', flexDirection: 'column', marginTop: 12 }}>
          <TextWidget
            text={agent.provider === 'claude-code' ? 'No usage yet' : 'No usage reported'}
            style={{ fontSize: 14, fontFamily: SEMIBOLD, color: p.fg }}
            maxLines={1}
          />
          <TextWidget
            text={
              agent.provider === 'claude-code'
                ? 'It appears once your PC reports it.'
                : `${agent.name} doesn’t share its usage with Pocket Agent.`
            }
            style={{ fontSize: 12, fontFamily: REGULAR, color: p.muted, marginTop: 2 }}
            maxLines={2}
          />
        </FlexWidget>
      ) : null}
      {agent.meters.slice(0, room).map((m) => (
        <Meter key={m.label} m={m} p={p} reset={resetText(m.resetsAt, now)} />
      ))}
      {agent.stats.slice(0, room + 1).map((s) => (
        <Stat key={s.label} s={s} p={p} />
      ))}
      <FlexWidget style={{ flex: 1 }} />
      <FlexWidget
        style={{
          width: 'match_parent',
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <TextWidget
          text={login ?? usage.deviceName}
          style={{ fontSize: 11, fontFamily: REGULAR, color: p.muted }}
          maxLines={1}
          truncate="END"
        />
        <TextWidget
          text={refreshing ? 'Updating…' : agent.updatedAt ? updatedText(agent.updatedAt, now) : ''}
          style={{
            fontSize: 11,
            fontFamily: refreshing ? MEDIUM : REGULAR,
            color: refreshing ? p.primary : p.muted,
          }}
          maxLines={1}
        />
      </FlexWidget>
    </Frame>
  );
}

/**
 * Light and dark versions; Android shows the one that matches the system theme. `selected` is the
 * agent picked with the chips; `refreshing` draws the moment between a tap on refresh and the new
 * numbers.
 */
export function usageWidget(
  usage: WidgetUsage,
  {
    height = 0,
    now = Date.now(),
    refreshing = false,
    selected = 'claude-code',
  }: { height?: number; now?: number; refreshing?: boolean; selected?: ProviderId } = {},
) {
  const props = { usage, selected, now, refreshing, height };
  return {
    light: <Usage {...props} p={LIGHT} />,
    dark: <Usage {...props} p={DARK} />,
  };
}
