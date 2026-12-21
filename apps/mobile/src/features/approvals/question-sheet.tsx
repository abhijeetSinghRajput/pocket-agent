import { agentName, type AskedQuestion } from '@pocket-agent/core';
import type { ApprovalDto } from '@pocket-agent/protocol';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  MessageCircleQuestionMark,
  Send,
} from 'lucide-react-native';
import { useEffect, useRef, useState, type ComponentRef, type ReactElement, type ReactNode } from 'react';
import { Keyboard, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { dur, ease, enter, exit, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { buzz, CountBubble, Divider, Press, T, tap } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Linked } from '@/ui/linked-text';
import { Pip } from '@/ui/pip';
import {
  clearQuestionDraft,
  loadQuestionDraft,
  questionDraftNow,
  saveQuestionDraft,
} from '@/lib/question-drafts';
import { rememberAnswers } from './answered';
import { AnswerButtons, BigButton, CountdownInline, OptionMark, SentNote, sheetIn } from './parts';
import {
  answerText,
  NO_PICK,
  sendDecision,
  sentText,
  SKIP_MESSAGE,
  useCountdown,
  type Decision,
  type Pick,
} from './shared';

/** "Other" is a choice of its own in the list; it never reaches Claude as a label. */
const OTHER = '\u0000other';

function Option({
  selected,
  multi,
  title,
  hint,
  disabled,
  onSelect,
  children,
}: {
  selected: boolean;
  multi: boolean;
  title: string;
  hint?: string;
  disabled: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  const { c } = useTheme();
  // The chosen row tints in rather than switching on.
  const tint = useAnimatedStyle(() => ({
    backgroundColor: withTiming(selected ? alpha(c.primary, 0.1) : alpha(c.primary, 0), {
      duration: dur.quick,
      easing: ease.out,
    }),
  }));
  return (
    <Animated.View style={tint}>
      <Press
        accessibilityRole={multi ? 'checkbox' : 'radio'}
        accessibilityState={{ checked: selected, disabled }}
        accessibilityLabel={title}
        disabled={disabled}
        onPress={onSelect}
        scale={0.99}
        dim={false}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: 14,
          minHeight: 52,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="subheading" style={{ fontSize: 15, lineHeight: 21 }}>
            {title}
          </T>
          {hint ? (
            <T variant="small" tone="muted" style={{ fontSize: 13, lineHeight: 18, marginTop: 2 }}>
              {hint}
            </T>
          ) : null}
        </View>
        <OptionMark on={selected} multi={multi} size={24} />
      </Press>
      {children}
    </Animated.View>
  );
}

/** Wraps the questions in the swipe gesture only when there is a page to swipe to. */
function Pager({ swipe, children }: { swipe: ReturnType<typeof usePanGesture> | null; children: ReactNode }) {
  return swipe ? (
    <GestureDetector gesture={swipe}>{children as ReactElement}</GestureDetector>
  ) : (
    <>{children}</>
  );
}

/**
 * Your own answer. It keeps what you type itself (the sheet redraws every second for its timer,
 * which must never touch a field being typed in) and takes focus once it is on screen.
 */
function OtherInput({
  initial,
  disabled,
  onText,
}: {
  initial: string;
  disabled: boolean;
  onText: (text: string) => void;
}) {
  const { c } = useTheme();
  const [text, setText] = useState(initial);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    const t = setTimeout(() => field.current?.focus(), 250);
    return () => clearTimeout(t);
  }, []);
  return (
    <TextInput
      ref={field}
      accessibilityLabel="Your own answer"
      testID="other-answer"
      maxLength={300}
      value={text}
      editable={!disabled}
      onChangeText={(next) => {
        setText(next);
        onText(next);
      }}
      placeholder="Your answer"
      placeholderTextColor={c.mutedForeground}
      selectionColor={c.primary}
      style={{
        height: 46,
        borderRadius: radius.lg,
        borderWidth: StyleSheet.hairlineWidth * 2,
        borderColor: c.input,
        backgroundColor: c.background,
        paddingHorizontal: 12,
        paddingVertical: 0,
        fontFamily: fonts.regular,
        fontSize: 16,
        color: c.foreground,
      }}
    />
  );
}

function QuestionBlock({
  q,
  pick,
  onPick,
  disabled,
  timer,
  onChosen,
}: {
  q: AskedQuestion;
  pick: Pick;
  onPick: (p: Pick) => void;
  disabled: boolean;
  timer?: ReactNode;
  /** A single choice was ticked (not "Other", which still needs typing): the pager moves on. */
  onChosen?: () => void;
}) {
  const { c, dark } = useTheme();
  const otherOn = pick.labels.includes(OTHER);
  const choose = (label: string) => {
    if (q.multiSelect) {
      const on = pick.labels.includes(label);
      onPick({ ...pick, labels: on ? pick.labels.filter((l) => l !== label) : [...pick.labels, label] });
    } else {
      onPick({ labels: [label], other: label === OTHER ? pick.other : '' });
      if (label !== OTHER) onChosen?.();
    }
  };
  return (
    <View accessibilityLabel={q.question} style={{ minWidth: 0 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        {/* Pip tilts its head: it needs a decision from you. Pulled up only 3 px: any more and the
            sheet's scroll area cuts off the top of its body. */}
        <View style={{ marginVertical: -3, marginLeft: -6, marginRight: -8 }}>
          <Pip size={32} face="curious" />
        </View>
        <T
          variant="overline"
          tone="primary"
          numberOfLines={1}
          style={{ flex: 1, fontSize: 11.5, letterSpacing: 0.8, textTransform: 'uppercase' }}
        >
          {q.header || 'Claude is asking'}
        </T>
        {timer}
      </View>
      {/* Body-sized, not a heading: a long question still leaves the options in view. */}
      <T variant="subheading" style={{ marginTop: 6, fontSize: 16, lineHeight: 22 }}>
        <Linked text={q.question} />
      </T>
      {q.multiSelect && (
        <T variant="small" tone="muted" style={{ marginTop: 2 }}>
          Pick any
        </T>
      )}
      <View
        accessibilityRole={q.multiSelect ? 'none' : 'radiogroup'}
        accessibilityLabel={q.question}
        style={{
          marginTop: 12,
          borderRadius: radius.xl,
          borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
          borderColor: c.border,
          backgroundColor: c.card,
          overflow: 'hidden',
        }}
      >
        {q.options.map((o) => (
          <View key={o.label}>
            <Option
              selected={pick.labels.includes(o.label)}
              multi={q.multiSelect}
              title={o.label}
              hint={o.description || undefined}
              disabled={disabled}
              onSelect={() => choose(o.label)}
            />
            <Divider />
          </View>
        ))}
        <Option
          selected={otherOn}
          multi={q.multiSelect}
          title="Other"
          hint="Type your own answer"
          disabled={disabled}
          onSelect={() => choose(OTHER)}
        >
          {otherOn && (
            <Animated.View
              entering={enter.fade}
              exiting={exit.fade}
              style={{ paddingHorizontal: 16, paddingBottom: 14 }}
            >
              <OtherInput
                initial={pick.other}
                disabled={disabled}
                onText={(text) => onPick({ ...pick, other: text })}
              />
            </Animated.View>
          )}
        </Option>
      </View>
    </View>
  );
}

/**
 * Claude's question, docked at the bottom of the chat in place of the message box: pick an
 * option (or type your own), then send. Skip lets Claude carry on without an answer.
 */
export function QuestionSheet({
  approval,
  questions,
  onDone,
  bare,
  footer,
  onCollapse,
}: {
  approval: ApprovalDto;
  questions: AskedQuestion[];
  onDone: () => void;
  /**
   * Inside the pop-up sheet (outside the chat): no frame of its own, the pop-up's is used, so the
   * question looks the same wherever it is asked.
   */
  bare?: boolean;
  /** Under the buttons (the pop-up's Later / Open chat). */
  footer?: ReactNode;
  /** In the chat: the sheet was folded down into its bar (true) or opened again (false). */
  onCollapse?: (collapsed: boolean) => void;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const left = useCountdown(approval.expiresAt);
  const expired = left <= 0;
  // Kept on the phone until answered: leaving the chat keeps what was picked and typed, like a draft.
  const [picks, setPicksState] = useState<Record<string, Pick>>(
    () => questionDraftNow<Record<string, Pick>>(approval.id) ?? {},
  );
  const setPicks = (next: (prev: Record<string, Pick>) => Record<string, Pick>) =>
    setPicksState((prev) => {
      const value = next(prev);
      saveQuestionDraft(approval.id, value);
      return value;
    });
  useEffect(() => {
    let live = true;
    void loadQuestionDraft<Record<string, Pick>>(approval.id).then((saved) => {
      // Only into an untouched sheet: a pick made while it was being read wins.
      if (live && saved) setPicksState((prev) => (Object.keys(prev).length ? prev : saved));
    });
    return () => {
      live = false;
    };
  }, [approval.id]);
  const [busy, setBusy] = useState<Decision | null>(null);
  const [sent, setSent] = useState<Decision | null>(approval.decision);
  const [error, setError] = useState<string | null>(null);

  // "Other" is a choice of its own; what Claude receives is the typed words.
  const answers = Object.fromEntries(
    questions.map((q) => {
      const p = picks[q.question] ?? NO_PICK;
      const labels = p.labels.filter((l) => l !== OTHER);
      return [q.question, answerText(q, { labels, other: p.labels.includes(OTHER) ? p.other : '' })];
    }),
  );
  const complete = questions.every((q) => answers[q.question]);

  async function decide(decision: Decision) {
    setBusy(decision);
    setError(null);
    try {
      await sendDecision(
        approval.id,
        decision === 'allow' ? { decision, answers } : { decision, message: SKIP_MESSAGE },
      );
      buzz(true);
      // The chat's question card shows these at once (the PC reports them a few seconds later).
      if (decision === 'allow') rememberAnswers(approval.requestId, answers);
      clearQuestionDraft(approval.id);
      setSent(decision);
      onDone();
    } catch (err) {
      buzz(false);
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // Several questions: one per page, Previous / Next (or a swipe), Submit on the last.
  const last = questions.length - 1;
  const paged = last > 0;
  const [page, setPage] = useState(0);
  // A tick queues the next page; it turns a beat later, so the tick is seen first.
  const [queued, setQueued] = useState<number | null>(null);
  useEffect(() => {
    if (queued === null) return;
    const t = setTimeout(() => {
      setQueued(null);
      setPage(queued);
    }, 280);
    return () => clearTimeout(t);
  }, [queued]);
  const go = (to: number) => {
    setQueued(null);
    const next = Math.min(last, Math.max(0, to));
    if (next === page) return;
    setPage(next);
  };
  // The pages sit side by side and slide: the row follows the finger while swiping, then settles
  // on a page (a carousel, not a page swapped in after the gesture).
  const reduce = useReducedMotion();
  const [pageW, setPageW] = useState(0);
  const x = useSharedValue(0);
  const at = useSharedValue(0);
  const w = useSharedValue(0);
  useEffect(() => {
    at.set(page);
    w.set(pageW);
    x.set(withTiming(-page * pageW, { duration: reduce ? 0 : dur.enter, easing: ease.out }));
  }, [page, pageW, reduce, at, w, x]);
  const row = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const swipeTo = (to: number) => {
    if (to < 0 || to > last) return;
    tap();
    go(to);
  };
  const swipe = usePanGesture({
    enabled: paged,
    activeOffsetX: [-20, 20],
    failOffsetY: [-12, 12],
    onUpdate: (e) => {
      'worklet';
      const p = at.value;
      // Past the first or last page it gives a little, then holds (rubber band).
      const edge = (p === 0 && e.translationX > 0) || (p === last && e.translationX < 0);
      x.set(-p * w.value + (edge ? e.translationX * 0.3 : e.translationX));
    },
    onDeactivate: (e) => {
      'worklet';
      const p = at.value;
      const far = w.value * 0.22;
      let to = p;
      if (e.translationX < -far || e.velocityX < -500) to = Math.min(last, p + 1);
      else if (e.translationX > far || e.velocityX > 500) to = Math.max(0, p - 1);
      x.set(withTiming(-to * w.value, { duration: dur.enter, easing: ease.out }));
      if (to !== p) scheduleOnRN(swipeTo, to);
    },
  });
  // Submit with a question still unanswered: that question is shown rather than refused.
  const submit = () => {
    const open = questions.findIndex((q) => !answers[q.question]);
    if (open >= 0) {
      buzz(false);
      go(open);
      return;
    }
    void decide('allow');
  };

  const timer = <CountdownInline left={left} accent="primary" />;
  const block = (q: AskedQuestion, withTimer: boolean, onChosen?: () => void) => (
    <QuestionBlock
      key={q.question}
      q={q}
      pick={picks[q.question] ?? NO_PICK}
      onPick={(p) => setPicks((prev) => ({ ...prev, [q.question]: p }))}
      disabled={!!busy || !!sent || expired}
      {...(withTimer ? { timer } : {})}
      {...(onChosen ? { onChosen } : {})}
    />
  );
  const autoNext = page < last ? () => setQueued(page + 1) : undefined;

  // In the chat the sheet folds down into a bar where the message box sits, so the reply above
  // the question can be read before answering. Picks, the page and typed words all stay.
  const [collapsed, setCollapsed] = useState(false);
  // Only called for a real change (a drag that settles back calls nothing), so it needs no check
  // against `collapsed`, which a drag's callback may hold from an earlier render.
  const fold = (to: boolean) => {
    // The keyboard of "Other" would otherwise stay up over the chat being read.
    if (to) Keyboard.dismiss();
    tap();
    setCollapsed(to);
    onCollapse?.(to);
  };

  const content = (
    <>
      {paged && (
        <View
          accessibilityLabel={`Question ${page + 1} of ${questions.length}`}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            paddingHorizontal: 16,
            // Under the handle the sheet already has some room at the top.
            paddingTop: bare ? 14 : 2,
          }}
        >
          {questions.map((q, i) => (
            <Press
              key={q.question}
              accessibilityRole="button"
              accessibilityLabel={`Question ${i + 1}`}
              onPress={() => go(i)}
              scale={1}
              style={{ flex: 1, paddingVertical: 8 }}
            >
              <View
                style={{
                  height: 4,
                  borderRadius: radius.full,
                  backgroundColor:
                    i === page
                      ? c.primary
                      : answers[q.question]
                        ? alpha(c.primary, 0.45)
                        : alpha(c.mutedForeground, 0.25),
                }}
              />
            </Press>
          ))}
          <T variant="captionMedium" tone="muted" style={{ marginLeft: 6 }}>
            {page + 1} of {questions.length}
          </T>
        </View>
      )}
      {/* Swiping between questions: only when there are several. */}
      <Pager swipe={paged ? swipe : null}>
        <ScrollView
          style={{ maxHeight: Math.round(height * 0.5) }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: paged ? 0 : 16,
            paddingTop: paged ? 8 : bare ? 16 : 4,
            paddingBottom: 8,
            gap: 24,
          }}
        >
          {paged ? (
            <View
              style={{ overflow: 'hidden' }}
              onLayout={(e) => setPageW(Math.round(e.nativeEvent.layout.width))}
            >
              {pageW === 0 ? (
                // Measuring the width first: the page shows as it will sit.
                <View style={{ paddingHorizontal: 16 }}>{block(questions[page]!, true, autoNext)}</View>
              ) : (
                <Animated.View
                  style={[
                    { flexDirection: 'row', alignItems: 'flex-start', width: pageW * questions.length },
                    row,
                  ]}
                >
                  {questions.map((q, i) => (
                    <View
                      key={q.question}
                      style={{ width: pageW, paddingHorizontal: 16 }}
                      // Only the page in view is read out and reachable; the others wait to the side.
                      accessibilityElementsHidden={i !== page}
                      importantForAccessibility={i === page ? 'auto' : 'no-hide-descendants'}
                    >
                      {block(q, true, i === page ? autoNext : undefined)}
                    </View>
                  ))}
                </Animated.View>
              )}
            </View>
          ) : (
            questions.map((q, i) => block(q, i === 0))
          )}
        </ScrollView>
      </Pager>
      <Animated.View
        layout={layout}
        style={{
          paddingHorizontal: 16,
          paddingTop: 8,
          paddingBottom: bare ? 0 : 12 + insets.bottom,
          gap: 12,
        }}
      >
        <T variant="caption" tone="muted">
          Sent straight to your PC. If the timer runs out, Claude carries on without it.
        </T>
        {error && <Notice>{error}</Notice>}
        {sent ? (
          <SentNote text={sentText(sent, true)} />
        ) : paged ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {page === 0 ? (
              <BigButton
                label={busy === 'deny' ? 'Skipping…' : 'Skip'}
                look="secondary"
                grow={false}
                loading={busy === 'deny'}
                disabled={!!busy || expired}
                onPress={() => void decide('deny')}
                testID="skip"
              />
            ) : (
              <BigButton
                label="Previous"
                icon={ChevronLeft}
                look="secondary"
                disabled={!!busy}
                onPress={() => go(page - 1)}
                testID="question-previous"
              />
            )}
            {page < last ? (
              <BigButton
                label="Next"
                icon={ChevronRight}
                disabled={!!busy || expired}
                onPress={() => go(page + 1)}
                testID="question-next"
              />
            ) : (
              <BigButton
                label={busy === 'allow' ? 'Sending…' : 'Submit'}
                icon={Send}
                loading={busy === 'allow'}
                disabled={!!busy || expired}
                onPress={submit}
                testID="send-answer"
              />
            )}
          </View>
        ) : (
          <AnswerButtons
            busy={busy}
            disabled={expired}
            complete={complete}
            sendLabel="Choose an answer"
            onDecide={(d) => void decide(d)}
          />
        )}
        {footer}
      </Animated.View>
    </>
  );

  if (bare) return <BareFrame testID="question-sheet">{content}</BareFrame>;
  const name = agentName(approval.provider);
  // The question in view (the first, unless you have paged on), on one line.
  const asked = questions[page] ?? questions[0];
  return (
    <FoldingFrame
      testID="question-sheet"
      collapsed={collapsed}
      onFold={fold}
      barLabel={`${name} is asking: ${asked?.question ?? ''}. Show the question`}
      bar={
        <>
          <MessageCircleQuestionMark size={20} color={c.primary} strokeWidth={2.2} />
          <T variant="small" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            <T variant="smallMedium" tone="primary">
              {name} is asking:{' '}
            </T>
            {asked?.question}
          </T>
          {paged && <CountBubble count={questions.length} />}
          <ChevronUp size={20} color={c.mutedForeground} strokeWidth={2.2} />
        </>
      }
    >
      {content}
    </FoldingFrame>
  );
}

/** The pop-up sheet already pads its content by 20: the question's own 16 lines up with the chat's. */
function BareFrame({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <View testID={testID} style={{ marginHorizontal: -20 }}>
      {children}
    </View>
  );
}

/** The folded bar's height: the message box's, so it sits exactly where the box was. */
const BAR = 56;
/** The bar's border, as the message box has. */
const EDGE = 1.5;

/**
 * Following the finger up or down between open (0) and folded (1), then settling on the nearer
 * one (or the one flicked towards). Two of these: the sheet's handle and the bar each need one.
 */
function useFoldDrag(
  p: SharedValue<number>,
  shut: SharedValue<number>,
  full: SharedValue<number>,
  reduce: boolean,
  onFold: (to: boolean) => void,
) {
  const from = useSharedValue(0);
  return usePanGesture({
    activeOffsetY: [-10, 10],
    failOffsetX: [-16, 16],
    onBegin: () => {
      'worklet';
      from.set(p.get());
    },
    onUpdate: (e) => {
      'worklet';
      const travel = Math.max(full.get() - BAR, 1);
      p.set(Math.min(1, Math.max(0, from.get() + e.translationY / travel)));
    },
    onDeactivate: (e) => {
      'worklet';
      const now = p.get();
      const to = e.velocityY > 500 ? 1 : e.velocityY < -500 ? 0 : now > 0.5 ? 1 : 0;
      if (to !== shut.get()) scheduleOnRN(onFold, to === 1);
      else p.set(withTiming(to, { duration: reduce ? 0 : dur.sheet, easing: ease.touch }));
    },
  });
}

/**
 * The chat's question sheet, which folds down into a one-line bar in the message box's place and
 * opens again. One frame does both: its height, corners, margins and colour travel between the
 * sheet and the bar (the sheet becomes the bar, it is not swapped for it), while what is inside
 * cross-fades halfway. Tap or pull the handle down to fold; tap or push the bar up to open.
 */
export function FoldingFrame({
  collapsed,
  onFold,
  bar,
  barLabel,
  children,
  testID,
  kind = 'question',
}: {
  collapsed: boolean;
  onFold: (to: boolean) => void;
  bar: ReactNode;
  barLabel: string;
  children: ReactNode;
  testID?: string;
  /** What waits in it (a question or a permission request): names its fold and open buttons. */
  kind?: 'question' | 'permission';
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const reduce = useReducedMotion();
  // 0: the open sheet, 1: the bar.
  const p = useSharedValue(collapsed ? 1 : 0);
  // Where it is headed, for the drags to know whether letting go changes anything.
  const shut = useSharedValue(collapsed ? 1 : 0);
  // The open sheet's own height (0 until measured: until then it simply sizes to its content).
  const full = useSharedValue(0);
  useEffect(() => {
    const to = collapsed ? 1 : 0;
    shut.set(to);
    p.set(reduce ? to : withTiming(to, { duration: dur.sheet, easing: ease.touch }));
  }, [collapsed, reduce, p, shut]);
  const pull = useFoldDrag(p, shut, full, reduce, onFold);
  const push = useFoldDrag(p, shut, full, reduce, onFold);

  // The bar takes the message box's place: its side margins, its gap above the phone's edge, its
  // corners, card colour and border.
  const bottom = 12 + insets.bottom;
  const from = { bg: c.popover, edge: alpha(c.primary, 0) };
  const to = { bg: c.chatCard, edge: alpha(c.primary, 0.6) };
  const frame = useAnimatedStyle(() => {
    const t = p.get();
    const h = full.get();
    const round = interpolate(t, [0, 1], [radius.xxl, radius.xl]);
    return {
      ...(h > 0 ? { height: interpolate(t, [0, 1], [h, BAR]) } : {}),
      marginHorizontal: 12 * t,
      marginTop: 4 * t,
      marginBottom: bottom * t,
      borderTopLeftRadius: round,
      borderTopRightRadius: round,
      borderBottomLeftRadius: radius.xl * t,
      borderBottomRightRadius: radius.xl * t,
      backgroundColor: interpolateColor(t, [0, 1], [from.bg, to.bg]),
      borderColor: interpolateColor(t, [0, 1], [from.edge, to.edge]),
    };
  });
  // The sheet's content leaves in the first half, the bar's arrives in the second.
  const sheetFade = useAnimatedStyle(() => ({ opacity: interpolate(p.get(), [0, 0.5], [1, 0], 'clamp') }));
  const barFade = useAnimatedStyle(() => ({ opacity: interpolate(p.get(), [0.5, 1], [0, 1], 'clamp') }));

  return (
    <Animated.View
      entering={sheetIn}
      testID={testID}
      style={[
        {
          borderWidth: EDGE,
          overflow: 'hidden',
          // Anchored at the foot: the sheet grows and folds from the top, as a sheet does.
          justifyContent: 'flex-end',
          shadowColor: '#000',
          shadowOpacity: 0.12,
          shadowRadius: 18,
          shadowOffset: { width: 0, height: -6 },
          elevation: 8,
        },
        frame,
      ]}
    >
      <Animated.View
        style={sheetFade}
        pointerEvents={collapsed ? 'none' : 'auto'}
        accessibilityElementsHidden={collapsed}
        importantForAccessibility={collapsed ? 'no-hide-descendants' : 'auto'}
        onLayout={(e) => {
          // A change in the open sheet (a page, "Other", the sent note) eases the frame along.
          const h = Math.round(e.nativeEvent.layout.height);
          const first = full.get() === 0;
          full.set(first || reduce ? h : withTiming(h, { duration: dur.enter, easing: ease.move }));
        }}
      >
        {/* A plain view takes the drag; the press inside takes the tap. */}
        <GestureDetector gesture={pull}>
          <View>
            <Press
              accessibilityRole="button"
              accessibilityLabel={kind === 'question' ? 'Hide the question' : 'Hide the request'}
              accessibilityHint="Folds it down so you can read the chat; it stays waiting"
              testID={`${kind}-collapse`}
              onPress={() => onFold(true)}
              haptic={false}
              scale={1}
              dim={false}
              ripple={false}
              style={{ height: 24, alignItems: 'center', justifyContent: 'center' }}
            >
              <View
                style={{
                  width: 36,
                  height: 4,
                  borderRadius: radius.full,
                  backgroundColor: alpha(c.mutedForeground, 0.35),
                }}
              />
              <View style={{ position: 'absolute', right: 16, top: 4 }}>
                <ChevronDown size={18} color={c.mutedForeground} strokeWidth={2.2} />
              </View>
            </Press>
          </View>
        </GestureDetector>
        {children}
      </Animated.View>
      <Animated.View
        style={[{ position: 'absolute', top: 0, left: 0, right: 0, height: BAR - EDGE * 2 }, barFade]}
        pointerEvents={collapsed ? 'auto' : 'none'}
        accessibilityElementsHidden={!collapsed}
        importantForAccessibility={collapsed ? 'auto' : 'no-hide-descendants'}
      >
        <GestureDetector gesture={push}>
          <View style={{ flex: 1 }}>
            <Press
              accessibilityRole="button"
              accessibilityLabel={barLabel}
              testID={`${kind}-expand`}
              onPress={() => onFold(false)}
              haptic={false}
              scale={0.99}
              dim={false}
              style={{
                flex: 1,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                paddingHorizontal: 14,
              }}
            >
              {bar}
            </Press>
          </View>
        </GestureDetector>
      </Animated.View>
    </Animated.View>
  );
}
