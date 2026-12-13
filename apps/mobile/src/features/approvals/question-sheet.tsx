import type { AskedQuestion } from '@pocket-agent/core';
import type { ApprovalDto } from '@pocket-agent/protocol';
import { ChevronLeft, ChevronRight, Send } from 'lucide-react-native';
import { useEffect, useRef, useState, type ComponentRef, type ReactElement, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { dur, ease, enter, exit, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { buzz, Divider, Press, T, tap } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Linked } from '@/ui/linked-text';
import { Pip } from '@/ui/pip';
import { rememberAnswers } from './answered';
import { AnswerButtons, BigButton, CountdownInline, OptionMark, SentNote, SheetFrame } from './parts';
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
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const left = useCountdown(approval.expiresAt);
  const expired = left <= 0;
  const [picks, setPicks] = useState<Record<string, Pick>>({});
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

  const Frame = bare ? BareFrame : SheetFrame;
  return (
    <Frame testID="question-sheet">
      {paged && (
        <View
          accessibilityLabel={`Question ${page + 1} of ${questions.length}`}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            paddingHorizontal: 16,
            paddingTop: 14,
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
            paddingTop: paged ? 8 : 16,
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
    </Frame>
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
