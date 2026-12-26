import type { ShellInfo, ShellOwner } from '@pocket-agent/protocol';
import * as Clipboard from 'expo-clipboard';
import { ArrowDown, Check, ChevronRight, Copy, Square, SquareTerminal } from 'lucide-react-native';
import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { ScrollView, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { cleanTerminal, elapsed } from '@pocket-agent/core';
import { stopShell, useShellOutput, useShells } from '@/lib/shells';
import { ease, enter } from '@/lib/motion';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Button, IconButton, Press, T, tap } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { RunningTerminal } from '@/ui/running-terminal';
import { Sheet } from '@/ui/sheet';
import { SHIMMER_WIDTH, ShimmerLetter } from '@/ui/shimmer-letter';

/**
 * Live shells in a chat: a "2 shells running" chip above the message box; tapped, a sheet with the shell's
 * output as it is written (a list first when there are several), a running timer and Stop.
 */

/** A terminal is one dark surface in both themes. */
const TERM = { bg: '#111214', text: '#e6e6e8', muted: '#8b8c92' };
/** Shown at most (the newest part): a single long Text gets slow beyond this. */
const SHOW = 40_000;

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Pulse({ color }: { color: string }) {
  const o = useSharedValue(1);
  useEffect(() => {
    o.set(withRepeat(withTiming(0.3, { duration: 800, easing: ease.move }), -1, true));
  }, [o]);
  const style = useAnimatedStyle(() => ({ opacity: o.value }));
  return <Animated.View style={[{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }, style]} />;
}

/** "2 shells running" with a soft highlight sweeping through it; plain text with reduced motion. */
function ShellRunningLabel({ text }: { text: string }) {
  const { c, dark } = useTheme();
  const reduce = useReducedMotion();
  const progress = useSharedValue(0);
  const letters = [...text];
  const count = letters.length;
  const position = useDerivedValue(() =>
    interpolate(
      progress.get(),
      [0, 0.07, 0.18, 1],
      [-SHIMMER_WIDTH, -SHIMMER_WIDTH, count + SHIMMER_WIDTH, count + SHIMMER_WIDTH],
    ),
  );

  useEffect(() => {
    if (reduce) return;
    progress.set(withRepeat(withTiming(1, { duration: 3000, easing: Easing.linear }), -1));
    return () => cancelAnimation(progress);
  }, [progress, reduce]);

  if (reduce)
    return (
      <T variant="smallMedium" tone="muted">
        {text}
      </T>
    );
  // The chip's button already announces the label: the animated letters are decoration only.
  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: 'row' }}>
      {letters.map((char, index) => (
        <ShimmerLetter
          key={index}
          char={char}
          index={index}
          position={position}
          base={c.mutedForeground}
          light={dark ? '#ffffff' : c.foreground}
        />
      ))}
    </View>
  );
}

function statusLine(s: ShellInfo, now: number): string {
  const started = Date.parse(s.startedAt);
  if (s.status === 'running') return `Running · ${elapsed(now - started)}`;
  const took = s.endedAt ? ` · ${elapsed(Date.parse(s.endedAt) - started)}` : '';
  if (s.status === 'stopped') return `Stopped${took}`;
  if (s.status === 'lost') return `No longer updating${took}`;
  return `${s.exitCode === null ? 'Finished' : s.exitCode === 0 ? 'Done' : `Exited ${s.exitCode}`}${took}`;
}

/**
 * The header's "working under the hood" sign: a green pulse while the chat has a running shell (a
 * background command, a test suite) and the agent itself waits, so a quiet chat never looks idle
 * while the PC is busy for it. Nothing otherwise.
 */
export function RunningShellsDot({ deviceId, owner }: { deviceId: string; owner: ShellOwner }) {
  const { c } = useTheme();
  const { shells } = useShells(deviceId, owner);
  const running = shells.filter((s) => s.status === 'running').length;
  if (!running) return null;
  return (
    <View
      accessibilityLabel={`${running} ${running === 1 ? 'command' : 'commands'} running on the PC`}
      testID="shells-dot"
    >
      <Pulse color={c.success} />
    </View>
  );
}

/** The chip above the message box; renders only while the chat has a running shell. */
export function ShellsChip({ deviceId, owner }: { deviceId: string; owner: ShellOwner }) {
  const { shells } = useShells(deviceId, owner);
  const running = shells.filter((s) => s.status === 'running');
  if (!running.length) return null;
  return <RunningShells deviceId={deviceId} owner={owner} shells={running} />;
}

function RunningShells({
  deviceId,
  shells,
  owner,
}: {
  deviceId: string;
  shells: ShellInfo[];
  owner: ShellOwner;
}) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = shells.find((s) => s.shellId === picked);
  const label = `${shells.length} ${shells.length === 1 ? 'shell' : 'shells'} running`;
  return (
    <>
      <Animated.View entering={enter.fade} style={{ flexDirection: 'row', marginBottom: 8, marginLeft: 4 }}>
        <Press
          accessibilityRole="button"
          accessibilityLabel={`${label}. Show live output`}
          onPress={() => {
            setPicked(shells.length === 1 ? shells[0]!.shellId : null);
            setOpen(true);
          }}
          scale={0.96}
          testID="shells-chip"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 12,
            height: 34,
            borderRadius: radius.full,
            backgroundColor: c.chatCard,
            borderWidth: 1,
            borderColor: c.border,
          }}
        >
          <RunningTerminal size={15} color={c.success} />
          <ShellRunningLabel text={label} />
        </Press>
      </Animated.View>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        onBack={() => {
          if (selected && shells.length > 1) {
            setPicked(null);
            return true;
          }
          return false;
        }}
      >
        {selected ? (
          <ShellView
            key={selected.shellId}
            deviceId={deviceId}
            shellId={selected.shellId}
            owner={owner}
            initial={selected}
          />
        ) : (
          <ShellList shells={shells} onPick={setPicked} />
        )}
      </Sheet>
    </>
  );
}

function ShellList({ shells, onPick }: { shells: ShellInfo[]; onPick: (id: string) => void }) {
  const { c } = useTheme();
  const now = useNow(true);
  return (
    <View style={{ gap: 4, paddingBottom: 4 }}>
      <T variant="heading" style={{ marginBottom: 8 }}>
        Shells
      </T>
      {shells.map((s, i) => (
        <Animated.View key={s.shellId} entering={enter.rise(i)}>
          <Press
            accessibilityRole="button"
            accessibilityLabel={`${s.command}, ${statusLine(s, now)}`}
            onPress={() => onPick(s.shellId)}
            scale={0.985}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 }}
          >
            <View style={{ width: 20, alignItems: 'center' }}>
              <Pulse color={c.success} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="body" numberOfLines={1} style={{ fontFamily: fonts.mono }}>
                {s.command}
              </T>
              <T variant="caption" tone="muted">
                {statusLine(s, now)}
              </T>
            </View>
            <ChevronRight size={18} color={c.mutedForeground} />
          </Press>
        </Animated.View>
      ))}
    </View>
  );
}

function ShellView({
  deviceId,
  shellId,
  owner,
  initial,
}: {
  deviceId: string;
  shellId: string;
  owner: ShellOwner;
  initial: ShellInfo | null;
}) {
  const { c } = useTheme();
  const { height } = useWindowDimensions();
  const view = useShellOutput(deviceId, shellId, owner);
  const info = (view.status === 'ready' ? view.info : null) ?? initial;
  const now = useNow(info?.status === 'running');
  const [atEnd, setAtEnd] = useState(true);
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const atEndRef = useRef(true);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const raw = view.status === 'ready' ? view.text : '';
  const text = useMemo(() => {
    const clean = cleanTerminal(raw);
    return clean.length > SHOW ? clean.slice(-SHOW) : clean;
  }, [raw]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(t);
  }, [confirm]);

  const stop = async () => {
    if (!confirm) {
      tap();
      setConfirm(true);
      return;
    }
    setConfirm(false);
    setStopping(true);
    setStopError(null);
    try {
      await stopShell(deviceId, shellId, owner);
    } catch (err) {
      setStopError((err as Error).message);
    } finally {
      setStopping(false);
    }
  };

  return (
    <View style={{ gap: 12, paddingBottom: 4 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <SquareTerminal size={18} color={c.mutedForeground} />
        <T variant="bodyMedium" numberOfLines={1} style={{ flex: 1, fontFamily: fonts.mono }}>
          {info?.command ?? 'Shell'}
        </T>
        <IconButton
          icon={copied ? Check : Copy}
          label="Copy output"
          size={36}
          onPress={() => {
            void Clipboard.setStringAsync(cleanTerminal(raw)).then(() => {
              tap();
              setCopied(true);
            });
          }}
        />
      </View>

      <View
        style={{
          height: Math.round(height * 0.55),
          borderRadius: radius.lg,
          backgroundColor: TERM.bg,
          overflow: 'hidden',
        }}
      >
        {view.status === 'loading' ? (
          <View style={{ padding: 14, gap: 8 }}>
            <Skeleton height={12} />
            <Skeleton height={12} />
            <Skeleton height={12} />
          </View>
        ) : view.status === 'error' ? (
          <View style={{ padding: 14 }}>
            <Notice>{view.error}</Notice>
          </View>
        ) : !text ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 6, padding: 20 }}>
            <SquareTerminal size={26} color={TERM.muted} />
            <Text style={{ color: TERM.text, fontFamily: fonts.mono, fontSize: 13 }}>No output yet</Text>
            <Text style={{ color: TERM.muted, fontSize: 12, textAlign: 'center' }}>
              It shows here as the command writes it.
            </Text>
          </View>
        ) : (
          <ScrollView
            ref={scroller}
            contentContainerStyle={{ padding: 12 }}
            showsVerticalScrollIndicator
            overScrollMode="never"
            scrollEventThrottle={32}
            onScroll={(e) => {
              const { contentSize, layoutMeasurement, contentOffset } = e.nativeEvent;
              const end = contentSize.height - layoutMeasurement.height - contentOffset.y < 24;
              atEndRef.current = end;
              if (end !== atEnd) setAtEnd(end);
            }}
            // New output keeps it at the bottom while the reader is there (like a terminal).
            onContentSizeChange={() => {
              if (atEndRef.current) scroller.current?.scrollToEnd({ animated: false });
            }}
          >
            <Text
              selectable
              style={{ color: TERM.text, fontFamily: fonts.mono, fontSize: 12, lineHeight: 17 }}
            >
              {text}
            </Text>
          </ScrollView>
        )}
        {!atEnd && !!text && (
          <Animated.View entering={enter.fade} style={{ position: 'absolute', right: 10, bottom: 10 }}>
            <Press
              accessibilityRole="button"
              accessibilityLabel="Jump to the latest output"
              onPress={() => {
                atEndRef.current = true;
                scroller.current?.scrollToEnd({ animated: true });
              }}
              scale={0.92}
              style={{
                width: 38,
                height: 38,
                borderRadius: 19,
                backgroundColor: '#2a2b2f',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <ArrowDown size={18} color={TERM.text} />
            </Press>
          </Animated.View>
        )}
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40 }}>
        {info?.status === 'running' && <Pulse color={c.success} />}
        <T variant="small" tone="muted" style={{ flex: 1 }} accessibilityLiveRegion="polite">
          {info ? statusLine(info, now) : ''}
        </T>
        {info?.status === 'running' && info.canStop && (
          <Button
            label={confirm ? 'Tap to stop' : 'Stop'}
            icon={Square}
            variant="destructive"
            size="sm"
            loading={stopping}
            onPress={() => void stop()}
            testID="shell-stop"
          />
        )}
      </View>
      {info?.status === 'running' && !info.canStop && (
        <T variant="caption" tone="muted">
          This one can only be stopped from the chat: ask the agent to stop it.
        </T>
      )}
      {stopError && <Notice>{stopError}</Notice>}
    </View>
  );
}
