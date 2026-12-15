import {
  agentName,
  clockTime,
  commandError,
  controlText,
  dayLabel,
  daysAgo,
  executionIndicator,
  executionStepText,
  activityDetailPath,
  bridgeToolOf,
  projectedActivitySteps,
  executionToolIndicator,
  groupConnectorRuns,
  isQueued,
  waitingMessages,
  emailDraftParts,
  readAnswer,
  permissionMessage,
  SHELL_TOOLS,
  TOOL_STATE,
  STATUS_LABEL,
  summaryParts,
  tokensText,
  type AskedQuestion,
  type ChatItem,
  type ExecutionPhase,
} from '@pocket-agent/core';
import { ChatActivityDetail, type CommandStatus } from '@pocket-agent/protocol';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { LinearGradient } from 'expo-linear-gradient';
import {
  ArrowDown,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock,
  Copy as CopyIcon,
  ExternalLink,
  FileSearch,
  Laptop,
  MessageCircleQuestion,
  Pencil,
  ShieldAlert,
  Smartphone,
  Terminal,
  TextSelect,
  Wrench,
  type LucideIcon,
} from 'lucide-react-native';
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from 'react';
import {
  FlatList,
  Modal,
  Dimensions,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  type ListRenderItemInfo,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  FadeInUp,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { GestureDetector, useLongPressGesture } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectorMarks } from '@/features/chat/chat-connectors';
import { MatchAnchor, SearchQuery, useMark } from '@/features/chat/search-mark';
import { Markdown } from '@/features/chat/markdown';
import { StreamingReply } from '@/features/chat/streaming-reply';
import { useSentAnswers } from '@/features/approvals/answered';
import { ConnectorRequestRow } from '@/features/chat/connector-request-card';
import { EmailCard } from '@/features/chat/email-card';
import { SelectTextSheet } from '@/features/chat/select-text-sheet';
import { SentAttachments } from '@/features/chat/sent-attachments';
import { dur, ease, enter, exit, STAGGER } from '@/lib/motion';
import { alpha, fonts, radius, useTheme, type Colors } from '@/lib/theme';
import { CopyIconButton } from '@/ui/copy';
import { CodeBlock } from '@/ui/code-block';
import { LabelSeparator } from '@/ui/separator';
import { Pip, type PipState } from '@/ui/pip';
import { Sheet } from '@/ui/sheet';
import { Button, Divider, Dot, Press, T, thud } from '@/ui/core';

type Of<K extends ChatItem['kind']> = Extract<ChatItem, { kind: K }>;

/** Space between rows (the web's gap-4). */
const GAP = 16;
const PAD = 16;
const MONO: TextStyle = { fontFamily: fonts.mono, fontSize: 12, lineHeight: 18.5 };

// ── User messages ────────────────────────────────────────────────────────────

const TICK: Record<CommandStatus, { Icon: LucideIcon; color: (c: Colors) => string }> = {
  Pending: { Icon: Clock, color: (c) => c.bubbleMeta },
  Delivered: { Icon: Check, color: (c) => c.bubbleMeta },
  Accepted: { Icon: CheckCheck, color: (c) => c.bubbleMeta },
  Executing: { Icon: CheckCheck, color: (c) => c.primary },
  Completed: { Icon: CheckCheck, color: (c) => c.toolLink },
  Failed: { Icon: CircleAlert, color: (c) => c.destructive },
  Expired: { Icon: Clock, color: (c) => c.destructive },
};

/** Longer than this without Claude taking it, a message no longer says "Sending…". */
const SENDING_FOR_MS = 5 * 60_000;

/** A message kept on this phone until it can go. */
const WAITING_TICK = { Icon: Clock, color: (c: Colors) => c.mutedForeground };

/**
 * Why kept messages haven't gone yet, and that they will by themselves. Given by the chat around
 * the list.
 */
/** The chat's agent in a sentence ("Claude", "Codex"). Given by the chat around the list. */
export const AgentName = createContext(agentName('claude-code'));

export const WaitingReason = createContext('Sends by itself when it can');

function WaitingNote() {
  const reason = useContext(WaitingReason);
  return (
    <Animated.View entering={enter.fade} testID="waiting-note">
      <T variant="caption" tone="muted" style={{ fontSize: 11, textAlign: 'right' }}>
        {reason}
      </T>
    </Animated.View>
  );
}

/** Long messages are folded, like a messenger's "Read more". */
const FOLD_CHARS = 700;
const FOLD_LINES = 12;

/** Where a long-pressed bubble is on screen, to place its menu next to it. */
interface Anchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MENU_HEIGHT = 48;

/**
 * The menu a long-pressed message opens, like a messenger's: just above the bubble (below it when
 * there is no room), lined up with its right edge. A tap anywhere else closes it.
 */
function BubbleMenu({
  anchor,
  text,
  onClose,
  onSelect,
  onEdit,
}: {
  anchor: Anchor | null;
  text: string;
  onClose: () => void;
  onSelect: () => void;
  /** Only for a message still waiting for Claude (or not sent): edit it in the message box. */
  onEdit?: () => void;
}) {
  const { c, dark } = useTheme();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  if (!anchor) return null;
  const menuHeight = MENU_HEIGHT * (onEdit ? 3 : 2);
  // Above the press when there is room; a tall message that fills the screen gets it on top of
  // its upper part instead, so the menu is always in view.
  const above = anchor.y - menuHeight - 8 > insets.top + 8;
  const below =
    anchor.y + anchor.height + 8 + menuHeight < Dimensions.get('window').height - insets.bottom - 8;
  const top = above
    ? anchor.y - menuHeight - 8
    : below
      ? anchor.y + anchor.height + 8
      : Math.max(insets.top + 8, anchor.y + 8);
  const right = Math.max(12, width - (anchor.x + anchor.width));
  const copy = () => {
    onClose();
    // Android confirms a copy itself (its own "Copied" bubble), so no toast of ours.
    void Clipboard.setStringAsync(text).catch(() => undefined);
  };
  return (
    <Modal
      transparent
      visible
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="Close menu" onPress={onClose} />
      <Animated.View
        entering={enter.pop}
        accessibilityRole="menu"
        style={{
          position: 'absolute',
          top,
          right,
          minWidth: 148,
          borderRadius: radius.lg,
          backgroundColor: c.popover,
          borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
          borderColor: c.border,
          shadowColor: '#000',
          shadowOpacity: 0.22,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 6 },
          elevation: 10,
          overflow: 'hidden',
        }}
      >
        {onEdit && (
          <>
            <Press
              accessibilityRole="menuitem"
              testID="edit-message"
              onPress={() => {
                onClose();
                onEdit();
              }}
              scale={1}
              haptic={false}
              style={{
                height: MENU_HEIGHT,
                paddingHorizontal: 16,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <Pencil size={18} color={c.foreground} strokeWidth={2} />
              <T variant="bodyMedium">Edit</T>
            </Press>
            <Divider />
          </>
        )}
        <Press
          accessibilityRole="menuitem"
          testID="copy-message"
          onPress={copy}
          scale={1}
          haptic={false}
          style={{
            height: MENU_HEIGHT,
            paddingHorizontal: 16,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <CopyIcon size={18} color={c.foreground} strokeWidth={2} />
          <T variant="bodyMedium">Copy</T>
        </Press>
        <Divider />
        <Press
          accessibilityRole="menuitem"
          testID="select-message-text"
          onPress={() => {
            onClose();
            onSelect();
          }}
          scale={1}
          haptic={false}
          style={{
            height: MENU_HEIGHT,
            paddingHorizontal: 16,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <TextSelect size={18} color={c.foreground} strokeWidth={2} />
          <T variant="bodyMedium">Select text</T>
        </Press>
      </Animated.View>
    </Modal>
  );
}

/**
 * Long-press anywhere on what it wraps for the same menu as your own messages (Copy, Select text).
 * A gesture-handler long press, not a Pressable: a finger that moves (scrolling a table or the chat)
 * cancels it, so the content inside keeps scrolling.
 */
function HoldForMenu({ text, children }: { text: string; children: ReactNode }) {
  const box = useRef<ComponentRef<typeof View>>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const [selecting, setSelecting] = useState(false);
  const openMenu = () => {
    if (!text.trim()) return;
    box.current?.measureInWindow((x, y, width, height) => {
      thud();
      setMenu({ x, y, width, height });
    });
  };
  const hold = useLongPressGesture({ minDuration: 350, runOnJS: true, onActivate: () => openMenu() });
  return (
    <>
      <GestureDetector gesture={hold}>
        <View
          ref={box}
          collapsable={false}
          accessibilityActions={[{ name: 'longpress', label: 'Show options' }]}
          onAccessibilityAction={openMenu}
        >
          {children}
        </View>
      </GestureDetector>
      <BubbleMenu
        anchor={menu}
        text={text}
        onClose={() => setMenu(null)}
        onSelect={() => setSelecting(true)}
      />
      <SelectTextSheet text={text} open={selecting} onClose={() => setSelecting(false)} />
    </>
  );
}

/** A question card as text, to copy: each question, then its options. */
function questionsText(questions: AskedQuestion[]): string {
  return questions
    .map((q) =>
      [q.question, ...q.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ''}`)].join('\n'),
    )
    .join('\n\n');
}

/**
 * Sends again a message that could not be sent (by the message's item key). Given by the chat
 * around the list.
 */
export const RetryContext = createContext<(key: string) => void>(() => undefined);

/**
 * Edits a message Claude hasn't started on: it is taken back and its text goes into the message
 * box. Given by the chat around the list (none: no Edit).
 */
export const EditContext = createContext<((item: Extract<ChatItem, { kind: 'user' }>) => void) | null>(null);

function UserMessage({ item }: { item: Of<'user'> }) {
  const { c } = useTheme();
  const mark = useMark();
  // A long message the search found something in is shown whole.
  const query = useContext(SearchQuery).trim().toLowerCase();
  const found = query.length >= 2 && item.text.toLowerCase().includes(query);
  const bubble = useRef<ComponentRef<typeof View>>(null);
  const [menu, setMenu] = useState<Anchor | null>(null);
  const [selecting, setSelecting] = useState(false);
  const openMenu = () => {
    bubble.current?.measureInWindow((x, y, width, height) => {
      thud();
      setMenu({ x, y, width, height });
    });
  };
  const cmd = item.command;
  const retry = useContext(RetryContext);
  const editMessage = useContext(EditContext);
  // Waiting for Claude (or not sent at all): it can still be edited. On its way: not yet.
  const editable = !!editMessage && isQueued(item) && (!!cmd || (!!item.local && item.local !== 'sending'));
  // Not confirmed yet: a clock, like a message still on its way; not sent: a red mark.
  const tick = cmd
    ? TICK[cmd.status]
    : item.local
      ? item.local === 'waiting'
        ? WAITING_TICK
        : TICK[item.local === 'failed' ? 'Failed' : 'Pending']
      : null;
  const err = cmd ? commandError(cmd) : null;
  const long = item.text.length > FOLD_CHARS || item.text.split('\n').length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  const status = cmd ? STATUS_LABEL[cmd.status] : null;
  // The tick settles in only when the status changes under you, not for history.
  const [firstStatus] = useState(cmd?.status);
  const Device = cmd || item.local ? Smartphone : Laptop;
  // On its way until Claude takes it: "Sending…" instead of the time and tick. A status left behind
  // long ago (the PC restarted meanwhile) shows as a sent message again.
  const [shownAt] = useState(() => Date.now());
  const onItsWay =
    item.local === 'sending' ||
    (!!cmd &&
      (cmd.status === 'Pending' || cmd.status === 'Delivered') &&
      shownAt - Date.parse(cmd.createdAt) < SENDING_FOR_MS);
  return (
    <View
      style={{ alignItems: 'flex-end', gap: 4 }}
      testID={cmd ? 'command-row' : undefined}
      accessibilityLabel={status && !err ? status : undefined}
    >
      {/* Photos and files above the bubble, as in a messenger: pictures in one line that scrolls. */}
      {(item.attachments?.length || item.uploading?.length) && (
        <SentAttachments
          files={item.attachments ?? []}
          uploading={item.uploading}
          color={c.foreground}
          outside
        />
      )}
      {/* Long-press for the message's menu (Copy, Select text). */}
      {(!!item.text.trim() || !(item.attachments?.length || item.uploading?.length)) && (
      <Pressable
        ref={bubble}
        onLongPress={openMenu}
        delayLongPress={350}
        accessibilityHint="Long-press for options"
        accessibilityActions={[{ name: 'longpress', label: 'Show options' }]}
        onAccessibilityAction={openMenu}
        style={{
          maxWidth: '88%',
          backgroundColor: c.bubbleOut,
          borderRadius: 16,
          borderBottomRightRadius: 6,
          paddingHorizontal: 14,
          paddingVertical: 8,
        }}
      >
        <Text
          numberOfLines={long && !open && !found ? FOLD_LINES : undefined}
          style={{
            fontFamily: fonts.regular,
            fontSize: 16,
            lineHeight: 23.5,
            color: c.bubbleOutForeground,
          }}
        >
          {mark(item.text)}
        </Text>
        {long && (
          <Press
            accessibilityRole="button"
            onPress={() => setOpen(!open)}
            scale={0.98}
            style={{ alignSelf: 'flex-start', marginTop: 4 }}
          >
            <T
              variant="smallMedium"
              style={{
                fontFamily: fonts.semibold,
                fontSize: 13,
                color: c.bubbleOutLink,
              }}
            >
              {open ? 'Show less' : 'Read more'}
            </T>
          </Press>
        )}
      </Pressable>
      )}
      {/* Under the message, as in a messenger: where it came from, the time, its tick. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Device
          size={12}
          color={c.mutedForeground}
          strokeWidth={2}
          accessibilityLabel={cmd ? 'Sent from Pocket Agent' : 'Typed on the PC'}
        />
        {onItsWay ? (
          <ShimmerLabel text="Sending…" size={11} />
        ) : (
          <T variant="caption" tone="muted" style={{ fontSize: 11, fontVariant: ['tabular-nums'] }}>
            {clockTime(item.at)}
          </T>
        )}
        {tick && !onItsWay && (
          <Animated.View
            key={cmd?.status ?? item.local}
            entering={
              cmd && cmd.status !== firstStatus ? enter.pop : item.local === 'failed' ? enter.pop : undefined
            }
            accessibilityLabel={
              status ??
              (item.local === 'failed' ? 'Not sent' : item.local === 'waiting' ? 'Waiting' : 'Sending')
            }
          >
            <tick.Icon size={14} color={tick.color(c)} strokeWidth={2.2} />
          </Animated.View>
        )}
      </View>
      <BubbleMenu
        anchor={menu}
        text={item.text}
        onClose={() => setMenu(null)}
        onSelect={() => setSelecting(true)}
        {...(editable ? { onEdit: () => editMessage(item) } : {})}
      />
      <SelectTextSheet text={item.text} open={selecting} onClose={() => setSelecting(false)} />
      {err && (
        <Animated.View entering={enter.fade}>
          <T variant="caption" tone="danger" style={{ fontSize: 11, textAlign: 'right' }}>
            {err}
          </T>
        </Animated.View>
      )}
      {item.local === 'waiting' && <WaitingNote />}
      {item.local === 'failed' && (
        <Animated.View entering={enter.fade}>
          <Press
            accessibilityRole="button"
            accessibilityLabel="Not sent. Send again"
            onPress={() => retry(item.key)}
            scale={0.96}
            hitSlop={8}
            testID="retry-send"
          >
            <T variant="captionMedium" tone="danger" style={{ fontSize: 12, textAlign: 'right' }}>
              Not sent · Tap to retry
            </T>
          </Press>
        </Animated.View>
      )}
    </View>
  );
}

// ── Claude's steps ───────────────────────────────────────────────────────────

const DOT = 9;
const DOT_LEFT = 0;
const STEP_INDENT = 22;

/**
 * One step of Claude's side of the conversation, drawn like the editor: an optional dot on a
 * vertical line that joins consecutive steps. `dotTop` is where the first line of text sits;
 * `joinAbove` and `joinBelow` draw the hairline to the neighbouring steps (through the row gap).
 */
function Step({
  dot,
  pulse,
  dotTop = 7,
  joinAbove,
  joinBelow,
  children,
  testID,
}: {
  dot?: string;
  pulse?: boolean;
  dotTop?: number;
  joinAbove: boolean;
  joinBelow: boolean;
  children: ReactNode;
  testID?: string;
}) {
  const { c } = useTheme();
  const centre = dotTop + DOT / 2;
  return (
    <View style={{ paddingLeft: STEP_INDENT }} testID={testID}>
      {joinAbove && (
        <View
          aria-hidden
          style={{
            position: 'absolute',
            left: DOT_LEFT + 4,
            top: 0,
            height: centre,
            width: 1,
            backgroundColor: c.border,
          }}
        />
      )}
      {joinBelow && (
        <View
          aria-hidden
          style={{
            position: 'absolute',
            left: DOT_LEFT + 4,
            top: centre,
            bottom: -GAP,
            width: 1,
            backgroundColor: c.border,
          }}
        />
      )}
      {dot && (
        <View
          aria-hidden
          style={{
            position: 'absolute',
            left: DOT_LEFT - 3,
            top: dotTop - 3,
            padding: 3,
            borderRadius: 99,
            backgroundColor: c.chatBackground,
          }}
        >
          <Dot color={dot} size={DOT} pulse={pulse} />
        </View>
      )}
      {children}
    </View>
  );
}

type Join = { joinAbove: boolean; joinBelow: boolean };

/**
 * A reply's text. One that streamed in here keeps drawing as it did while written (in blocks)
 * after its final form arrives, so the end of the stream changes nothing on screen.
 */
function ReplyText({ text, live }: { text: string; live: boolean }) {
  const [streamed] = useState(live);
  return streamed ? <StreamingReply text={text} live={live} /> : <Markdown text={text} />;
}

function AssistantMessage({ item, ...join }: { item: Of<'assistant'> } & Join) {
  const agent = useContext(AgentName);
  return (
    // A reply is plain text at full width: no dot, no indent, no line to the steps around it.
    <View>
      <View>
        {/* Long-press for Copy / Select text; moving the finger (a table scrolling) cancels it. */}
        <HoldForMenu text={item.text}>
          <View accessibilityLabel={`${agent}:`}>
            <ReplyText text={item.text} live={!!item.live} />
          </View>
        </HoldForMenu>
        {/* Under the reply: Copy (on the reply that ends a turn, as in the editor) and the time. */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
            marginTop: join.joinBelow ? 2 : 4,
            marginLeft: join.joinBelow ? 0 : -8,
          }}
        >
          {!join.joinBelow && (
            <CopyIconButton value={item.text} label="Copy response" size={40} testID="copy-response" />
          )}
          <T
            variant="caption"
            tone="muted"
            style={{ fontSize: 11, lineHeight: 16, fontVariant: ['tabular-nums'] }}
          >
            {clockTime(item.at)}
          </T>
          {/* What the turn used, beside Copy: input + output tokens (cache reads left out). */}
          {item.tokens && (
            <T
              variant="caption"
              tone="muted"
              testID="turn-tokens"
              accessibilityLabel={`${tokensText(item.tokens.input + item.tokens.output)}: ${item.tokens.input} in, ${item.tokens.output} out`}
              style={{ fontSize: 11, lineHeight: 16, fontVariant: ['tabular-nums'] }}
            >
              {' · '}
              {tokensText(item.tokens.input + item.tokens.output)}
            </T>
          )}
        </View>
      </View>
    </View>
  );
}

const ioRow = { flexDirection: 'row', gap: 12, paddingHorizontal: 10, paddingVertical: 6 } as const;

function IoLabel({ children }: { children: string }) {
  return (
    <T
      variant="caption"
      tone="muted"
      style={{ width: 28, fontFamily: fonts.semibold, fontSize: 10.5, lineHeight: 18.5 }}
    >
      {children}
    </T>
  );
}

/**
 * A tool call as Claude Code shows it. Shell commands get an IN/OUT block (one line of command,
 * the first lines of output, tap for all); other tools a single line: the name, then the file,
 * pattern or URL it used.
 */
function ToolStep({ item, ...join }: { item: Of<'tool'> } & Join) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  const mark = useMark();
  const target = item.target || '';
  const output = item.output ?? '';
  const shell = SHELL_TOOLS.has(item.toolName);
  const block = shell ? !!(target || output) : !!output;
  // Output can be tens of KB (a build log, a file read): folded, only its first lines are laid out.
  const lines = output.split('\n', 4);
  const long = lines.length > 3;
  const preview = lines.slice(0, 3).join('\n').slice(0, 600);
  const more = shell && (target.length > 48 || target.includes('\n') || long);
  const dot = item.state === 'running' ? c.primary : item.state === 'done' ? c.success : c.destructive;
  const outColor = item.state === 'failed' ? c.destructive : c.mutedForeground;
  const outText = (
    <Text selectable style={[MONO, { flex: 1, color: outColor }]} numberOfLines={open ? undefined : 3}>
      {open ? output : preview}
    </Text>
  );
  return (
    <Step dot={dot} pulse={item.state === 'running'} {...join} testID={`tool-${item.state}`}>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
        <T variant="smallMedium" style={{ fontFamily: fonts.semibold, lineHeight: 22 }}>
          {item.toolName}
        </T>
        <View accessibilityLabel={TOOL_STATE[item.state]} />
        {!shell && target && (
          <Text
            numberOfLines={1}
            style={{ flex: 1, fontFamily: fonts.mono, fontSize: 12.5, lineHeight: 22, color: c.toolLink }}
          >
            {mark(target)}
          </Text>
        )}
      </View>
      {block && (
        // The open output scrolls on its own, so it sits outside the tap area: on Android a
        // pressable around a ScrollView takes the touch and the output never scrolls.
        <View style={{ marginTop: 4, borderRadius: radius.sm, backgroundColor: c.chatCard, overflow: 'hidden' }}>
          <Press
            accessibilityRole="button"
            accessibilityState={more ? { expanded: open } : undefined}
            accessibilityLabel={more ? (open ? 'Show less' : 'Show more') : undefined}
            disabled={!more}
            onPress={() => setOpen(!open)}
            scale={0.99}
            dim={false}
            style={{ opacity: 1 }}
          >
            {shell && target && (
              <View style={{ flexDirection: 'row', gap: 12, paddingHorizontal: 10, paddingVertical: 6 }}>
                <IoLabel>IN</IoLabel>
                <Text
                  selectable
                  numberOfLines={open ? undefined : 1}
                  style={[MONO, { flex: 1, color: c.foreground }]}
                >
                  {target}
                </Text>
              </View>
            )}
            {output && !open && (
              <View
                style={[
                  ioRow,
                  {
                    borderTopWidth: shell && target ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: c.border,
                  },
                ]}
              >
                <IoLabel>OUT</IoLabel>
                <View style={{ flex: 1 }}>
                  {outText}
                  {long && (
                    // The fold fades out at its foot (tap shows all).
                    <LinearGradient
                      pointerEvents="none"
                      colors={[alpha(c.chatCard, 0), c.chatCard]}
                      style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 26 }}
                    />
                  )}
                </View>
              </View>
            )}
          </Press>
          {output && open && (
            <Animated.View
              entering={enter.fade}
              style={[
                ioRow,
                { borderTopWidth: shell && target ? StyleSheet.hairlineWidth : 0, borderTopColor: c.border },
              ]}
            >
              <IoLabel>OUT</IoLabel>
              <ScrollView nestedScrollEnabled style={{ flex: 1, maxHeight: 320 }}>
                {outText}
              </ScrollView>
            </Animated.View>
          )}
          {output && open && (
            <Press
              accessibilityRole="button"
              accessibilityState={{ expanded: true }}
              onPress={() => setOpen(false)}
              scale={0.99}
              dim={false}
              style={{
                alignItems: 'center',
                paddingVertical: 6,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: c.border,
              }}
            >
              <T variant="caption" tone="muted">
                Show less
              </T>
            </Press>
          )}
        </View>
      )}
    </Step>
  );
}

const QUESTION_STATE = {
  running: { text: 'Waiting for your answer on the PC', tone: 'primary' },
  done: { text: 'Answered', tone: 'success' },
  failed: { text: 'Declined', tone: 'muted' },
} as const;

/** Claude asking the user something (AskUserQuestion), shown like the question card in VS Code. */
function QuestionCard({ item }: { item: Of<'question'> }) {
  const { c } = useTheme();
  // Answered from this phone: shown at once, until the PC reports the answers itself.
  const mine = useSentAnswers(item.toolUseId);
  const reported = Object.keys(item.answers).length > 0;
  const answers = reported ? item.answers : (mine ?? item.answers);
  const st = QUESTION_STATE[!reported && mine && item.state === 'running' ? 'done' : item.state];
  return (
    <HoldForMenu text={questionsText(item.questions)}>
    <View
      testID="question-card"
      style={{
        borderRadius: radius.lg,
        backgroundColor: c.chatCard,
        paddingHorizontal: 14,
        paddingVertical: 12,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <MessageCircleQuestion size={16} color={c.primary} strokeWidth={2.2} />
        <T variant="smallMedium" style={{ fontFamily: fonts.semibold, fontSize: 13 }}>
          {item.questions.length > 1 ? `${item.questions.length} questions` : 'Question'}
        </T>
        <T
          variant="captionMedium"
          tone={st.tone}
          style={{ marginLeft: 'auto', textAlign: 'right', flexShrink: 1 }}
        >
          {st.text}
        </T>
      </View>
      {item.questions.length === 0 && (
        <T variant="small" tone="muted" style={{ marginTop: 8 }}>
          Claude asked you a question. Update Pocket Agent on the PC to see it here.
        </T>
      )}
      <AskedQuestions questions={item.questions} answers={answers} />
    </View>
    </HoldForMenu>
  );
}

/** Claude's questions with their options (and the chosen answers, once known). */
export function AskedQuestions({
  questions,
  answers = {},
}: {
  questions: AskedQuestion[];
  answers?: Record<string, string>;
}) {
  const { c } = useTheme();
  return (
    <>
      {questions.map((q, qi) => {
        const answer = answers[q.question];
        const { chosen, own } = readAnswer(q, answer);
        return (
          <View key={qi} style={{ marginTop: 12 }}>
            {q.header && (
              <View
                style={{
                  alignSelf: 'flex-start',
                  borderRadius: radius.full,
                  backgroundColor: c.accent,
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  marginBottom: 6,
                }}
              >
                <T variant="captionMedium" style={{ fontSize: 11, color: c.accentForeground }}>
                  {q.header}
                </T>
              </View>
            )}
            <T variant="smallMedium">{q.question}</T>
            {q.multiSelect && (
              <T variant="caption" tone="muted" style={{ marginTop: 2 }}>
                Pick any
              </T>
            )}
            <View style={{ marginTop: 4 }}>
              {q.options.map((o, oi) => {
                const on = chosen.has(o.label);
                return (
                  <View key={o.label}>
                    {oi > 0 && <Divider />}
                    {/* One card: options are rows split by dividers, the chosen one in the accent colour. */}
                    <View style={{ flexDirection: 'row', gap: 10, paddingVertical: 10 }}>
                      <View
                        aria-hidden
                        style={{
                          marginTop: 2,
                          width: 16,
                          height: 16,
                          borderRadius: q.multiSelect ? 4 : 8,
                          borderWidth: 1,
                          borderColor: on ? c.primary : alpha(c.mutedForeground, 0.4),
                          backgroundColor: on ? c.primary : 'transparent',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        {on && <Check size={11} color={c.primaryForeground} strokeWidth={3} />}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <T
                          variant="smallMedium"
                          style={{ fontSize: 13, color: on ? c.primary : c.foreground }}
                          accessibilityLabel={on ? `${o.label} (chosen)` : undefined}
                        >
                          {o.label}
                        </T>
                        {o.description && (
                          <T
                            variant="caption"
                            style={{ marginTop: 2, color: on ? c.primary : c.mutedForeground }}
                          >
                            {o.description}
                          </T>
                        )}
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
            {own && (
              <T variant="caption" style={{ marginTop: 8 }}>
                <T variant="caption" tone="muted">
                  Your answer:{' '}
                </T>
                {own}
              </T>
            )}
          </View>
        );
      })}
    </>
  );
}

/** A permission is its own card at full width: no dot or line to the steps around it. */
function PermissionRow({ item }: { item: Of<'permission'> }) {
  return <PermissionMessage item={item} />;
}

function PermissionMessage({ item }: { item: Of<'permission'> }) {
  const { c } = useTheme();
  const agent = useContext(AgentName);
  const [open, setOpen] = useState(false);
  const { heading, status, shell, hasDisclosure, openLabel, closeLabel } = permissionMessage(item, agent);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View
      style={{
        borderRadius: radius.lg,
        backgroundColor: c.chatCard,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
        <ShieldAlert size={16} color={c.warning} style={{ marginTop: 2 }} />
        <T variant="smallMedium" numberOfLines={hasDisclosure && !open ? 3 : undefined} style={{ flex: 1 }}>
          {heading}
        </T>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingLeft: 24 }}>
        <T variant="captionMedium" tone={status.tone}>
          {status.label}
        </T>
        {hasDisclosure && (
          <Press
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen((value) => !value)}
            hitSlop={6}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 3, paddingVertical: 5 }}
          >
            <T variant="captionMedium" tone="muted">
              {open ? closeLabel : openLabel}
            </T>
            <Chevron size={14} color={c.mutedForeground} />
          </Press>
        )}
      </View>
      {open && !!item.target && (
        <View style={{ gap: 4 }}>
          <CodeBlock text={item.target} shell={shell} maxHeight={160} />
          <View style={{ alignSelf: 'flex-end' }}>
            <CopyIconButton value={item.target} label={shell ? 'Copy command' : 'Copy details'} />
          </View>
        </View>
      )}
    </View>
  );
}

function Pill({
  children,
  tone = 'muted',
}: {
  children: ReactNode;
  tone?: 'muted' | 'danger' | 'success';
}) {
  const { c } = useTheme();
  // A quiet line, like a messenger's system note: only a failure takes a colour.
  const ink = tone === 'danger' ? alpha(c.destructive, 0.85) : alpha(c.mutedForeground, 0.85);
  return (
    <View style={{ alignItems: 'center', paddingVertical: 2 }}>
      <T variant="caption" center numberOfLines={2} style={{ maxWidth: '88%', color: ink }}>
        {children}
      </T>
    </View>
  );
}

function DaySeparator({ at }: { at: string }) {
  return <LabelSeparator label={dayLabel(at)} />;
}

// ── Typing indicator ─────────────────────────────────────────────────────────

const VERBS = [
  'Churning',
  'Perusing',
  'Forming',
  'Herding',
  'Cooking',
  'Pondering',
  'Brewing',
  'Mulling',
  'Crafting',
  'Tinkering',
  'Percolating',
  'Conjuring',
  'Simmering',
  'Whirring',
  'Ruminating',
  'Noodling',
  'Musing',
  'Computing',
  'Spinning',
  'Wrangling',
  'Marinating',
  'Synthesizing',
];

function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * One step of typing `to` over `from`: `i` letters are already the new word. The new letters replace
 * the old ones from the left; once it is all typed, what is left of a longer old word goes at once.
 */
export function typeOver(from: string, to: string, i: number): string {
  return i >= to.length ? to : to.slice(0, i) + from.slice(i);
}

/** Per typed letter. */
const TYPE_STEP_MS = 90;
/** The cursor goes back to the start this long before the next word is typed. */
const TYPE_RETURN_MS = 200;

const SHIMMER_MS = 2200;
const SHIMMER_WIDTH = 3.5;

function ShimmerLetter({
  char,
  index,
  count,
  progress,
  base,
  light,
  textStyle,
}: {
  char: string;
  index: number;
  count: number;
  progress: SharedValue<number>;
  base: string;
  light: string;
  textStyle?: TextStyle;
}) {
  const style = useAnimatedStyle(() => {
    // The highlight travels left to right, from before the first letter to past the last.
    const pos = progress.get() * (count + 2 * SHIMMER_WIDTH) - SHIMMER_WIDTH;
    const t = Math.max(0, 1 - Math.abs(index - pos) / SHIMMER_WIDTH);
    return { color: interpolateColor(t, [0, 1], [base, light]) };
  });
  return (
    <Animated.Text style={[{ fontFamily: fonts.medium, fontSize: 14, lineHeight: 20 }, textStyle, style]}>
      {char}
    </Animated.Text>
  );
}

/** The block cursor's width. */
const CURSOR_W = 7.5;

/**
 * A terminal's block cursor: a solid rounded rectangle in the accent. Solid while typing; resting,
 * it blinks softly (still when motion is reduced).
 */
function BlockCursor({ blink }: { blink: boolean }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const on = useSharedValue(1);
  useEffect(() => {
    if (!blink || reduce) {
      cancelAnimation(on);
      on.set(1);
      return;
    }
    on.set(
      withRepeat(
        withSequence(
          withDelay(450, withTiming(0.15, { duration: 160, easing: Easing.out(Easing.quad) })),
          withDelay(300, withTiming(1, { duration: 160, easing: Easing.out(Easing.quad) })),
        ),
        -1,
      ),
    );
    return () => cancelAnimation(on);
  }, [blink, reduce, on]);
  const style = useAnimatedStyle(() => ({ opacity: on.value }));
  return (
    <Animated.View
      style={[
        { width: CURSOR_W, height: 15, borderRadius: 1.5, backgroundColor: c.primary },
        style,
      ]}
    />
  );
}

/** `a` mixed with `b`: `t` of `a`, the rest `b` (both `#rrggbb`), like CSS color-mix. */
function mix(a: string, b: string, t: number): string {
  const x = Number.parseInt(a.slice(1), 16);
  const y = Number.parseInt(b.slice(1), 16);
  const ch = (s: number) => Math.round(((x >> s) & 255) * t + ((y >> s) & 255) * (1 - t));
  return `rgb(${ch(16)}, ${ch(8)}, ${ch(0)})`;
}

/** One pass of the colour wave through a letter. */
const WAVE_MS = 2000;
/** How far behind its left neighbour each letter lights up. */
const WAVE_STEP_MS = 90;
/** How high a newly typed letter hops, as a share of the font size. */
const WAVE_HOP = 0.1;
const WAVE_FONT = 14;

/**
 * A letter of the working verb. A colour wave runs through the word from left to right: each
 * letter brightens to full orange a quarter of the way through its 2s cycle and settles back to
 * dim by halfway, 90ms after the letter before it. A newly typed letter hops once, up and down.
 */
function WaveLetter({
  char,
  index,
  clock,
  dim,
  bright,
}: {
  char: string;
  index: number;
  clock: SharedValue<number>;
  dim: string;
  bright: string;
}) {
  const reduce = useReducedMotion();
  const hop = useSharedValue(0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (reduce || char === ' ') return;
    const half = { duration: 130, easing: Easing.inOut(Easing.ease) };
    hop.set(withSequence(withTiming(1, half), withTiming(0, half)));
  }, [char, reduce, hop]);
  const style = useAnimatedStyle(() => {
    if (reduce) return { color: dim };
    const ms = clock.get() * WAVE_MS - index * WAVE_STEP_MS;
    const phase = (((ms % WAVE_MS) + WAVE_MS) % WAVE_MS) / WAVE_MS;
    // dim at 0%, bright at 25%, dim again at 50%, resting until the next pass.
    const up = phase < 0.25 ? phase / 0.25 : phase < 0.5 ? (0.5 - phase) / 0.25 : 0;
    const t = up * up * (3 - 2 * up); // ease-in-out on each half
    return {
      color: interpolateColor(t, [0, 1], [dim, bright]),
      transform: [{ translateY: -WAVE_HOP * WAVE_FONT * hop.get() }],
    };
  });
  return (
    <Animated.Text style={[{ fontFamily: fonts.medium, fontSize: WAVE_FONT, lineHeight: 20 }, style]}>
      {char}
    </Animated.Text>
  );
}

/** The working verb with its colour wave, and the block cursor at `cursor` (the end when null). */
function ShimmerText({ text, cursor }: { text: string; cursor: number | null }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const clock = useSharedValue(0);
  useEffect(() => {
    if (reduce) return;
    clock.set(withRepeat(withTiming(1, { duration: WAVE_MS, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(clock);
  }, [reduce, clock]);
  // Resting letters are the primary orange itself; the wave lights them up to a bright, light orange.
  const dim = c.primary;
  const bright = mix(c.primary, '#ffffff', 0.45);
  const letters = [...text];
  const at = cursor === null ? letters.length : Math.min(cursor, letters.length);
  // One keyed list with the cursor in it: a letter keeps its view as the cursor passes it (two lists
  // remounted every letter the cursor crossed, so only the first letter ever hopped).
  const row: ReactNode[] = letters.map((ch, i) => (
    <WaveLetter key={`l${i}`} char={ch} index={i} clock={clock} dim={dim} bright={bright} />
  ));
  // The cursor sits over the next letter instead of pushing it aside (no width of its own), so the
  // word never shifts as it moves; room is kept at the end for it to rest after the word.
  row.splice(
    at,
    0,
    <View key="cursor" style={{ marginRight: -CURSOR_W, zIndex: 1 }}>
      <BlockCursor blink={cursor === null} />
    </View>,
  );
  return (
    <View aria-hidden style={{ flexDirection: 'row', alignItems: 'center', paddingRight: CURSOR_W }}>
      {row}
    </View>
  );
}

/** Letters shown before a running label is cut off (each shimmering letter is its own view). */
const SHIMMER_LABEL_MAX = 56;

/** A one-line muted label with the light sweeping across it, for something still going. */
function ShimmerLabel({ text, size = 14 }: { text: string; size?: number }) {
  const { c, dark } = useTheme();
  const reduce = useReducedMotion();
  const progress = useSharedValue(0);
  useEffect(() => {
    if (reduce) return;
    progress.set(withRepeat(withTiming(1, { duration: SHIMMER_MS, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(progress);
  }, [reduce, progress]);
  const letters = [...(text.length > SHIMMER_LABEL_MAX ? `${text.slice(0, SHIMMER_LABEL_MAX - 1).trimEnd()}…` : text)];
  if (reduce) {
    return (
      <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1, fontSize: size }}>
        {text}
      </T>
    );
  }
  return (
    <View accessible accessibilityLabel={text} style={{ flexDirection: 'row', flexShrink: 1, overflow: 'hidden' }}>
      {letters.map((ch, i) => (
        <ShimmerLetter
          key={i}
          char={ch}
          index={i}
          count={letters.length}
          progress={progress}
          base={c.mutedForeground}
          light={dark ? '#ffffff' : c.foreground}
          textStyle={{ fontFamily: fonts.regular, fontSize: size, lineHeight: Math.round(size * 1.43) }}
        />
      ))}
    </View>
  );
}

/** Only while the PC reports the agent starting or working: a message on its way says so itself. */
export type TypingKind = 'working' | 'starting';

const TYPING_PIP: Record<TypingKind, PipState> = {
  starting: 'hatch',
  // At the bottom of the chat, while the agent works, Pip keeps morphing through shapes.
  working: 'working',
};

/** Pip's pose for a live run: the thinking dots while it runs, "!" when it asks. */
const PHASE_PIP: Record<ExecutionPhase, PipState> = {
  thinking: 'thinking',
  searching: 'thinking',
  writing: 'thinking',
  running: 'thinking',
  asking: 'alert',
};

const RUN_PIP = 26;
/** How far the slot pokes out: the margins that pull Pip into the line. */
const RUN_PIP_LEFT = -4;
const RUN_GAP = 6;

/**
 * A live run's Pip. When the run ends it fades and shrinks while its slot closes, so the line slides
 * over smoothly instead of jumping.
 */
function RunPip({ state }: { state: PipState | null }) {
  const reduce = useReducedMotion();
  const [last, setLast] = useState(state);
  if (state && state !== last) setLast(state);
  const open = useSharedValue(state ? 1 : 0);
  const [shown, setShown] = useState(!!state);
  if (state && !shown) setShown(true);
  useEffect(() => {
    const ms = reduce ? 0 : dur.enter;
    open.set(withTiming(state ? 1 : 0, { duration: ms, easing: state ? ease.out : ease.move }));
    if (state) return;
    const gone = setTimeout(() => setShown(false), ms + 40);
    return () => clearTimeout(gone);
  }, [state, open, reduce]);
  const style = useAnimatedStyle(() => {
    const k = open.get();
    return {
      width: RUN_PIP * k,
      marginLeft: RUN_PIP_LEFT * k,
      // The row's gap stays until the slot is gone: take it back as the slot closes.
      marginRight: -RUN_GAP * (1 - k),
      opacity: k,
      transform: [{ scale: 0.5 + 0.5 * k }],
    };
  });
  if (!shown || !last) return null;
  return (
    <Animated.View style={[{ height: RUN_PIP, marginVertical: -6, alignItems: 'center', justifyContent: 'center' }, style]}>
      <View style={{ width: RUN_PIP, height: RUN_PIP }}>
        <Pip size={RUN_PIP} state={last} after="thinking" />
      </View>
    </Animated.View>
  );
}

/**
 * "Churning… (12s)": the pixel spinner, a verb typed over the last one every few seconds and
 * shimmering text while the agent works. All the ticking lives here, so the conversation itself
 * never re-renders for it.
 */
export function TypingIndicator({ kind, since }: { kind: TypingKind; since: string | null }) {
  const agent = useContext(AgentName);
  const reduce = useReducedMotion();
  const [mounted] = useState(() => Date.now());
  const [now, setNow] = useState(mounted);
  const start = Math.min(Date.parse(since ?? '') || mounted, now);
  // What is on screen: mid-change it is part new word, part old.
  const [shown, setShown] = useState(() => VERBS[Math.floor(Math.random() * VERBS.length)]!);
  /** The verb being shown or typed towards. */
  const current = useRef(shown);
  /** Where the cursor is while a word is being typed; null when it rests at the end. */
  const [cursor, setCursor] = useState<number | null>(null);

  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 1000);
    let typing: ReturnType<typeof setInterval> | undefined;
    let back: ReturnType<typeof setTimeout> | undefined;
    // Every few seconds the next verb is typed over the current one, like a typewriter.
    const words = setInterval(() => {
      const from = current.current;
      let to = from;
      while (to === from) to = VERBS[Math.floor(Math.random() * VERBS.length)]!;
      current.current = to;
      if (reduce) return setShown(to);
      clearInterval(typing);
      clearTimeout(back);
      // The cursor goes back to the start, then types the new word over the old one letter by letter
      // (each new letter hops once), standing just after what it has typed.
      setCursor(0);
      back = setTimeout(() => {
        let i = 0;
        typing = setInterval(() => {
          i += 1;
          setShown(typeOver(from, to, i));
          setCursor(i >= to.length ? null : i);
          if (i >= to.length) clearInterval(typing);
        }, TYPE_STEP_MS);
      }, TYPE_RETURN_MS);
    }, 3500);
    return () => {
      clearInterval(clock);
      clearInterval(words);
      clearInterval(typing);
      clearTimeout(back);
    };
  }, [reduce]);

  const word = kind === 'starting' ? 'Starting' : shown;
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={`${agent} is working`}
      testID="typing-indicator"
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 }}
    >
      {/* Pip hatches as a session starts, then morphs through shapes as it works. */}
      <View style={{ marginVertical: -6, marginLeft: -4 }}>
        <Pip size={30} state={TYPING_PIP[kind]} after="working" />
      </View>
      <ShimmerText text={word} cursor={kind === 'starting' ? null : cursor} />
      <T variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
        ({elapsed(now - start)})
      </T>
    </View>
  );
}

// ── The list ─────────────────────────────────────────────────────────────────

type Row =
  | { type: 'day'; key: string; at: string }
  | { type: 'item'; key: string; item: ChatItem; joinAbove: boolean; joinBelow: boolean }
  | { type: 'typing'; key: 'typing'; kind: TypingKind; since: string | null };

/** Part of the agent's turn (a reply, or a step of its work). */
const inTurn = (i: ChatItem) =>
  i.kind === 'assistant' ||
  i.kind === 'permission' ||
  i.kind === 'question' ||
  i.kind === 'activity' ||
  isStep(i);
/** Drawn as a step, with a dot on the line joining it to its neighbours. */
const isStep = (i: ChatItem) => i.kind === 'tool' || i.kind === 'thought';

/**
 * The conversation as list rows: a separator whenever the day changes, consecutive steps joined by
 * the hairline, the typing indicator after the last thing said, and queued messages under it all
 * (Claude is still on an earlier one). While a chat starts, its first messages come first, with the
 * indicator under them, timed from them.
 */
function buildRows(items: ChatItem[], typing: TypingKind | null): Row[] {
  const notTaken = waitingMessages(items);
  const queued = items.filter((i): i is Of<'user'> => notTaken.has(i.key));
  const said = queued.length ? items.filter((i) => !notTaken.has(i.key)) : items;
  const rows: Row[] = [];
  let lastDay: number | null = null;
  for (let i = 0; i < said.length; i++) {
    const item = said[i]!;
    const day = daysAgo(item.at);
    const newDay = day !== lastDay;
    if (newDay) {
      rows.push({ type: 'day', key: `day-${item.key}`, at: item.at });
      lastDay = day;
    }
    const next = said[i + 1];
    const prev = rows[rows.length - 1];
    rows.push({
      type: 'item',
      key: item.key,
      item,
      joinAbove: isStep(item) && !newDay && !!prev && prev.type === 'item' && isStep(prev.item),
      // On a reply, `joinBelow` means the turn goes on after it (Copy is only on the last reply).
      // A question or permission card after it doesn't count: the reply keeps its Copy.
      joinBelow:
        item.kind === 'assistant'
          ? !!next &&
            inTurn(next) &&
            next.kind !== 'question' &&
            next.kind !== 'permission' &&
            daysAgo(next.at) === day
          : isStep(item) && !!next && isStep(next) && daysAgo(next.at) === day,
    });
  }
  const typingRow = (since: string | null): Row[] =>
    typing ? [{ type: 'typing', key: 'typing', kind: typing, since }] : [];
  // Sent but not picked up yet: these stay under everything until Claude takes them.
  const waiting = queued.map((item): Row => ({
    type: 'item',
    key: item.key,
    item,
    joinAbove: false,
    joinBelow: false,
  }));
  // A new chat starting on the PC: Claude is on none of the messages yet, so they come first and the
  // indicator under them (not above the first message of a new chat).
  if (typing === 'starting') {
    rows.push(...waiting, ...typingRow(queued.at(-1)?.at ?? null));
  } else {
    rows.push(...typingRow([...said].reverse().find((i) => i.kind === 'user')?.at ?? null), ...waiting);
  }
  return rows;
}

function RowContent({ row }: { row: Row }) {
  const { c } = useTheme();
  const agent = useContext(AgentName);
  switch (row.type) {
    case 'day':
      return <DaySeparator at={row.at} />;
    case 'typing':
      return <TypingIndicator kind={row.kind} since={row.since} />;
  }
  const { item, joinAbove, joinBelow } = row;
  const join = { joinAbove, joinBelow };
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />;
    case 'assistant':
      return <AssistantRow item={item} {...join} />;
    case 'activity':
      return <ActivityRow item={item} />;
    case 'tool':
      return <ToolStep item={item} {...join} />;
    case 'thought':
      return (
        <Step dot={alpha(c.mutedForeground, 0.3)} {...join} testID="thought">
          <HoldForMenu text={item.text}>
            <T variant="small" tone="muted" style={{ fontSize: 13.5, lineHeight: 22 }}>
              <Mark text={item.text} />
            </T>
          </HoldForMenu>
        </Step>
      );
    case 'question':
      return <QuestionCard item={item} />;
    case 'permission':
      return <PermissionRow item={item} />;
    case 'connector':
      return <ConnectorRequestRow item={item} />;
    case 'control':
      return <Pill>{controlText(item.command, agent)}</Pill>;
    case 'notice':
      return <Pill tone={item.tone}>{item.text}</Pill>;
    case 'summary':
      return <TurnSummary item={item} />;
  }
}

function AssistantRow({ item, ...join }: { item: Of<'assistant'> } & Join) {
  const mail = emailDraftParts(item.text);
  if (!mail) return <AssistantMessage item={item} {...join} />;
  return (
    <View style={{ gap: 12 }}>
      {mail.before && <Markdown text={mail.before} />}
      <EmailCard draft={mail.draft} messageId={item.key} />
      {mail.after && <Markdown text={mail.after} />}
    </View>
  );
}

function ActivityTool({ item }: { item: Of<'tool'> }) {
  const [expanded, setExpanded] = useState(false);
  const { c } = useTheme();
  const failed = item.state === 'failed';
  const { phase } = executionToolIndicator(item.toolName);
  const ActionIcon =
    phase === 'running'
      ? Terminal
      : phase === 'writing'
        ? Pencil
        : phase === 'searching'
          ? FileSearch
          : Wrench;
  const statusColor =
    item.state === 'running' ? c.mutedForeground : item.state === 'done' ? c.success : c.destructive;
  // A connection's tool: its icon (or name) and the tool's own name, not `mcp__pa_<id>__<tool>`.
  const bridge = bridgeToolOf(item.toolName);
  return (
    <View style={{ gap: 6 }}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`${item.toolName}, ${TOOL_STATE[item.state]}${item.target ? `, ${item.target}` : ''}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 7 }}
      >
        {bridge ? (
          <View style={{ marginTop: 1 }}>
            <ConnectorMarks handles={[bridge.connection]} size={20} />
          </View>
        ) : (
          <ActionIcon color={statusColor} size={18} style={{ marginTop: 2 }} />
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T variant="smallMedium" tone={failed ? 'danger' : undefined}>
            {bridge ? bridge.tool.replace(/_/g, ' ') : item.toolName}
            {failed ? ' (failed)' : ''}
          </T>
          {!!item.target && (
            <T variant="small" tone="muted" numberOfLines={expanded ? undefined : 2}>
              {item.target}
            </T>
          )}
        </View>
      </Press>
      {expanded && (
        <View style={{ gap: 8, paddingLeft: 28 }}>
          {item.input && (
            <Text selectable style={[MONO, { color: c.foreground }]}>
              {item.input}
            </Text>
          )}
          {item.output && (
            <Text selectable style={[MONO, { color: failed ? c.destructive : c.foreground }]}>
              {item.output}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

/** A link a command printed: tap opens it, a long press copies it. Quiet unless it asks for you. */
function RunLink({ url, action }: { url: string; action?: boolean }) {
  const { c } = useTheme();
  const shown = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const press = {
    accessibilityRole: 'link' as const,
    accessibilityLabel: `Open ${shown}`,
    accessibilityHint: 'Long press to copy',
    onPress: () => void Linking.openURL(url).catch(() => undefined),
    onLongPress: () => void Clipboard.setStringAsync(url).catch(() => undefined),
  };
  if (!action)
    return (
      <Press {...press} hitSlop={6} style={{ flexDirection: 'row', alignItems: 'center', gap: 5, maxWidth: '100%' }}>
        <ExternalLink size={12} color={c.primary} strokeWidth={2.2} />
        <T variant="caption" numberOfLines={1} style={{ color: c.primary, flexShrink: 1 }}>
          {shown}
        </T>
      </Press>
    );
  return (
    <Press
      {...press}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        maxWidth: '100%',
        borderRadius: radius.md,
        backgroundColor: c.muted,
        paddingHorizontal: 10,
        paddingVertical: 7,
      }}
    >
      <ExternalLink size={14} color={c.foreground} strokeWidth={2.2} />
      <T variant="smallMedium" style={{ flexShrink: 0 }}>
        Open link
      </T>
      <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
        {shown}
      </T>
    </Press>
  );
}

/** One run's steps in the activity sheet: from the run itself, or fetched once the sheet opens. */
function ActivitySteps({ item, open }: { item: Of<'activity'>; open: boolean }) {
  const target = item.detail;
  const detail = useQuery({
    queryKey: ['chat-activity', target?.sessionId, target?.turnId, target?.version],
    enabled: open && !!target,
    staleTime: Infinity,
    queryFn: ({ signal }) => apiRequest(activityDetailPath(target!), ChatActivityDetail, { signal }),
  });
  const steps = target ? (detail.data ? projectedActivitySteps(detail.data) : []) : item.steps;
  return (
    <>
      {target && detail.isPending && (
        <T variant="small" tone="muted">
          Loading activity…
        </T>
      )}
      {target && detail.isError && <Button label="Retry activity" onPress={() => void detail.refetch()} />}
      {steps.map((step) =>
        step.kind === 'tool' ? (
          <ActivityTool key={step.key} item={step} />
        ) : step.kind === 'permission' ? (
          <PermissionMessage key={step.key} item={step} />
        ) : (
          <T
            key={step.key}
            variant="small"
            tone={step.kind === 'notice' && step.tone === 'danger' ? 'danger' : 'muted'}
          >
            {executionStepText(step)}
          </T>
        ),
      )}
    </>
  );
}

function ActivityRow({ item }: { item: Of<'activity'> }) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  // Folded runs (groupConnectorRuns): the row says how the last one is doing.
  const last = item.parts?.at(-1)?.activity ?? item;
  const indicator = item.indicator ?? executionIndicator(last);
  const status = indicator?.label ?? (item.state === 'failed' ? 'Failed' : 'Completed');
  const connectors = item.connectors ?? [];
  // With the connections' icons in front, "24 tool calls" reads as "24 calls".
  const title = connectors.length ? item.title.replace(/ tool call/g, ' call') : item.title;
  // Only a run that ended in failure says why under it; a step that failed and was fixed is history.
  const errorPreview =
    item.state === 'failed' ? item.errorPreview?.replace(/^Exit code (?:-?\d+|\?)$/i, '') : undefined;
  return (
    <>
      <Press
        testID="execution-activity"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        hitSlop={4}
        style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', paddingVertical: 6, gap: 6 }}
      >
        {/* One quiet line, as in ChatGPT or Claude: what it did, and a way in. */}
        <RunPip state={indicator ? PHASE_PIP[indicator.phase] : null} />
        <ConnectorMarks handles={connectors} size={18} />
        {/* The agent's words for what it is doing ("Run the tests"); else "Running code…", "Ran 2 commands". */}
        {indicator ? (
          <ShimmerLabel text={item.description ?? indicator.label} />
        ) : (
          <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {item.description ?? title}
          </T>
        )}
        {!indicator && item.failed > 0 && (
          <T variant="small" style={{ color: alpha(c.destructive, 0.85) }}>
            · {item.failed} failed
          </T>
        )}
        <ChevronRight color={alpha(c.mutedForeground, 0.7)} size={14} />
      </Press>
      {/* What the fold must not hide: the latest note, why it failed, how it ended, a link to open. */}
      {(!!item.note || !!errorPreview || !!item.result || !!item.actionLink || !!item.links?.length) && (
        <View style={{ gap: 6, paddingBottom: 4, alignItems: 'flex-start' }}>
          {!!item.note && (
            <T variant="caption" tone="muted" numberOfLines={2} testID="activity-note" style={{ maxWidth: '100%' }}>
              {item.note}
            </T>
          )}
          {!!errorPreview && (
            <T variant="caption" numberOfLines={1} style={{ maxWidth: '100%', color: alpha(c.destructive, 0.85) }}>
              {errorPreview}
            </T>
          )}
          {!!item.result && (
            <T variant="caption" tone="muted" numberOfLines={1} selectable style={{ maxWidth: '100%' }}>
              {item.result}
            </T>
          )}
          {!!item.actionLink && <RunLink url={item.actionLink} action />}
          {item.links?.map((url) => <RunLink key={url} url={url} />)}
        </View>
      )}
      <Sheet open={open} onClose={() => setOpen(false)} title={title} description={status}>
        <ScrollView
          style={{ maxHeight: 480 }}
          contentContainerStyle={{ gap: 10 }}
          keyboardShouldPersistTaps="handled"
        >
          {item.parts ? (
            // Every run in order, with the notes written before it as the agent wrote them.
            item.parts.map((part) => (
              <Fragment key={part.activity.key}>
                {part.notes.map((note) => (
                  <T key={note.key} variant="small" testID="activity-part-note">
                    {note.text}
                  </T>
                ))}
                <ActivitySteps item={part.activity} open={open} />
              </Fragment>
            ))
          ) : (
            <ActivitySteps item={item} open={open} />
          )}
        </ScrollView>
      </Sheet>
    </>
  );
}

/** Where a path ends: its file name, and the folder it is in (short). */
function splitPath(p: string): { name: string; dir: string } {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return { name: parts.at(-1) ?? p, dir: parts.slice(-3, -1).join('/') };
}

/**
 * Claude finished a turn: how long it took, the files it changed and the commands it ran, at a
 * glance (the steps themselves are above). A long file list folds.
 */
/**
 * Pip on a finished turn: proud when it all worked, confused when steps failed. A summary that has
 * just arrived celebrates once (a burst of dots); history is simply there and stays still.
 */
function SummaryPip({ at, failed }: { at: string; failed: boolean }) {
  const [fresh, setFresh] = useState(() => Date.now() - Date.parse(at) < 8000);
  useEffect(() => {
    if (!fresh) return;
    const timer = setTimeout(() => setFresh(false), 3200);
    return () => clearTimeout(timer);
  }, [fresh]);
  return (
    <View style={{ margin: -4 }}>
      <Pip
        size={24}
        face={failed ? 'confused' : 'proud'}
        state={fresh && !failed ? 'burst' : 'idle'}
        live={fresh}
      />
    </View>
  );
}

function TurnSummary({ item }: { item: Of<'summary'> }) {
  const agent = useContext(AgentName);
  const { c, dark } = useTheme();
  const [open, setOpen] = useState(false);
  const [first, ...rest] = summaryParts(item);
  const FOLDED = 3;
  const shown = open ? item.files : item.files.slice(0, FOLDED);
  const more = item.files.length - shown.length;
  return (
    <View
      testID="turn-summary"
      accessibilityLabel={`${agent} finished: ${summaryParts(item).join(', ')}`}
      style={{
        borderRadius: radius.xl,
        borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
        borderColor: c.border,
        backgroundColor: c.chatCard,
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <SummaryPip at={item.at} failed={item.failed > 0} />
        <T variant="smallMedium" style={{ flexShrink: 0 }}>
          Done in {first}
        </T>
        {rest.length > 0 && (
          <T variant="small" tone="muted" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            · {rest.join(' · ')}
          </T>
        )}
      </View>
      {shown.length > 0 && (
        <View style={{ gap: 4, paddingLeft: 24 }}>
          {shown.map((f) => {
            const { name, dir } = splitPath(f);
            return (
              <Text
                key={f}
                numberOfLines={1}
                style={{ fontFamily: fonts.mono, fontSize: 12.5, lineHeight: 18 }}
              >
                <Text style={{ color: c.foreground }}>{name}</Text>
                {dir ? <Text style={{ color: c.mutedForeground }}>{`  ${dir}`}</Text> : null}
              </Text>
            );
          })}
          {(more > 0 || open) && item.files.length > FOLDED && (
            <Press
              accessibilityRole="button"
              onPress={() => setOpen((o) => !o)}
              hitSlop={6}
              style={{ alignSelf: 'flex-start', marginTop: 2 }}
            >
              <T variant="captionMedium" tone="primary">
                {open ? 'Show less' : `${more} more`}
              </T>
            </Press>
          )}
        </View>
      )}
    </View>
  );
}

/** A row that arrives while the chat is open rises into place (the list is inverted: up is -y). */
const arrive = (index: number) =>
  FadeInUp.duration(dur.enter + 40)
    .easing(ease.out)
    .delay(Math.min(index, 8) * STAGGER)
    .withInitialValues({ opacity: 0, transform: [{ translateY: -12 }] });

/**
 * Whether two plain values (rows built from API data: objects, arrays, strings, numbers) hold the
 * same thing. Every refresh rebuilds the rows; this lets a row that didn't change skip its render.
 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/** One row of the list; a row that arrived after the first render rises into place. */
/** Text with the searched words marked (for a spot that isn't a component of its own). */
function Mark({ text }: { text: string }) {
  return <>{useMark()(text)}</>;
}

/** A search in the chat: the rows that match, and the one being shown. */
type Hit = 'current' | 'match' | undefined;

const ListRow = memo(
  function ListRow({
    row,
    fresh,
    hit,
    anchor,
  }: {
    row: Row;
    fresh: number | undefined;
    hit: Hit;
    /** The found word's anchor (only in the match the search went to). */
    anchor?: (node: ComponentRef<typeof View> | null) => () => void;
  }) {
    const { c } = useTheme();
    // The match the search went to lights up, then fades: the marked words stay.
    const glow = useSharedValue(0);
    useEffect(() => {
      if (hit !== 'current') return;
      glow.set(1);
      glow.set(withDelay(700, withTiming(0, { duration: 900, easing: ease.out })));
    }, [hit, glow]);
    const flash = useAnimatedStyle(() => ({ opacity: glow.value }));
    return (
      <Animated.View
        entering={fresh === undefined ? undefined : arrive(fresh)}
        style={{
          paddingHorizontal: PAD,
          paddingBottom: row.type === 'item' && isQueued(row.item) ? 12 : GAP,
        }}
        testID={hit === 'current' ? 'search-current' : undefined}
      >
        {hit === 'current' && (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: 'absolute',
                left: PAD - 8,
                right: PAD - 8,
                top: -4,
                bottom: GAP - 4,
                borderRadius: radius.lg,
                backgroundColor: alpha(c.primary, 0.18),
              },
              flash,
            ]}
          />
        )}
        {anchor ? (
          <MatchAnchor.Provider value={anchor}>
            <RowContent row={row} />
          </MatchAnchor.Provider>
        ) : (
          <RowContent row={row} />
        )}
      </Animated.View>
    );
  },
  (a, b) => a.fresh === b.fresh && a.hit === b.hit && a.anchor === b.anchor && same(a.row, b.row),
);

const rowKey = (row: Row) => row.key;
const NEAR_BOTTOM = 80;

/**
 * The scrolling conversation, as a messenger draws it: an inverted list, so it opens on the newest
 * message and rows lay out in place (no measuring pass that shuffles them). At the bottom, new
 * messages come into view; scrolled up, it stays put and offers a jump back.
 */
export function ChatMessages({
  items,
  typing,
  header,
  footer,
  bottomInset = 0,
  jumpKey = 0,
  focusKey,
  search,
  onOlder,
}: {
  items: ChatItem[];
  typing: TypingKind | null;
  header?: ReactNode;
  footer?: ReactNode;
  /** Room left under the last message (what floats over the list: the message box). */
  bottomInset?: number;
  /** Changes when the user sends a message: the list goes back to the newest message. */
  jumpKey?: number;
  /** A row to bring into view once it is there (back in the chat at a card after leaving the app). */
  focusKey?: string;
  /** Searching in the chat: the matching items' keys, and the one to show (scrolled to). */
  search?: { query: string; matches: ReadonlySet<string>; current: string | null };
  onOlder?: () => void;
}) {
  const { c, dark } = useTheme();
  // Newest first: the inverted list draws index 0 at the bottom.
  const rows = useMemo(() => buildRows(groupConnectorRuns(items), typing).reverse(), [items, typing]);
  const list = useRef<FlatList<Row>>(null);
  const atBottom = useRef(true);

  // The room under the newest message follows the floating message box: when it grows (one-tap
  // replies arriving, a longer message) the conversation glides up with it, on the box's own
  // curve, instead of jumping. The first measure just sets it.
  const roomHeight = useSharedValue(bottomInset + 44);
  const measured = useRef(bottomInset > 0);
  useEffect(() => {
    const to = bottomInset + 44;
    if (!measured.current) {
      measured.current = bottomInset > 0;
      roomHeight.set(to);
      return;
    }
    roomHeight.set(withTiming(to, { duration: dur.enter, easing: ease.move }));
  }, [bottomInset, roomHeight]);
  const room = useAnimatedStyle(() => ({ height: roomHeight.value }));
  const scrolled = useRef(false);
  const [away, setAway] = useState(false);

  // Only messages that arrive after the first render animate in; the history is just there.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSettled(true), 400);
    return () => clearTimeout(t);
  }, []);
  const [seen, setSeen] = useState(() => new Set(rows.map(rowKey)));
  const [fresh, setFresh] = useState<ReadonlyMap<string, number>>(() => new Map());
  const unseen = rows.filter((r) => !seen.has(r.key));
  if (unseen.length) {
    const nextSeen = new Set(seen);
    const nextFresh = new Map(fresh);
    // Oldest of the new ones first, so a group arrives in reading order.
    [...unseen].reverse().forEach((r, i) => {
      nextSeen.add(r.key);
      if (settled) nextFresh.set(r.key, i);
    });
    setSeen(nextSeen);
    setFresh(nextFresh);
  }
  useEffect(() => {
    if (!fresh.size) return;
    const t = setTimeout(() => setFresh(new Map()), 1500);
    return () => clearTimeout(t);
  }, [fresh]);

  // Pinned to the newest message until the user scrolls away themselves. Rows, the typing line or
  // the room under the list changing size would otherwise push the bottom out of view: keeping the
  // visible rows in place (maintainVisibleContentPosition) moves the offset off 0 on its own.
  const offset = useRef(0);
  const stick = useRef(true);
  const dragging = useRef(false);
  // An animated jump to the bottom is under way: let it glide instead of snapping.
  const gliding = useRef(0);
  // Just sent: the bottom is where you are, whatever moves under you (see `following` below).
  const following = useRef(0);
  const pin = useCallback(() => {
    if (dragging.current || offset.current < 1) return;
    if (Date.now() < following.current) stick.current = true;
    if (stick.current && Date.now() > gliding.current)
      list.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Inverted: offset 0 is the newest message.
      offset.current = e.nativeEvent.contentOffset.y;
      const near = e.nativeEvent.contentOffset.y < NEAR_BOTTOM;
      if (dragging.current) {
        stick.current = near;
        // Scrolling yourself ends the follow after a send.
        following.current = 0;
      }
      else if (stick.current && !near) {
        // Moved by the list, not the user: back to the bottom.
        pin();
        return;
      }
      if (near !== atBottom.current) {
        atBottom.current = near;
        setAway(!near);
      }
    },
    [pin],
  );
  const settle = useCallback(() => {
    dragging.current = false;
    stick.current = offset.current < NEAR_BOTTOM;
  }, []);

  const toBottom = () => {
    stick.current = true;
    gliding.current = Date.now() + 600;
    list.current?.scrollToOffset({ offset: 0, animated: true });
  };
  // Sending brings you to the bottom at once, and keeps you there while the screen settles: the
  // keyboard closing, the message, the typing line and the room under the list all arrive within a
  // second or two, and rows arriving keep the visible ones in place (maintainVisibleContentPosition),
  // which stopped the first scroll short. A drag of yours ends it.
  useEffect(() => {
    if (!jumpKey) return;
    following.current = Date.now() + 4000;
    stick.current = true;
    gliding.current = Date.now() + 350;
    list.current?.scrollToOffset({ offset: 0, animated: true });
    const again = [400, 800, 1300, 2000, 3000].map((ms) =>
      setTimeout(() => {
        if (!dragging.current && stick.current && offset.current !== 0)
          list.current?.scrollToOffset({ offset: 0, animated: ms < 1000 });
      }, ms),
    );
    return () => again.forEach(clearTimeout);
  }, [jumpKey]);
  const newestMessage = items.findLast((item) => item.kind === 'assistant' || item.kind === 'user')?.key;
  useEffect(() => {
    if (Date.now() < following.current || atBottom.current)
      list.current?.scrollToOffset({ offset: 0, animated: Date.now() < following.current });
  }, [newestMessage]);

  // Searching: the match being shown is brought to the middle of the screen.
  const current = search?.current ?? null;
  // The found word's place: an anchor in front of each mark of the match being shown.
  const box = useRef<ComponentRef<typeof View>>(null);
  const anchors = useRef(new Set<ComponentRef<typeof View>>());
  const anchor = useCallback((node: ComponentRef<typeof View> | null) => {
    if (!node) return () => undefined;
    anchors.current.add(node);
    return () => {
      anchors.current.delete(node);
    };
  }, []);
  useEffect(() => {
    if (!current) return;
    stick.current = false;
    const index = rows.findIndex((r) => r.key === current);
    if (index >= 0) list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
    // The message is in view, but in a long one (or above the keyboard) the word may not be:
    // measure the word and move the chat so it sits in the middle of what is visible.
    const bring = () => {
      const nodes = [...anchors.current];
      if (!nodes.length || !box.current) return;
      box.current.measureInWindow((_x, top, _w, height) => {
        const visible = height - bottomInset;
        let first: number | null = null;
        let left = nodes.length;
        for (const n of nodes)
          n.measureInWindow((_nx, y) => {
            if (first === null || y < first) first = y;
            if (--left > 0 || first === null) return;
            if (first >= top + 56 && first <= top + visible - 56) return;
            list.current?.scrollToOffset({
              offset: Math.max(0, offset.current - (first - (top + visible / 2))),
              animated: true,
            });
          });
      });
    };
    const t1 = setTimeout(bring, 450);
    const t2 = setTimeout(bring, 1000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
    // Only when the match changes, not as rows arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);
  // Coming back to a card (a sign-in closed the app): shown in the middle once its row has arrived, once.
  const focused = useRef(false);
  const focusIndex = focusKey ? rows.findIndex((r) => r.key === focusKey) : -1;
  useEffect(() => {
    if (focusIndex < 0 || focused.current) return;
    focused.current = true;
    stick.current = false;
    // Not cleared when rows move on: it runs once, after the first layout (a list gone by then ignores it).
    setTimeout(() => list.current?.scrollToIndex({ index: focusIndex, viewPosition: 0.5, animated: true }), 300);
  }, [focusIndex]);
  const onScrollToIndexFailed = useCallback((info: { index: number; averageItemLength: number }) => {
    // Not laid out yet: go near it, then try again once it is.
    list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
    setTimeout(
      () => list.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true }),
      120,
    );
  }, []);

  const matches = search?.matches;
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<Row>) => (
      <ListRow
        row={item}
        fresh={fresh.get(item.key)}
        hit={item.key === current ? 'current' : matches?.has(item.key) ? 'match' : undefined}
        {...(item.key === current ? { anchor } : {})}
      />
    ),
    [fresh, current, matches, anchor],
  );

  return (
    <View ref={box} collapsable={false} style={{ flex: 1, minHeight: 0 }}>
      {/* Searching: every message marks the searched words. */}
      <SearchQuery.Provider value={search?.query ?? ''}>
        <FlatList
          ref={list}
          inverted
          testID="timeline"
          accessibilityLabel="Conversation"
          data={rows}
          extraData={[fresh, current, matches]}
          onScrollToIndexFailed={onScrollToIndexFailed}
          renderItem={renderItem}
          keyExtractor={rowKey}
          // Scrolled up, new messages don't move what you are reading; at the bottom they come in.
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          initialNumToRender={14}
          maxToRenderPerBatch={10}
          // Rows are heavy (Markdown, code): keep fewer screens mounted around what is visible.
          windowSize={7}
          // A short chat starts at the top (inverted, the end of the container is the top).
          contentContainerStyle={{ flexGrow: 1, justifyContent: 'flex-end' }}
          onContentSizeChange={pin}
          onLayout={pin}
          onScroll={onScroll}
          onScrollBeginDrag={() => {
            scrolled.current = true;
            dragging.current = true;
          }}
          onScrollEndDrag={(e) => {
            offset.current = e.nativeEvent.contentOffset.y;
            // A fling keeps moving: decide when it stops.
            if (!e.nativeEvent.velocity?.y) settle();
          }}
          onMomentumScrollEnd={settle}
          onEndReached={
            onOlder
              ? () => {
                  if (scrolled.current) onOlder();
                }
              : undefined
          }
          onEndReachedThreshold={0.12}
          scrollEventThrottle={32}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={false}
          // Inverted, the header sits under the newest message and the footer above the oldest.
          ListHeaderComponent={
            // Room between the newest message and the floating message box: clear of the fade above
            // the box (28) and a breath more, so the last line never sits against the input.
            <View>
              {footer ? <View style={{ paddingHorizontal: PAD, paddingBottom: GAP }}>{footer}</View> : null}
              <Animated.View style={room} />
            </View>
          }
          ListFooterComponent={
            <View style={{ paddingHorizontal: PAD, paddingTop: PAD, paddingBottom: header ? GAP : 0 }}>
              {header}
            </View>
          }
          ListEmptyComponent={
            <T
              variant="small"
              tone="muted"
              center
              style={{ paddingVertical: 40, transform: [{ scaleY: -1 }] }}
            >
              No messages yet.
            </T>
          }
        />
      </SearchQuery.Provider>
      {away && (
        <Animated.View
          entering={enter.pop}
          exiting={exit.fade}
          style={{ position: 'absolute', right: PAD, bottom: bottomInset + 12 }}
        >
          <Press
            accessibilityRole="button"
            accessibilityLabel="Scroll to latest"
            onPress={toBottom}
            scale={0.9}
            style={{
              width: 40,
              height: 40,
              borderRadius: 20,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: c.popover,
              borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
              borderColor: c.border,
              shadowColor: '#000',
              shadowOpacity: 0.16,
              shadowRadius: 10,
              shadowOffset: { width: 0, height: 4 },
              elevation: 6,
            }}
          >
            <ArrowDown size={18} color={c.mutedForeground} strokeWidth={2.2} />
          </Press>
        </Animated.View>
      )}
    </View>
  );
}
