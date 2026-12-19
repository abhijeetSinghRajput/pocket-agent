import { ArrowUp, ChevronDown, Mic, Plus, Sparkles, SquareTerminal, Zap } from 'lucide-react-native';
import { Fragment, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { SEND_RADIUS, SEND_SIZE } from '@/features/chat/composer';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { ease, layout } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Button, Press, T } from '@/ui/core';
import { CopyIconButton } from '@/ui/copy';
import { TERM } from '@/ui/terminal-guide';

const UPDATE_COMMAND = 'pocket-agent update';

/** "Update Required": a small heading over the command to run, in a terminal with a copy button. */
export function UpdateRequired() {
  const { c } = useTheme();
  return (
    <View style={{ gap: 10 }} testID="workflow-update-required">
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <SquareTerminal size={18} color={c.primary} strokeWidth={2} />
        <T variant="bodyMedium" accessibilityRole="header">
          Update Required
        </T>
      </View>
      <View style={{ borderRadius: radius.lg, overflow: 'hidden', backgroundColor: TERM.bg }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingLeft: 14,
            paddingRight: 4,
            height: 38,
            backgroundColor: TERM.bar,
          }}
        >
          <T variant="caption" style={{ color: TERM.dim }}>
            Terminal
          </T>
          <CopyIconButton
            value={UPDATE_COMMAND}
            label="Copy the update command"
            size={34}
            color={TERM.icon}
          />
        </View>
        <Text
          selectable
          style={{
            fontFamily: fonts.mono,
            fontSize: 14.5,
            lineHeight: 20,
            color: TERM.text,
            paddingHorizontal: 14,
            paddingVertical: 14,
          }}
        >
          {UPDATE_COMMAND}
        </Text>
      </View>
    </View>
  );
}

// ───────────── The example being typed ─────────────

/**
 * The example, in pieces: words, and the apps' logos just before their names. The logos are the
 * MCP connectors' own, built into the app (matched by template or address, no download).
 */
const PIECES: ({ text: string } | { app: { template?: string; url?: string } })[] = [
  { text: 'Every day at 9:00 AM, read my ' },
  { app: { template: 'gmail' } },
  { text: ' emails, apply a label, add important dates to ' },
  { app: { template: 'google_calendar' } },
  { text: ' Calendar, and create a summary note in ' },
  { app: { url: 'https://mcp.notion.com/mcp' } },
  { text: ' Notion.' },
];
/** A logo counts as one typed character. */
const lengthOf = (p: (typeof PIECES)[number]) => ('text' in p ? p.text.length : 1);
const TOTAL = PIECES.reduce((n, p) => n + lengthOf(p), 0);
/** Where each piece starts in the typing. */
const STARTS = PIECES.map((_, i) => PIECES.slice(0, i).reduce((n, p) => n + lengthOf(p), 0));
const EXAMPLE = PIECES.map((p) => ('text' in p ? p.text : '')).join('');

const TYPE_MS = 42;
const BEFORE_MS = 900;
const BEFORE_SEND_MS = 900;
const AFTER_SEND_MS = 1100;

const SIZE = 16;
const LINE = 24;

/**
 * The chat's message box typing a workflow example, on a loop: empty, typed letter by letter (it
 * grows as lines wrap), Send pressed, cleared. Only a picture: nothing in it can be tapped or sent.
 * With reduced motion it shows the whole example, still.
 */
function DemoComposer() {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const [count, setTyped] = useState(0);
  const typed = reduce ? TOTAL : count;
  const press = useSharedValue(1);

  useEffect(() => {
    if (reduce) return;
    let n = 0;
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      if (n < TOTAL) {
        n += 1;
        setTyped(n);
        timer = setTimeout(step, TYPE_MS);
        return;
      }
      // Typed: a beat, Send pressed, a beat, cleared, and again.
      timer = setTimeout(() => {
        press.set(
          withSequence(
            withTiming(0.86, { duration: 110, easing: ease.out }),
            withTiming(1, { duration: 220, easing: ease.out }),
          ),
        );
        timer = setTimeout(() => {
          n = 0;
          setTyped(0);
          timer = setTimeout(step, BEFORE_MS);
        }, AFTER_SEND_MS);
      }, BEFORE_SEND_MS);
    };
    timer = setTimeout(step, BEFORE_MS);
    return () => clearTimeout(timer);
  }, [reduce, press]);

  const sendStyle = useAnimatedStyle(() => ({ transform: [{ scale: press.value }] }));

  // What is typed so far: whole pieces, then part of the current one.
  const shown = PIECES.map((p, i) => {
    const room = typed - STARTS[i]!;
    if (room <= 0) return null;
    if ('app' in p)
      return (
        // A logo sits in the line, like a word.
        <View key={i} style={{ width: 22, height: 18, paddingHorizontal: 2, transform: [{ translateY: 3 }] }}>
          <ConnectorIcon integration={p.app} size={18} />
        </View>
      );
    return <Fragment key={i}>{p.text.slice(0, room)}</Fragment>;
  });
  const empty = typed === 0;
  const typing = !reduce && typed > 0 && typed < TOTAL;

  return (
    <Animated.View
      layout={layout}
      accessible
      accessibilityRole="image"
      accessibilityLabel={`Example: ${EXAMPLE}`}
      importantForAccessibility="yes"
      style={{
        width: '100%',
        borderRadius: radius.xl,
        borderWidth: 1.5,
        borderColor: alpha(c.primary, 0.6),
        backgroundColor: c.chatCard,
      }}
    >
      <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4, minHeight: LINE + 16 }}>
        {empty ? (
          <Text
            style={{ fontFamily: fonts.regular, fontSize: SIZE, lineHeight: LINE, color: c.mutedForeground }}
          >
            Describe a workflow…
          </Text>
        ) : (
          <Text style={{ fontFamily: fonts.regular, fontSize: SIZE, lineHeight: LINE, color: c.foreground }}>
            {shown}
            {typing && (
              <View
                style={{ width: 2, height: 18, backgroundColor: c.primary, transform: [{ translateY: 3 }] }}
              />
            )}
          </Text>
        )}
      </View>
      {/* The box's controls, as in the chat: attach, mode, model; the mic and Send on the right. */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          paddingHorizontal: 8,
          paddingTop: 4,
          paddingBottom: 8,
        }}
      >
        <View
          style={{
            width: SEND_SIZE,
            height: SEND_SIZE,
            borderRadius: SEND_RADIUS,
            backgroundColor: c.secondary,
            alignItems: 'center',
            justifyContent: 'center',
            marginRight: 4,
          }}
        >
          <Plus size={21} color={c.secondaryForeground} strokeWidth={2.2} />
        </View>
        <View
          style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, height: 32 }}
        >
          <Zap size={14} color={c.mutedForeground} strokeWidth={2.2} />
          <T variant="small" tone="muted">
            Mode
          </T>
        </View>
        <View
          style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, height: 32 }}
        >
          <T variant="small" tone="muted">
            Model
          </T>
          <ChevronDown size={14} color={c.mutedForeground} strokeWidth={2.2} />
        </View>
        <View style={{ flex: 1 }} />
        <View
          style={{
            width: SEND_SIZE,
            height: SEND_SIZE,
            borderRadius: SEND_RADIUS,
            backgroundColor: c.secondary,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Mic size={18} color={c.secondaryForeground} strokeWidth={2.2} />
        </View>
        <Animated.View
          style={[
            {
              width: SEND_SIZE,
              height: SEND_SIZE,
              borderRadius: SEND_RADIUS,
              // Off until there is text, as in the chat.
              backgroundColor: empty ? alpha(c.primary, 0.4) : c.primary,
              alignItems: 'center',
              justifyContent: 'center',
              marginLeft: 4,
            },
            sendStyle,
          ]}
        >
          <ArrowUp size={18} color={c.primaryForeground} strokeWidth={2.5} />
        </Animated.View>
      </View>
    </Animated.View>
  );
}

/**
 * A PC with no workflows yet: a heading, the example being typed, and the two ways to start (the
 * chat that writes one, or the form). `onCreateWithAi` is null while the PC can't start a chat.
 */
export function WorkflowOnboarding({
  onCreateWithAi,
  onBuildManually,
}: {
  onCreateWithAi: (() => void) | null;
  onBuildManually: () => void;
}) {
  return (
    <View style={{ flex: 1, gap: 28 }} testID="workflow-onboarding">
      <View style={{ gap: 22, paddingTop: 28 }}>
        <View style={{ alignItems: 'center', gap: 6 }}>
          <T variant="heading" accessibilityRole="header" style={{ textAlign: 'center' }}>
            Create your first workflow
          </T>
          <T variant="body" tone="muted" style={{ textAlign: 'center' }}>
            Start with an example
          </T>
        </View>
        <DemoComposer />
      </View>
      {/* The actions sit at the foot; the box grows into the room above them. */}
      <View style={{ flex: 1 }} />
      <CreateActions onCreateWithAi={onCreateWithAi} onBuildManually={onBuildManually} />
    </View>
  );
}

/** The two ways to start a workflow: the chat that writes one (primary), or the form (a text button). */
export function CreateActions({
  onCreateWithAi,
  onBuildManually,
}: {
  onCreateWithAi: (() => void) | null;
  onBuildManually: () => void;
}) {
  return (
    <View style={{ gap: 4 }}>
      <Button
        label="Create with AI"
        icon={Sparkles}
        size="lg"
        full
        disabled={!onCreateWithAi}
        testID="describe-workflow"
        onPress={() => onCreateWithAi?.()}
      />
      {!onCreateWithAi && (
        <T variant="caption" tone="muted" style={{ textAlign: 'center', paddingTop: 4 }}>
          Your PC needs to be online to create with AI.
        </T>
      )}
      <Press
        accessibilityRole="button"
        accessibilityLabel="Build manually"
        testID="new-workflow"
        onPress={onBuildManually}
        scale={0.97}
        style={{ height: 48, alignItems: 'center', justifyContent: 'center' }}
      >
        <T variant="bodyMedium" tone="primary">
          Build manually
        </T>
      </Press>
    </View>
  );
}
