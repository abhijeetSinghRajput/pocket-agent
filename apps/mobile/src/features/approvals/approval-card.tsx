import { agentName, parseQuestions, requestTarget, timeAgo, type AskedQuestion } from '@pocket-agent/core';
import type { ApprovalDto } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ChevronLeft, ChevronRight, Send } from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native';
import Animated, {
  FadeInLeft,
  FadeInRight,
  interpolateColor,
  useAnimatedStyle,
  withTiming,
} from 'react-native-reanimated';
import { dur, ease, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { buzz, Card, Press, T } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { CodeBlock } from '@/ui/code-block';
import { Linked } from '@/ui/linked-text';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { IntegrationDetails, IntegrationMark, IntegrationTitle } from './integration-details';
import { AnswerButtons, BigButton, CountdownPill, OptionMark, PermissionDecision, SentNote } from './parts';
import {
  answerText,
  describeRequest,
  NO_PICK,
  readableInput,
  requestPurpose,
  sentText,
  SKIP_MESSAGE,
  timeoutText,
  useCountdown,
  useDecision,
  type Pick,
} from './shared';

/** One option of a question in the card: a compact row with its mark, label and description. */
function OptionRow({
  label,
  description,
  on,
  multi,
  disabled,
  onPress,
}: {
  label: string;
  description?: string;
  on: boolean;
  multi: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { c } = useTheme();
  const look = useAnimatedStyle(() => ({
    borderColor: withTiming(on ? c.primary : c.border, { duration: dur.quick, easing: ease.out }),
    backgroundColor: withTiming(on ? alpha(c.primary, 0.1) : c.card, {
      duration: dur.quick,
      easing: ease.out,
    }),
  }));
  return (
    <Press
      accessibilityRole={multi ? 'checkbox' : 'radio'}
      accessibilityState={{ checked: on, disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      scale={0.985}
      dim={false}
    >
      <Animated.View
        style={[
          {
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: 10,
            minHeight: 44,
            paddingHorizontal: 12,
            paddingVertical: 9,
            borderRadius: radius.md,
            borderWidth: StyleSheet.hairlineWidth * 2,
          },
          look,
        ]}
      >
        <View style={{ paddingTop: 2 }}>
          <OptionMark on={on} multi={multi} size={18} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="smallMedium">{label}</T>
          {description ? (
            <T variant="caption" tone="muted" style={{ marginTop: 2 }}>
              {description}
            </T>
          ) : null}
        </View>
      </Animated.View>
    </Press>
  );
}

/** Claude's questions with tappable options: one choice (or several, if Claude allows) plus free text. */
function QuestionForm({
  questions,
  picks,
  onPick,
  disabled,
}: {
  questions: AskedQuestion[];
  picks: Record<string, Pick>;
  onPick: (question: string, pick: Pick) => void;
  disabled: boolean;
}) {
  const { c } = useTheme();
  return (
    <View style={{ gap: 12 }}>
      {questions.map((q, qi) => {
        const pick = picks[q.question] ?? NO_PICK;
        const toggle = (label: string) => {
          if (q.multiSelect) {
            const on = pick.labels.includes(label);
            onPick(q.question, {
              ...pick,
              labels: on ? pick.labels.filter((l) => l !== label) : [...pick.labels, label],
            });
          } else {
            // One choice: picking an option replaces a typed answer, and the other way round.
            onPick(q.question, { labels: [label], other: '' });
          }
        };
        return (
          <View key={qi} accessibilityLabel={q.question} style={{ gap: 10 }}>
            {q.header ? (
              <View
                style={{
                  alignSelf: 'flex-start',
                  backgroundColor: c.accent,
                  borderRadius: radius.full,
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                }}
              >
                <T
                  variant="captionMedium"
                  style={{ color: c.accentForeground, fontSize: 11, lineHeight: 15 }}
                >
                  {q.header}
                </T>
              </View>
            ) : null}
            <View>
              <T variant="smallMedium">
                <Linked text={q.question} />
              </T>
              {q.multiSelect && (
                <T variant="caption" tone="muted" style={{ marginTop: 2 }}>
                  Pick any
                </T>
              )}
            </View>
            <View
              accessibilityRole={q.multiSelect ? 'none' : 'radiogroup'}
              accessibilityLabel={q.question}
              style={{ gap: 6 }}
            >
              {q.options.map((o) => (
                <OptionRow
                  key={o.label}
                  label={o.label}
                  description={o.description || undefined}
                  on={pick.labels.includes(o.label)}
                  multi={q.multiSelect}
                  disabled={disabled}
                  onPress={() => toggle(o.label)}
                />
              ))}
            </View>
            <TextInput
              accessibilityLabel={`Your own answer to: ${q.question}`}
              value={pick.other}
              maxLength={300}
              editable={!disabled}
              placeholder="Other: type your own answer"
              placeholderTextColor={c.mutedForeground}
              selectionColor={c.primary}
              onChangeText={(text) =>
                onPick(q.question, {
                  labels: q.multiSelect || !text ? pick.labels : [],
                  other: text,
                })
              }
              style={{
                height: 42,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth * 2,
                borderColor: c.input,
                backgroundColor: c.card,
                paddingHorizontal: 12,
                paddingVertical: 0,
                fontFamily: fonts.regular,
                fontSize: 15,
                color: c.foreground,
                opacity: disabled ? 0.6 : 1,
              }}
            />
          </View>
        );
      })}
    </View>
  );
}

/** One pending permission request, with everything needed to decide on a phone. */
/**
 * A pending request and its decision. On the Approvals tab it is a card; in the pop-up sheet
 * (`inSheet`) the same parts sit flat on the sheet: no card inside the sheet, only the request's
 * content scrolls, and the decision buttons always stay in view under it.
 */
export function ApprovalCard({
  approval,
  onDecided,
  inSheet = false,
}: {
  approval: ApprovalDto;
  onDecided: () => void;
  inSheet?: boolean;
}) {
  const { c, dark } = useTheme();
  const { height } = useWindowDimensions();
  const router = useRouter();
  const left = useCountdown(approval.expiresAt);
  const decision = useDecision(approval, onDecided);
  const { busy, sent, error, decide } = decision;
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const target = requestTarget(approval.toolName, approval.input);
  const expired = left <= 0;

  const what = describeRequest(approval.toolName, approval.preview);
  const shown = target || readableInput(approval.input);
  // Claude's own words for what the command is for, above it.
  const purpose = requestPurpose(approval.input);
  const asking = approval.toolName === 'AskUserQuestion';
  const questions = asking ? parseQuestions(approval.input) : [];
  // Claude's question: answered right here (the options are the buttons), not allowed or denied.
  const answering = asking && questions.length > 0;
  const answers = Object.fromEntries(questions.map((q) => [q.question, answerText(q, picks[q.question])]));
  const complete = answering && questions.every((q) => answers[q.question]);
  // Several questions: one per page, Previous / Next, Submit on the last (as in the chat's sheet).
  const last = questions.length - 1;
  const paged = answering && last > 0;
  const [page, setPage] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const go = (to: number) => {
    const next = Math.min(last, Math.max(0, to));
    if (next === page) return;
    setDir(next > page ? 1 : -1);
    setPage(next);
  };
  // Submit with a question still unanswered: that question is shown rather than refused.
  const submit = () => {
    const open = questions.findIndex((q) => !answers[q.question]);
    if (open >= 0) {
      buzz(false);
      go(open);
      return;
    }
    void decide('allow', { answers });
  };
  const accent = answering ? c.primary : c.warning;

  // The header fades from warning to its settled state once the decision is out.
  const headerTint = useAnimatedStyle(() => ({
    backgroundColor: withTiming(
      interpolateColor(sent ? 1 : 0, [0, 1], [alpha(accent, 0.08), alpha(c.muted, 0.4)]),
      { duration: dur.enter, easing: ease.out },
    ),
  }));

  return (
    <View testID="approval-card">
      <Frame inSheet={inSheet}>
        <Animated.View
          layout={layout}
          style={[
            {
              flexDirection: 'row',
              alignItems: 'flex-start',
              gap: 12,
            },
            inSheet
              ? { paddingTop: 4, paddingBottom: 14 }
              : [
                  {
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: c.border,
                  },
                  headerTint,
                ],
          ]}
        >
          {/* An MCP tool: the MCP's logo. Otherwise the agent asking, by its own mark. */}
          {approval.preview && !answering ? (
            <IntegrationMark approval={approval} size={40} />
          ) : (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={{
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: agentBackdrop(approval.provider, dark),
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <AgentLogo provider={approval.provider} size={22} />
            </View>
          )}
          <View style={{ flex: 1, minWidth: 0 }}>
            {approval.preview && !answering ? (
              <IntegrationTitle approval={approval} inSheet={inSheet} />
            ) : (
              <T
                variant={inSheet ? 'heading' : 'subheading'}
                accessibilityRole={inSheet ? 'header' : undefined}
                style={inSheet ? undefined : { fontSize: 15, lineHeight: 20 }}
              >
                {answering ? approval.projectName : `${agentName(approval.provider)} wants to ${what.verb}`}
              </T>
            )}
            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2, minWidth: 0 }}>
              {answering ? (
                <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {agentName(approval.provider)} · {approval.deviceName} · {timeAgo(approval.createdAt)}
                </T>
              ) : (
                <>
                  <Pressable
                    accessibilityRole="link"
                    accessibilityLabel={`Open chat ${approval.projectName}`}
                    hitSlop={6}
                    onPress={() =>
                      router.push({ pathname: '/chat/[id]', params: { id: approval.sessionId } })
                    }
                    style={{ flexShrink: 1 }}
                  >
                    <T variant="captionMedium" numberOfLines={1}>
                      {approval.projectName}
                    </T>
                  </Pressable>
                  <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {' '}
                    · {approval.deviceName} · {timeAgo(approval.createdAt)}
                  </T>
                </>
              )}
            </View>
          </View>
          <CountdownPill left={left} />
        </Animated.View>

        {answering ? (
          <View
            style={inSheet ? { gap: 8 } : { paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}
            testID="approval-questions"
          >
            {paged && (
              <View
                accessibilityLabel={`Question ${page + 1} of ${questions.length}`}
                testID="question-progress"
                style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
              >
                {questions.map((q, i) => (
                  <Press
                    key={q.question}
                    accessibilityRole="button"
                    accessibilityLabel={`Question ${i + 1}`}
                    onPress={() => go(i)}
                    scale={1}
                    style={{ flex: 1, paddingVertical: 6 }}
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
            {/* In the sheet only the options scroll; the answer buttons stay under them. */}
            <ScrollView
              scrollEnabled={inSheet}
              style={inSheet ? { maxHeight: Math.round(height * 0.42) } : undefined}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              <Animated.View
                key={paged ? page : 'all'}
                entering={
                  paged
                    ? (dir > 0 ? FadeInRight : FadeInLeft).duration(dur.enter).easing(ease.out)
                    : undefined
                }
              >
                <QuestionForm
                  questions={paged ? [questions[page]!] : questions}
                  picks={picks}
                  onPick={(q, pick) => setPicks((prev) => ({ ...prev, [q]: pick }))}
                  disabled={!!busy || !!sent || expired}
                />
              </Animated.View>
            </ScrollView>
            <T variant="caption" tone="muted">
              Your answer goes straight to Claude on your PC. Not answered in time: Claude carries on without
              it.
            </T>
          </View>
        ) : (
          // Exactly what will run: the decision applies to this, unchanged.
          <View style={inSheet ? { gap: 6 } : { paddingHorizontal: 16, paddingVertical: 12, gap: 6 }}>
            {!approval.preview && (
              <T
                variant="overline"
                tone="muted"
                style={{ fontSize: 11, lineHeight: 15, letterSpacing: 0.6, textTransform: 'uppercase' }}
              >
                {what.label} · {approval.toolName}
              </T>
            )}
            {approval.preview ? (
              <IntegrationDetails
                preview={approval.preview}
                remember={approval.remember}
                maxHeight={inSheet ? Math.round(height * 0.3) : 224}
              />
            ) : asking ? (
              <View
                testID="approval-questions"
                style={{
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: c.border,
                  backgroundColor: alpha(c.muted, 0.4),
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                }}
              >
                <T variant="small" tone="muted">
                  Update Pocket Agent on your PC to see and answer Claude’s question here.
                </T>
              </View>
            ) : (
              <>
                {purpose && (
                  <T
                    variant="small"
                    // A long reason never pushes Deny / Allow out of the sheet.
                    numberOfLines={inSheet ? 4 : undefined}
                    style={{ color: alpha(c.foreground, 0.85) }}
                    testID="approval-purpose"
                  >
                    {purpose}
                  </T>
                )}
                <CodeBlock
                  text={shown}
                  shell={what.shell}
                  // In the sheet the command scrolls inside its block, so Deny / Allow stay in view.
                  maxHeight={inSheet ? Math.round(height * 0.3) : 224}
                />
              </>
            )}
            <T variant="caption" tone="muted">
              {timeoutText(approval.sessionMode)}
            </T>
          </View>
        )}

        <Animated.View
          layout={layout}
          style={
            inSheet
              ? { paddingTop: 14, gap: 8 }
              : {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: c.border,
                  backgroundColor: alpha(c.muted, 0.3),
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                  gap: 8,
                }
          }
        >
          {answering && sent ? (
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
                  onPress={() => void decide('deny', { message: SKIP_MESSAGE })}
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
          ) : answering ? (
            <AnswerButtons
              busy={busy}
              disabled={expired}
              complete={complete}
              onDecide={(d) =>
                void (d === 'allow'
                  ? decide('allow', { answers })
                  : decide('deny', { message: SKIP_MESSAGE }))
              }
            />
          ) : (
            <PermissionDecision approval={approval} decision={decision} expired={expired} />
          )}
          {error && <Notice>{error}</Notice>}
        </Animated.View>
      </Frame>
    </View>
  );
}

/** A card on the Approvals tab; nothing extra inside the pop-up sheet, which is already a surface. */
function Frame({ inSheet, children }: { inSheet: boolean; children: ReactNode }) {
  return inSheet ? <View>{children}</View> : <Card style={{ overflow: 'hidden' }}>{children}</Card>;
}
