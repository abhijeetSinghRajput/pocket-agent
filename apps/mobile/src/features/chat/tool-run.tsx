import { duration, toolView, type ChatItem, type SubRow, type ToolIcon } from '@pocket-agent/core';
import { LinearGradient } from 'expo-linear-gradient';
import {
  Bot,
  Check,
  FilePen,
  FileText,
  Globe,
  ListTodo,
  Search,
  SquareTerminal,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Text, View, type LayoutChangeEvent } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeOut,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { Circle, Path, Svg } from 'react-native-svg';
import { useMark } from '@/features/chat/search-mark';
import { dur, ease } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Press, T } from '@/ui/core';

type Tool = Extract<ChatItem, { kind: 'tool' }>;
type Permission = Extract<ChatItem, { kind: 'permission' }>;

/** One step of a run: a tool call, and the permission it asked for, if any. */
export interface RunStep {
  tool: Tool;
  permission?: Permission;
}

// Geometry, as on the web: the chat's line is 4.5px in; an open step's branch 28px in.
const MAIN_X = 4.5;
const SUB_X = 28;
const RING = 18;
const R = RING / 2;
const GAP_RING = 2;
const STEP_INDENT = 22;
const SUB_INDENT = 44;
const SUBDOT = 7;
const SUBDOT_TOP = 8;
/** The chat's space between rows (the line runs on through it). */
const ROW_GAP = 16;

const MONO = { fontFamily: fonts.mono, fontSize: 12, lineHeight: 18 } as const;

/** Git's own mark. */
function GitMark({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        fill={color}
        d="M23.546 10.93 13.067.452a1.55 1.55 0 0 0-2.188 0L8.708 2.627l2.76 2.76a1.838 1.838 0 0 1 2.327 2.341l2.658 2.66a1.838 1.838 0 1 1-1.103 1.033l-2.48-2.48v6.525a1.838 1.838 0 1 1-1.51-.054V8.835a1.838 1.838 0 0 1-.997-2.41L7.636 3.7.45 10.881c-.6.605-.6 1.584 0 2.189l10.48 10.477a1.545 1.545 0 0 0 2.186 0l10.43-10.43a1.544 1.544 0 0 0 0-2.187"
      />
    </Svg>
  );
}

/** GitHub's own mark. */
function GitHubMark({ size, color }: { size: number; color: string }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        fill={color}
        d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
      />
    </Svg>
  );
}

const ICONS: Record<Exclude<ToolIcon, 'git' | 'github'>, LucideIcon> = {
  terminal: SquareTerminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  web: Globe,
  agent: Bot,
  plan: ListTodo,
  tool: Wrench,
};

function Glyph({ icon, size = 14, color }: { icon: ToolIcon; size?: number; color?: string }) {
  const { c } = useTheme();
  if (icon === 'git') return <GitMark size={size} color="#f05133" />;
  if (icon === 'github') return <GitHubMark size={size} color={c.foreground} />;
  const Icon = ICONS[icon];
  return <Icon size={size} color={color ?? c.mutedForeground} strokeWidth={2} />;
}

type MarkerState = 'running' | 'done' | 'failed' | 'asking';

/** The step's ring: a spinner while it runs, a tick when done, a dashed ring while it needs you. */
function Marker({ state }: { state: MarkerState }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const turn = useSharedValue(0);
  useEffect(() => {
    if (state !== 'running') return;
    turn.set(0);
    turn.set(
      withRepeat(withTiming(360, { duration: reduce ? 3000 : 900, easing: Easing.linear }), -1, false),
    );
    return () => cancelAnimation(turn);
  }, [state, reduce, turn]);
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
  const halo =
    state === 'running' ? alpha(c.primary, 0.16) : state === 'asking' ? alpha(c.warning, 0.2) : null;
  return (
    <View aria-hidden style={{ width: RING, height: RING }}>
      {halo && (
        <View
          style={{
            position: 'absolute',
            left: -4,
            top: -4,
            width: RING + 8,
            height: RING + 8,
            borderRadius: 99,
            backgroundColor: halo,
          }}
        />
      )}
      <Ring background={c.background}>
        {state === 'running' && (
          <>
            <Svg width={RING} height={RING} style={{ position: 'absolute' }}>
              <Circle cx={R} cy={R} r={7.25} stroke={alpha(c.primary, 0.25)} strokeWidth={1.5} fill="none" />
              <Circle cx={R} cy={R} r={2.75} fill={c.primary} />
            </Svg>
            <Animated.View style={[{ position: 'absolute', width: RING, height: RING }, spin]}>
              <Svg width={RING} height={RING}>
                <Circle
                  cx={R}
                  cy={R}
                  r={7.25}
                  stroke={c.primary}
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  strokeDasharray="12 34"
                  fill="none"
                />
              </Svg>
            </Animated.View>
          </>
        )}
        {(state === 'done' || state === 'failed') && (
          <View
            style={{
              width: RING,
              height: RING,
              borderRadius: 99,
              borderWidth: 1.5,
              borderColor: state === 'done' ? c.primary : c.destructive,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {state === 'done' ? (
              <Check size={10} color={c.primary} strokeWidth={3.5} />
            ) : (
              <X size={10} color={c.destructive} strokeWidth={3.5} />
            )}
          </View>
        )}
        {state === 'asking' && (
          <Svg width={RING} height={RING}>
            <Circle
              cx={R}
              cy={R}
              r={8}
              stroke={c.warning}
              strokeWidth={1.5}
              strokeDasharray="2.5 2.5"
              fill="none"
            />
            <Circle cx={R} cy={R} r={2.5} fill={c.warning} />
          </Svg>
        )}
      </Ring>
    </View>
  );
}

/** The ring's own disc: hides the line behind it. */
function Ring({ background, children }: { background: string; children: ReactNode }) {
  return (
    <View
      style={{
        width: RING,
        height: RING,
        borderRadius: 99,
        backgroundColor: background,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {children}
    </View>
  );
}

const SHIMMER_MS = 2200;
const SHIMMER_WIDTH = 2.5;

function Letter({
  char,
  index,
  count,
  progress,
  base,
  light,
}: {
  char: string;
  index: number;
  count: number;
  progress: SharedValue<number>;
  base: string;
  light: string;
}) {
  const style = useAnimatedStyle(() => {
    const pos = (1 - progress.get()) * (count + 2 * SHIMMER_WIDTH) - SHIMMER_WIDTH;
    const t = Math.max(0, 1 - Math.abs(index - pos) / SHIMMER_WIDTH);
    return { color: interpolateColor(t, [0, 1], [base, light]) };
  });
  return (
    <Animated.Text style={[{ fontFamily: fonts.medium, fontSize: 13, lineHeight: 18 }, style]}>
      {char}
    </Animated.Text>
  );
}

/** The step's word ("Editing"), a highlight sweeping through it. */
function ShimmerWord({ text }: { text: string }) {
  const { c, dark } = useTheme();
  const reduce = useReducedMotion();
  const progress = useSharedValue(0);
  useEffect(() => {
    if (reduce) return;
    progress.set(withRepeat(withTiming(1, { duration: SHIMMER_MS, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(progress);
  }, [reduce, progress]);
  const light = dark ? '#ffd9bd' : '#f0a77a';
  const letters = [...text];
  return (
    <Animated.View entering={FadeIn.duration(400)} style={{ flexDirection: 'row' }}>
      {letters.map((ch, i) => (
        <Letter
          key={i}
          char={ch}
          index={i}
          count={letters.length}
          progress={progress}
          base={c.primary}
          light={light}
        />
      ))}
    </Animated.View>
  );
}

const IRIS = ['#ff7ad900', '#ff7ad955', '#6ec6ff55', '#7ef0a84d', '#ffe27a48', '#ffe27a00'] as const;

/**
 * Editing and testing shimmer: an iridescent band of light keeps passing over the step (once over
 * the whole run when it finishes).
 */
function IrisSweep({ once = false, onDone }: { once?: boolean; onDone?: () => void }) {
  const reduce = useReducedMotion();
  const [w, setW] = useState(0);
  const x = useSharedValue(0);
  useEffect(() => {
    if (!w || reduce) return;
    x.set(0);
    x.set(
      once
        ? withTiming(1, { duration: 1400, easing: ease.move })
        : withRepeat(withTiming(1, { duration: 2600, easing: ease.move }), -1, false),
    );
    const t = once ? setTimeout(() => onDone?.(), 1500) : undefined;
    return () => {
      cancelAnimation(x);
      clearTimeout(t);
    };
  }, [w, once, reduce, x, onDone]);
  const band = Math.max(80, w * 0.45);
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: -band + x.value * (w + band) }] }));
  if (reduce) return null;
  return (
    <View
      pointerEvents="none"
      onLayout={(e) => setW(e.nativeEvent.layout.width)}
      style={{
        position: 'absolute',
        left: -6,
        right: -6,
        top: -3,
        bottom: -3,
        overflow: 'hidden',
        borderRadius: 12,
      }}
    >
      <Animated.View style={[{ position: 'absolute', top: 0, bottom: 0, width: band }, style]}>
        <LinearGradient colors={IRIS} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }} style={{ flex: 1 }} />
      </Animated.View>
    </View>
  );
}

/** Seconds since `from`, ticking (only this piece re-renders). */
function Ticker({ from }: { from: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{duration(now - Date.parse(from))}</>;
}

function Meta({ row }: { row: SubRow }) {
  const { c } = useTheme();
  if (row.diff)
    return (
      <Text style={[MONO, { flexShrink: 0 }]}>
        <Text style={{ color: c.success }}>+{row.diff.added}</Text>
        <Text style={{ color: c.destructive }}>{` −${row.diff.removed}`}</Text>
      </Text>
    );
  if (!row.meta) return null;
  return <Text style={[MONO, { flexShrink: 0, color: c.mutedForeground }]}>{row.meta}</Text>;
}

/** A line under a step: a hollow dot on the branch, the fact, its detail on the right. */
function SubLine({
  row,
  live,
  animate,
  onLayout,
}: {
  row: SubRow;
  live: boolean;
  animate: boolean;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  const { c } = useTheme();
  const mark = useMark();
  const [open, setOpen] = useState(false);
  const foldable = !!row.output && row.text.split('\n', 4).length > 3;
  const color = row.tone === 'danger' ? c.destructive : row.output ? c.mutedForeground : c.foreground;
  const text = (
    <Text
      selectable={!foldable}
      numberOfLines={row.output ? (open ? 60 : 3) : 1}
      style={[
        row.mono ? MONO : { fontFamily: fonts.regular, fontSize: 13.5, lineHeight: 18 },
        { flex: 1, color },
      ]}
    >
      {mark(row.output && !open ? row.text.slice(0, 600) : row.text)}
    </Text>
  );
  return (
    <Animated.View
      entering={animate ? FadeIn.duration(450).easing(ease.out) : undefined}
      exiting={FadeOut.duration(dur.quick)}
      onLayout={onLayout}
      style={{
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingLeft: SUB_INDENT,
        paddingVertical: 3,
      }}
    >
      {live && (
        <View
          aria-hidden
          style={{
            position: 'absolute',
            left: SUB_X - SUBDOT / 2 - 3,
            top: SUBDOT_TOP - 3,
            width: SUBDOT + 6,
            height: SUBDOT + 6,
            borderRadius: 99,
            backgroundColor: alpha(c.primary, 0.22),
          }}
        />
      )}
      <View
        aria-hidden
        style={{
          position: 'absolute',
          left: SUB_X - SUBDOT / 2,
          top: SUBDOT_TOP,
          width: SUBDOT,
          height: SUBDOT,
          borderRadius: 99,
          borderWidth: 1.5,
          borderColor: c.primary,
          backgroundColor: live ? c.primary : c.background,
        }}
      />
      {row.icon && row.icon !== 'terminal' && (
        <View style={{ paddingTop: 2 }}>
          <Glyph icon={row.icon} size={13} />
        </View>
      )}
      {foldable ? (
        <Press
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={open ? 'Show less output' : 'Show all output'}
          onPress={() => setOpen(!open)}
          scale={0.99}
          dim={false}
          style={{ flex: 1 }}
        >
          {text}
        </Press>
      ) : (
        text
      )}
      <Meta row={row} />
    </Animated.View>
  );
}

interface Geometry {
  /** Ring centre, from the top of the step. */
  ring: number;
  /** Branch dots' centres, from the top of the step (none while folded). */
  dots: number[];
}

/** One step: its ring, title, what it's doing and for how long; its lines fold away (accordion). */
function Step({
  step,
  last,
  animate,
  onGeometry,
}: {
  step: RunStep;
  last: boolean;
  animate: boolean;
  onGeometry: (key: string, g: Geometry) => void;
}) {
  const { c } = useTheme();
  const mark = useMark();
  const { tool, permission } = step;
  const view = useMemo(() => toolView(tool), [tool]);
  const asking = !!permission && !permission.outcome && tool.state === 'running';
  const state: MarkerState = asking ? 'asking' : tool.state;
  const running = tool.state === 'running';
  const [override, setOverride] = useState<boolean | null>(null);
  const open = override ?? (tool.state !== 'done' || last);
  const lines = view.rows.length + (permission ? 1 : 0);

  // Where the ring and the dots are, for the line drawn through the run.
  const header = useRef({ y: 0, h: 0 });
  const sub = useRef(0);
  const rows = useRef<number[]>([]);
  const report = useCallback(() => {
    const ring = header.current.y + header.current.h / 2;
    const dots = open
      ? rows.current.slice(0, lines).map((y) => sub.current + y + SUBDOT_TOP + SUBDOT / 2)
      : [];
    onGeometry(tool.key, { ring, dots: dots.filter((d) => Number.isFinite(d)) });
  }, [open, lines, onGeometry, tool.key]);
  useEffect(report, [report]);

  const label = `${tool.toolName}: ${view.title}. ${asking ? 'Needs your OK' : running ? view.verb : tool.state === 'failed' ? 'Failed' : 'Done'}`;
  return (
    <View testID={`run-step-${tool.state}`}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={lines ? { expanded: open } : undefined}
        disabled={!lines}
        onPress={() => setOverride(!open)}
        scale={0.99}
        dim={false}
        haptic={false}
        onLayout={(e) => {
          header.current = { y: e.nativeEvent.layout.y, h: e.nativeEvent.layout.height };
          report();
        }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingVertical: 6,
          paddingLeft: STEP_INDENT,
        }}
      >
        {running && view.shimmer && <IrisSweep />}
        <View style={{ position: 'absolute', left: MAIN_X - R }}>
          <Marker state={state} />
        </View>
        <Glyph icon={view.icon} />
        <T
          variant={running || asking ? 'smallMedium' : 'small'}
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: running || asking ? c.foreground : alpha(c.foreground, 0.75),
          }}
        >
          {mark(view.title)}
        </T>
        {asking ? (
          <Animated.View entering={FadeIn.duration(400)}>
            <T variant="captionMedium" tone="warning">
              Needs you
            </T>
          </Animated.View>
        ) : running ? (
          <ShimmerWord key={view.verb} text={view.verb} />
        ) : tool.state === 'failed' ? (
          <T variant="captionMedium" tone="danger">
            Failed
          </T>
        ) : null}
        <Text
          style={[
            MONO,
            { width: 46, textAlign: 'right', color: c.mutedForeground, fontVariant: ['tabular-nums'] },
          ]}
        >
          {running ? (
            <Ticker from={tool.at} />
          ) : tool.endedAt ? (
            duration(Date.parse(tool.endedAt) - Date.parse(tool.at))
          ) : (
            ''
          )}
        </Text>
      </Press>
      {open && lines > 0 && (
        <View
          onLayout={(e) => {
            sub.current = e.nativeEvent.layout.y;
            report();
          }}
          style={{ paddingTop: 2, paddingBottom: 6 }}
        >
          {view.rows.map((row, i) => (
            <SubLine
              key={i}
              row={row}
              live={running && !permission && i === view.rows.length - 1}
              animate={animate || override !== null}
              onLayout={(e) => {
                rows.current[i] = e.nativeEvent.layout.y;
                report();
              }}
            />
          ))}
          {permission && (
            <Animated.View
              entering={animate ? FadeIn.duration(450) : undefined}
              onLayout={(e) => {
                rows.current[view.rows.length] = e.nativeEvent.layout.y + 6;
                report();
              }}
              style={{ paddingLeft: SUB_INDENT, paddingVertical: 4 }}
            >
              <View
                aria-hidden
                style={{
                  position: 'absolute',
                  left: SUB_X - SUBDOT / 2,
                  top: SUBDOT_TOP + 6,
                  width: SUBDOT,
                  height: SUBDOT,
                  borderRadius: 99,
                  borderWidth: 1.5,
                  borderColor: asking ? c.warning : c.primary,
                  backgroundColor: c.background,
                }}
              />
              <View
                style={{
                  borderRadius: radius.md,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  backgroundColor: asking ? alpha(c.warning, 0.14) : alpha(c.muted, 0.6),
                }}
              >
                <T variant="smallMedium" style={{ fontSize: 13.5 }}>
                  {asking ? 'Wants your OK to go on' : 'Asked for your OK'}
                </T>
                <T variant="caption" tone="muted" style={{ marginTop: 2 }}>
                  {permission.outcome ??
                    (permission.onPc ? 'Answer it on the PC.' : 'Waiting for a decision…')}
                </T>
              </View>
            </Animated.View>
          )}
        </View>
      )}
    </View>
  );
}

const curve = (x0: number, y0: number, x1: number, y1: number) => {
  const k = (y1 - y0) * 0.55;
  return `M${x0} ${y0} C${x0} ${y0 + k} ${x1} ${y1 - k} ${x1} ${y1}`;
};

/**
 * Consecutive tool calls, drawn as one run of steps (as on the web): a ring per step on a line, the
 * step at work spinning with its verb shimmering; an open step branches out to its lines on a curve.
 * The line is drawn from where the rings and dots are laid out.
 */
export function ToolRun({
  steps,
  joinAbove,
  joinBelow,
}: {
  steps: RunStep[];
  joinAbove: boolean;
  joinBelow: boolean;
}) {
  const { c } = useTheme();
  const live = steps.some((s) => s.tool.state === 'running');
  // Steps that arrive while the chat is open come in softly; the history is just there.
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setAnimate(true), 400);
    return () => clearTimeout(t);
  }, []);
  const [height, setHeight] = useState(0);
  const [tops, setTops] = useState<Record<string, number>>({});
  const [geo, setGeo] = useState<Record<string, Geometry>>({});
  const onGeometry = useCallback((key: string, g: Geometry) => {
    setGeo((prev) => {
      const old = prev[key];
      if (old && old.ring === g.ring && old.dots.join() === g.dots.join()) return prev;
      return { ...prev, [key]: g };
    });
  }, []);

  // Finished while on screen: one sweep of light over the run.
  const wasLive = useRef(live);
  const [finished, setFinished] = useState(false);
  const endSweep = useCallback(() => setFinished(false), []);
  useEffect(() => {
    if (wasLive.current && !live) setFinished(true);
    wasLive.current = live;
  }, [live]);

  const paths = useMemo(() => {
    const out: { d: string; tone: 'on' | 'off' | 'join' }[] = [];
    const placed = steps.map((s) => {
      const g = geo[s.tool.key];
      const top = tops[s.tool.key];
      return g && top !== undefined
        ? { ring: top + g.ring, dots: g.dots.map((d) => top + d), state: s.tool.state }
        : null;
    });
    if (placed.some((p) => !p) || !height) return out;
    placed.forEach((p, i) => {
      const n = placed[i + 1];
      const y = p!.ring;
      if (i === 0 && joinAbove) out.push({ d: `M${MAIN_X} 0 L${MAIN_X} ${y - R - GAP_RING}`, tone: 'join' });
      const done = p!.state !== 'running';
      const end = height + (joinBelow ? ROW_GAP : 0);
      if (p!.dots.length) {
        const first = p!.dots[0]!;
        const lastDot = p!.dots.at(-1)!;
        out.push({ d: curve(MAIN_X, y + R + GAP_RING, SUB_X, first), tone: 'on' });
        if (lastDot > first) out.push({ d: `M${SUB_X} ${first} L${SUB_X} ${lastDot}`, tone: 'on' });
        if (n)
          out.push({ d: curve(SUB_X, lastDot, MAIN_X, n.ring - R - GAP_RING), tone: done ? 'on' : 'off' });
        else if (joinBelow) out.push({ d: curve(SUB_X, lastDot, MAIN_X, end), tone: 'join' });
      } else if (n) {
        out.push({
          d: `M${MAIN_X} ${y + R + GAP_RING} L${MAIN_X} ${n.ring - R - GAP_RING}`,
          tone: done ? 'on' : 'off',
        });
      } else if (joinBelow) {
        out.push({ d: `M${MAIN_X} ${y + R + GAP_RING} L${MAIN_X} ${end}`, tone: 'join' });
      }
    });
    return out;
  }, [steps, geo, tops, height, joinAbove, joinBelow]);

  const stroke = { on: c.primary, off: alpha(c.mutedForeground, 0.3), join: c.border };
  return (
    <View testID="tool-run" onLayout={(e) => setHeight(e.nativeEvent.layout.height)}>
      {height > 0 && (
        <Svg
          pointerEvents="none"
          width={SUB_X + 8}
          height={height + (joinBelow ? ROW_GAP : 0)}
          style={{ position: 'absolute', left: 0, top: 0 }}
        >
          {paths.map((p, i) => (
            <Path
              key={i}
              d={p.d}
              fill="none"
              stroke={stroke[p.tone]}
              strokeWidth={p.tone === 'join' ? 1 : 1.5}
              strokeLinecap="round"
            />
          ))}
        </Svg>
      )}
      {finished && <IrisSweep once onDone={endSweep} />}
      {steps.map((s, i) => (
        <View
          key={s.tool.key}
          onLayout={(e) => {
            const y = e.nativeEvent.layout.y;
            setTops((prev) => (prev[s.tool.key] === y ? prev : { ...prev, [s.tool.key]: y }));
          }}
        >
          <Step step={s} last={i === steps.length - 1} animate={animate} onGeometry={onGeometry} />
        </View>
      ))}
    </View>
  );
}
