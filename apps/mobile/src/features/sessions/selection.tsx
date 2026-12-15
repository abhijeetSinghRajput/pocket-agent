import { END_TEXT } from '@pocket-agent/core';
import type { AgentSessionDto } from '@pocket-agent/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, Check, CheckCheck, Pin, PinOff, Power, X } from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { end, organize, plan, type Failed } from '@/features/sessions/chat-actions';
import { dur, ease } from '@/lib/motion';
import { alpha, useTheme } from '@/lib/theme';
import { buzz, Button, IconButton, thud } from '@/ui/core';
import { Count, Notice } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';
import { useToast } from '@/ui/toast';

const SIZE = 48;

/**
 * A chat's avatar that turns over to a tick when the chat is selected, like Gmail's: the avatar
 * spins away edge-on and the filled tick comes round from behind. With reduced motion the two
 * simply cross-fade.
 */
export function SelectMark({ selected, children }: { selected: boolean; children: ReactNode }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const turn = useSharedValue(selected ? 1 : 0);
  useEffect(() => {
    turn.set(
      withTiming(
        selected ? 1 : 0,
        reduce ? { duration: dur.quick, easing: ease.out } : { duration: dur.enter, easing: ease.move },
      ),
    );
  }, [selected, reduce, turn]);

  // The front shows until the turn is half way (edge-on), then the back takes over.
  const front = useAnimatedStyle(() => {
    const t = turn.get();
    if (reduce) return { opacity: 1 - t, transform: [{ perspective: 600 }, { rotateY: '0deg' }] };
    return {
      opacity: t < 0.5 ? 1 : 0,
      transform: [{ perspective: 600 }, { rotateY: `${t * 180}deg` }],
    };
  }, [reduce]);
  const back = useAnimatedStyle(() => {
    const t = turn.get();
    if (reduce) return { opacity: t, transform: [{ perspective: 600 }, { rotateY: '0deg' }] };
    return {
      opacity: t < 0.5 ? 0 : 1,
      transform: [{ perspective: 600 }, { rotateY: `${(t - 1) * 180}deg` }],
    };
  }, [reduce]);
  // The tick itself settles in a touch after the circle lands, so the eye catches it.
  const tick = useAnimatedStyle(() => {
    const t = turn.get();
    return { transform: [{ scale: reduce ? 1 : 0.6 + 0.4 * Math.max(0, (t - 0.5) * 2) }] };
  }, [reduce]);

  return (
    <View style={{ width: SIZE, height: SIZE }}>
      <Animated.View style={[{ position: 'absolute', inset: 0, backfaceVisibility: 'hidden' }, front]}>
        {children}
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          {
            position: 'absolute',
            inset: 0,
            borderRadius: SIZE / 2,
            backgroundColor: c.primary,
            alignItems: 'center',
            justifyContent: 'center',
            backfaceVisibility: 'hidden',
          },
          back,
        ]}
      >
        <Animated.View style={tick}>
          <Check size={24} color={c.primaryForeground} strokeWidth={2.8} />
        </Animated.View>
      </Animated.View>
    </View>
  );
}

/** A selected row's tint, under its content: eases in and out instead of switching. */
export function SelectedTint({ selected }: { selected: boolean }) {
  const { c } = useTheme();
  const on = useSharedValue(selected ? 1 : 0);
  useEffect(() => {
    on.set(withTiming(selected ? 1 : 0, { duration: dur.quick, easing: ease.out }));
  }, [selected, on]);
  const style = useAnimatedStyle(() => ({ opacity: on.get() }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[{ position: 'absolute', inset: 0, backgroundColor: alpha(c.primary, 0.12) }, style]}
    />
  );
}

/** Says how an action went: nothing more when all worked, a toast naming what did not. */
function useReport() {
  const toast = useToast();
  return (failed: readonly Failed[], of: number, what: string) => {
    buzz(!failed.length);
    if (!failed.length) return;
    toast({
      key: 'chats-selection',
      tone: 'danger',
      title: failed.length === of ? `Couldn’t ${what}` : `${failed.length} of ${of} chats not changed`,
      body: failed[0]!.error,
    });
  };
}

/**
 * The header while chats are selected, in place of the title: close and the count on the left, what
 * can be done to them on the right. Each action applies the single chat's rule to every selected
 * one (see `plan`); a chat it failed for stays selected, the rest let go.
 */
export function SelectionBar({
  chats,
  all,
  onSelectAll,
  onClear,
  onSettled,
  onEnd,
}: {
  chats: readonly AgentSessionDto[];
  /** Every chat in the list is already selected. */
  all: boolean;
  onSelectAll: () => void;
  onClear: () => void;
  /** An action finished: keep selected only the chats it failed for. */
  onSettled: (failed: readonly string[]) => void;
  /** Ask before ending the selected chats that can be ended. */
  onEnd: () => void;
}) {
  const client = useQueryClient();
  const report = useReport();
  const [busy, setBusy] = useState(false);
  const p = plan(chats);
  const n = chats.length;

  async function change(ids: readonly string[], to: { pinned?: boolean; archived?: boolean }, what: string) {
    setBusy(true);
    thud();
    try {
      const failed = await organize(ids, to);
      report(failed, ids.length, what);
      onSettled(failed.map((f) => f.id));
    } finally {
      setBusy(false);
      // After letting go of the selection, so a chat that leaves the list does not count as missing.
      void client.invalidateQueries({ queryKey: ['sessions'] });
    }
  }

  return (
    <View testID="selection-bar" style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <View style={{ marginLeft: -10 }}>
        <IconButton
          icon={X}
          label="Clear selection"
          tone="default"
          size={44}
          onPress={onClear}
          testID="selection-clear"
        />
      </View>
      <View
        accessible
        accessibilityLabel={`${n} selected`}
        accessibilityLiveRegion="polite"
        style={{ flex: 1, paddingLeft: 6 }}
      >
        <Count value={n} />
      </View>
      {!all && (
        <IconButton
          icon={CheckCheck}
          label="Select all"
          tone="default"
          size={44}
          onPress={onSelectAll}
          testID="selection-all"
        />
      )}
      {p.pin && (
        <IconButton
          icon={p.pin.pinned ? Pin : PinOff}
          label={p.pin.pinned ? 'Pin to top' : 'Unpin'}
          tone="default"
          size={44}
          disabled={busy}
          onPress={() => void change(p.pin!.ids, { pinned: p.pin!.pinned }, p.pin!.pinned ? 'pin' : 'unpin')}
          testID={p.pin.pinned ? 'chat-pin' : 'chat-unpin'}
        />
      )}
      <IconButton
        icon={p.archive.archived ? Archive : ArchiveRestore}
        label={p.archive.archived ? 'Archive' : 'Unarchive'}
        tone="default"
        size={44}
        disabled={busy}
        onPress={() =>
          void change(
            p.archive.ids,
            { archived: p.archive.archived },
            p.archive.archived ? 'archive' : 'unarchive',
          )
        }
        testID={p.archive.archived ? 'chat-archive' : 'chat-unarchive'}
      />
      <IconButton
        icon={Power}
        label={p.end.length ? 'End session' : 'End session, none selected is running'}
        tone="danger"
        size={44}
        disabled={busy || !p.end.length}
        onPress={onEnd}
        testID="end-session"
      />
    </View>
  );
}

/**
 * Asks once before ending the selected chats, as the chat's End session does for one. Those that
 * cannot be ended (already over) are left out and said so. A failure keeps the sheet open, naming
 * the chats it failed for; they stay selected, to try again.
 */
export function EndSheet({
  open,
  chats,
  selected,
  onClose,
  onSettled,
}: {
  open: boolean;
  /** The selected chats that can be ended. */
  chats: readonly AgentSessionDto[];
  /** How many chats are selected in all. */
  selected: number;
  onClose: () => void;
  onSettled: (failed: readonly string[]) => void;
}) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<readonly Failed[]>([]);
  // What it was opened for, kept while it slides away (the selection is let go of by then).
  const [kept, setKept] = useState({ chats, selected });
  if (open && (kept.chats !== chats || kept.selected !== selected)) setKept({ chats, selected });
  const n = kept.chats.length;
  const skipped = kept.selected - n;
  // Both kinds of session say what ending does in their own words; a mix gets the gist.
  const what =
    n && kept.chats.every((s) => s.mode === kept.chats[0]!.mode)
      ? END_TEXT(kept.chats[0]!)
      : 'Each one stops on your PC, whatever it is doing.';
  const description =
    skipped > 0
      ? `${what} ${skipped === 1 ? 'The other selected chat has' : `The other ${skipped} selected chats have`} already ended and stay as they are.`
      : what;

  function close() {
    setErrors([]);
    onClose();
  }

  async function run() {
    setBusy(true);
    setErrors([]);
    thud();
    try {
      const failed = await end(kept.chats);
      // Failures are named in the sheet, which stays open: no toast on top of it.
      buzz(!failed.length);
      setErrors(failed);
      if (!failed.length) onClose();
      onSettled(failed.map((f) => f.id));
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: ['sessions'] });
    }
  }

  return (
    <Sheet
      open={open}
      onClose={close}
      dismissable={!busy}
      title={n === 1 ? 'End this session?' : `End ${n} sessions?`}
      description={description}
    >
      <View style={{ gap: 12 }}>
        {errors.map((e) => (
          <Notice key={e.id}>
            {`${kept.chats.find((s) => s.id === e.id)?.projectName ?? 'A chat'}: ${e.error}`}
          </Notice>
        ))}
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
          <Button label="Cancel" variant="outline" onPress={close} disabled={busy} />
          <Button
            label={busy ? 'Ending…' : n === 1 ? 'End session' : `End ${n} sessions`}
            variant="destructive"
            loading={busy}
            disabled={!n}
            onPress={() => void run()}
            testID="confirm-end-sessions"
          />
        </View>
      </View>
    </Sheet>
  );
}
