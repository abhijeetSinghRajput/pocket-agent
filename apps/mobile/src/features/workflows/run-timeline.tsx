import { RUN_ISSUE_TEXT, runInProgress, runStatusText, timeAgo } from '@pocket-agent/core';
import { useEffect, useState } from 'react';
import { type LayoutChangeEvent, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { timing } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { Dot, Spinner, T, toneColor, type Tone } from '@/ui/core';
import { runTone } from './parts';

const NODE = 14;
const RING = 2;

const sentenceCase = (s: string) => s.replace(/^./, (x) => x.toUpperCase());

/** The clock, a minute at a time: enough for "in 22 hours" and the marker between the runs. */
function useMinute() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** How far now is between the last run and the next, 0..1; null when there is no next run. */
export function runProgress(last: string | null, next: string | null, now: number): number | null {
  if (!next) return null;
  const end = Date.parse(next);
  const start = last ? Date.parse(last) : NaN;
  if (!Number.isFinite(end)) return null;
  if (!Number.isFinite(start) || end <= start) return now >= end ? 1 : 0;
  return Math.min(1, Math.max(0, (now - start) / (end - start)));
}

function Ring({ color, fill }: { color: string; fill: string }) {
  return (
    <View
      style={{
        width: NODE,
        height: NODE,
        borderRadius: NODE / 2,
        borderWidth: RING,
        borderColor: color,
        backgroundColor: fill,
      }}
    />
  );
}

/**
 * A workflow's runs as a line: the last run (a dot in its status colour, a spinner while it runs) on
 * the left, the next one (a ring) on the right, and a ring for now between them, the line filled up
 * to it. A run that finished with refused actions shows as done, with problems.
 */
export function RunTimeline({
  lastRunStatus,
  lastRunAt,
  nextRunAt,
  enabled,
  online,
  issue,
}: {
  lastRunStatus: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  enabled: boolean;
  online: boolean;
  /** The last run finished but some of its actions were refused. */
  issue?: string | null | undefined;
}) {
  const { c } = useTheme();
  const now = useMinute();
  const [width, setWidth] = useState(0);
  const next = enabled ? nextRunAt : null;
  const progress = runProgress(lastRunAt, next, now);
  const going = runInProgress(lastRunStatus);
  const problem = !!issue && lastRunStatus === 'succeeded';
  const tone: Tone = problem ? 'warning' : lastRunStatus ? runTone(lastRunStatus) : 'muted';
  const runColor = toneColor(c, tone);
  // Live only while the PC is online; offline it is what the PC last said, so no spinner.
  const spinning = going && online;

  // The inner line runs between the two end nodes' centres; the marker stays clear of both nodes.
  const inner = Math.max(0, width - NODE);
  const gap = NODE + 2;
  const x =
    progress === null
      ? 0
      : inner > gap * 2
        ? Math.min(inner - gap, Math.max(gap, progress * inner))
        : inner / 2;

  // Arrives where it is (history is simply there); moves when a run lands or the clock ticks.
  const pos = useSharedValue(-1);
  useEffect(() => {
    if (!inner) return;
    pos.set(pos.get() < 0 ? x : timing.move(x));
  }, [x, inner, pos]);
  const marker = useAnimatedStyle(() => ({ transform: [{ translateX: Math.max(0, pos.value) }] }));
  // The filled part is the whole line scaled from its left end (transform only, on the UI thread).
  const fill = useAnimatedStyle(() => ({
    transform: [{ scaleX: inner ? Math.max(0, pos.value) / inner : 0 }],
  }));

  const lastLabel = problem
    ? RUN_ISSUE_TEXT
    : lastRunStatus
      ? runStatusText(lastRunStatus, online)
      : 'Not run yet';
  const lastWhen = lastRunAt ? (going ? 'started ' : '') + timeAgo(lastRunAt, now) : '—';
  const nextWhen = !enabled ? 'Turned off' : nextRunAt ? timeAgo(nextRunAt, now) : 'Not scheduled';

  return (
    <View
      accessible
      accessibilityLabel={`Last run: ${lastLabel}${lastRunAt ? `, ${lastWhen}` : ''}. Next run: ${nextWhen}.`}
      testID="workflow-run-timeline"
      style={{ gap: 10 }}
    >
      <View
        style={{ height: NODE, justifyContent: 'center' }}
        onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      >
        <View
          style={{
            position: 'absolute',
            left: NODE / 2,
            right: NODE / 2,
            height: 2,
            borderRadius: 1,
            backgroundColor: c.border,
          }}
        />
        {progress !== null && (
          <Animated.View
            style={[
              {
                position: 'absolute',
                left: NODE / 2,
                width: inner,
                height: 2,
                backgroundColor: runColor,
                transformOrigin: 'left',
              },
              fill,
            ]}
          />
        )}
        <View style={{ position: 'absolute', left: 0 }}>
          {spinning ? (
            <View
              testID="workflow-run-spinner"
              style={{ width: NODE, height: NODE, alignItems: 'center', justifyContent: 'center' }}
            >
              <View style={{ transform: [{ scale: 0.75 }] }}>
                <Spinner tone={tone} />
              </View>
            </View>
          ) : lastRunStatus ? (
            <Dot color={runColor} size={NODE} />
          ) : (
            <Ring color={c.mutedForeground} fill={c.card} />
          )}
        </View>
        <View style={{ position: 'absolute', right: 0 }}>
          <Ring color={c.mutedForeground} fill={c.card} />
        </View>
        {progress !== null && width > 0 && (
          <Animated.View style={[{ position: 'absolute', left: 0 }, marker]}>
            <Ring color={c.warning} fill={c.card} />
          </Animated.View>
        )}
      </View>
      <View style={{ flexDirection: 'row', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T variant="smallMedium" tone={lastRunStatus ? tone : 'muted'} numberOfLines={1}>
            {lastLabel}
          </T>
          <T variant="small" tone="muted" numberOfLines={1}>
            {sentenceCase(lastWhen)}
          </T>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2, alignItems: 'flex-end' }}>
          <T variant="smallMedium" tone={next ? 'default' : 'muted'} numberOfLines={1}>
            Next run
          </T>
          <T variant="small" tone="muted" numberOfLines={1} style={{ textAlign: 'right' }}>
            {nextWhen}
          </T>
        </View>
      </View>
    </View>
  );
}
