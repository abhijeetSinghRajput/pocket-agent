import { RunningShellsDot, ShellsChip } from '@/features/chat/shells';
import {
  agentName,
  buildChat,
  projectedChatItems,
  chatMatches,
  pendingQuestion,
  quickReplies,
  tokensText,
  neverRan,
  type ChatItem,
} from '@pocket-agent/core';
import {
  CommandResponse,
  type AgentEventDto,
  type AgentSessionDto,
  type AgentStatus,
  type AttachmentRef,
  type CommandDto,
  type NotificationPage,
} from '@pocket-agent/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigation, useRouter } from 'expo-router';
import { ArrowLeft, Search } from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  FadeInDown,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PermissionSheet } from '@/features/approvals/permission-sheet';
import { QuestionSheet } from '@/features/approvals/question-sheet';
import { ChatSearchBar } from '@/features/chat/chat-search';
import { Composer, EndSessionButton } from '@/features/chat/composer';
import { useOutbox, type OutgoingMessage } from '@/features/chat/outbox';
import {
  dropWaiting,
  holdMessage,
  retryWaiting,
  useChatWaiting,
  useHiddenCommands,
} from '@/features/chat/waiting';
import { ChatConnectorsProvider } from '@/features/chat/chat-connectors';
import { ChatPlace } from '@/features/chat/chat-place';
import {
  AgentName,
  ChatMessages,
  EditContext,
  RetryContext,
  SendAgainContext,
  WaitingReason,
} from '@/features/chat/messages';
import { newId } from '@/features/chat/upload';
import { SessionInfo } from '@/features/chat/session-info';
import { thumbUrl } from '@/features/chat/sent-attachments';
import { SessionAvatar } from '@/features/sessions/badges';
import { markRead, useApprovals, useCommands, useDevices, useEventFeed, useSession } from '@/lib/data';
import { useProjectedHistory } from '@/lib/projected-history';
import { chatLink } from '@/lib/links';
import { foreground, useLiveConnection, useLiveEvents, useLiveRefresh, useLiveState } from '@/lib/live';
import { useReplyDraft } from '@/features/chat/reply-draft';
import { dur, ease, enter } from '@/lib/motion';
import { dismissChatNotifications } from '@/lib/push';
import { alpha, radius, useTheme } from '@/lib/theme';
import { apiRequest } from '@/lib/api';
import { getDraft, putBackFiles, saveDraft } from '@/lib/drafts';
import { ConnectionStrip } from '@/ui/connection-strip';
import { ChatGrantsStrip } from '@/features/chat/chat-grants';
import { useToast } from '@/ui/toast';
import { Button, buzz, IconButton, Press, T } from '@/ui/core';
import { Roll, Skeleton } from '@/ui/feedback';

/** How far above the message box the background starts fading in. */
const FADE = 28;

function typingKind(s: AgentSessionDto): 'working' | 'starting' | null {
  if (s.endedAt) return null;
  if (s.status === 'Running') return 'working';
  if (s.status === 'Starting') return 'starting';
  return null;
}

/**
 * The header ("working…") and the typing line come from the chat itself, the conversation from its
 * events. A live update can be missed, or land while an older fetch of the chat is still on its way
 * (that fetch then wins, with the old status): Claude finished, but the chat still said "working…".
 * When the newest status in the conversation isn't the one shown, the chat is fetched again (once
 * per such event).
 */
function useHeaderInStep(id: string, events: readonly AgentEventDto[], shown: AgentStatus | undefined) {
  const client = useQueryClient();
  const latest = useMemo(() => {
    let found: AgentEventDto | undefined;
    for (const e of events) {
      if (e.eventType !== 'agent.session.updated' && e.eventType !== 'agent.session.started') continue;
      if (!found || e.createdAt > found.createdAt) found = e;
    }
    return found;
  }, [events]);
  const status = typeof latest?.payload['status'] === 'string' ? latest.payload['status'] : undefined;
  const stale = !!latest && !!shown && !!status && status !== shown;
  const eventId = latest?.id;
  useEffect(() => {
    if (!stale) return;
    // A new fetch even if one is under way (that one may carry the old status).
    void client.invalidateQueries({ queryKey: ['session', id], exact: true }, { cancelRefetch: true });
  }, [client, id, stale, eventId]);
}

/**
 * While a chat is open, its notifications ("Claude finished", "Claude is asking you", …) count as
 * seen: they are marked read when it opens, when the app comes back to it, and as new ones arrive.
 */
function useMarkChatRead(sessionId: string) {
  const client = useQueryClient();
  const mark = useCallback(() => {
    if (!foreground()) return;
    const link = chatLink(sessionId);
    // Show them read at once (Alerts list and the tab badge), then confirm with the server.
    const now = new Date().toISOString();
    client.setQueriesData<NotificationPage>({ queryKey: ['notifications'] }, (page) => {
      if (!page) return page;
      let cleared = 0;
      const notifications = page.notifications.map((n) => {
        if (n.readAt || n.link !== link) return n;
        cleared++;
        return { ...n, readAt: now };
      });
      return cleared ? { ...page, notifications, unread: Math.max(0, page.unread - cleared) } : page;
    });
    void dismissChatNotifications(link);
    void markRead({ link })
      .then(() => client.invalidateQueries({ queryKey: ['notifications'] }))
      .catch(() => undefined);
  }, [sessionId, client]);
  useEffect(() => {
    mark();
    const sub = AppState.addEventListener('change', (s) => foreground(s) && mark());
    return () => sub.remove();
  }, [mark]);
  useLiveEvents((e) => {
    if (e.eventType === 'notification.created') mark();
  });
}

/** Colour of the weekly limit: green below 75 %, a warning from 75 %, red from 90 %. */
function weeklyTone(percent: number): 'success' | 'warning' | 'danger' {
  return percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : 'success';
}

/**
 * How much of the chat's agent's 7-day limit is used, from the chat's PC: the Claude plan's (the
 * same numbers as Claude Code's /usage) or another agent's weekly window (Codex's). Nothing when
 * the PC doesn't report one for that agent.
 */
function WeeklyLimit({ session: s }: { session: AgentSessionDto }) {
  const { c } = useTheme();
  const device = useDevices().state.data?.find((d) => d.id === s.deviceId);
  const weekly =
    s.provider === 'claude-code'
      ? device?.usage?.weekly
      : device?.agents
          .find((a) => a.provider === s.provider)
          ?.usage?.meters.find((m) => m.label === 'Weekly (7 day)');
  if (!weekly) return null;
  const percent = Math.max(0, Math.round(weekly.percent));
  const tone = weeklyTone(percent);
  const color = tone === 'danger' ? c.destructive : tone === 'warning' ? c.warning : c.success;
  return (
    <View
      accessible
      accessibilityLabel={`Weekly limit: ${percent}% used`}
      testID="weekly-limit"
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: radius.full,
        backgroundColor: alpha(color, 0.14),
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      <T variant="captionMedium" style={{ color, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
        Week {percent}%
      </T>
    </View>
  );
}

/** The bar on top of the chat: back, who you are talking to and how it is doing (tap for details), end. */
function Header({
  session: s,
  onInfo,
  onSearch,
  onEnded,
}: {
  session: AgentSessionDto;
  onInfo: () => void;
  onSearch: () => void;
  onEnded: () => void;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  return (
    <View
      testID="chat-header"
      style={{
        paddingTop: insets.top + 4,
        paddingBottom: 8,
        paddingHorizontal: 6,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        backgroundColor: c.bar,
        borderBottomWidth: 1,
        borderBottomColor: c.border,
      }}
    >
      <IconButton
        icon={ArrowLeft}
        label="Back to agents"
        tone="default"
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
      />
      {/* The identity block is the way into the session's details. */}
      <Press
        accessibilityRole="button"
        accessibilityLabel="Session info"
        accessibilityHint="Opens details of this session"
        testID="session-info-button"
        onPress={onInfo}
        scale={0.985}
        dim={false}
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingVertical: 4,
          paddingHorizontal: 4,
          borderRadius: radius.lg,
        }}
      >
        <SessionAvatar session={s} size="sm" pip />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <T variant="subheading" numberOfLines={1} accessibilityRole="header" style={{ flexShrink: 1 }}>
              {s.projectName}
            </T>
            {/* The agent waits, but something still runs for this chat on the PC. */}
            {typingKind(s) === null && !s.endedAt && (
              <RunningShellsDot
                deviceId={s.deviceId}
                owner={{ providerId: s.provider, sessionId: s.externalSessionId }}
              />
            )}
          </View>
          {/* Under the name, only what the chat used so far (input + output, cache reads left
              out), when the PC says; how Claude is doing shows in the conversation. */}
          {s.inputTokens + s.outputTokens > 0 && (
            <View testID="chat-tokens" style={{ marginTop: 1 }}>
              <Roll
                text={tokensText(s.inputTokens + s.outputTokens)}
                variant="caption"
                color={c.mutedForeground}
              />
            </View>
          )}
        </View>
      </Press>
      <WeeklyLimit session={s} />
      <IconButton
        icon={Search}
        label="Search in this chat"
        tone="default"
        onPress={onSearch}
        testID="chat-search-open"
      />
      <EndSessionButton session={s} onEnded={onEnded} />
    </View>
  );
}

/** Where the conversation will be while it loads. */
function FeedSkeleton() {
  return (
    <Animated.View
      entering={enter.fade}
      style={{ flex: 1, padding: 24, gap: 16 }}
      accessibilityState={{ busy: true }}
    >
      <Skeleton width="66%" height={48} round={radius.xl} style={{ alignSelf: 'flex-end' }} />
      <Skeleton width="75%" height={96} round={radius.xl} />
    </Animated.View>
  );
}

export function ChatScreen({ id, focus }: { id: string; focus?: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const navigation = useNavigation();
  useMarkChatRead(id);
  const { state, refresh } = useSession(id);
  // What cards in the chat act on (connecting on its PC) and come back to: one value per chat and PC.
  const placeDevice = state.data?.deviceId;
  const place = useMemo(
    () => (placeDevice ? { chatId: id, deviceId: placeDevice } : null),
    [id, placeDevice],
  );
  const projected = useProjectedHistory(id);
  const legacy = useEventFeed(`/sessions/${id}/events`, projected.useLegacy);
  const feed = projected.useLegacy
    ? legacy
    : {
        events: projected.data?.context ?? [],
        status: projected.data ? 'ready' : 'loading',
        error: projected.error,
        hasMore: Boolean(projected.data?.nextCursor),
        oldestAt: projected.data?.messages.at(-1)?.at,
        loadingMore: projected.loadingMore,
        loadMore: projected.loadMore,
        refreshHead: projected.refreshHead,
      };
  useHeaderInStep(id, feed.events, state.data?.status);
  const approvals = useApprovals('pending');
  // A question from Claude waiting for this chat (the first one, if several).
  const question = pendingQuestion(approvals.state.data, id);
  // Permission requests waiting for this chat, oldest first.
  const permissions = (approvals.state.data ?? []).filter(
    (a) => a.sessionId === id && a.toolName !== 'AskUserQuestion',
  );
  const commands = useCommands(id);
  const toast = useToast();
  const [infoOpen, setInfoOpen] = useState(false);
  // Searching in the chat: what is typed, and which match is shown (null: the newest).
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState<number | null>(null);
  const closeSearch = () => {
    setSearching(false);
    setQuery('');
    setMatchIndex(null);
  };
  // Back closes the search first.
  useEffect(() => {
    if (!searching) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setSearching(false);
      setQuery('');
      setMatchIndex(null);
      return true;
    });
    return () => sub.remove();
  }, [searching]);
  // Bumped on every send: the conversation scrolls back to the newest message.
  const [jump, setJump] = useState(0);
  // Height of what floats over the list's foot (the message box), so the last message clears it.
  const [dock, setDock] = useState(0);
  // While the question sheet folds or opens, its height changes every frame: the list's padding
  // follows only once it settles, so the whole chat isn't laid out again on each frame.
  const dockTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const measureDock = (h: number) => {
    clearTimeout(dockTimer.current);
    dockTimer.current = setTimeout(() => setDock(h), 60);
  };
  useEffect(() => () => clearTimeout(dockTimer.current), []);
  // While a message is on its way, anything new in the chat also re-reads its status: a status
  // change missed while the live connection reconnected would otherwise wait for the next one.
  const inFlight = (commands.state.data ?? []).some(
    (c) => c.status === 'Pending' || c.status === 'Delivered' || c.status === 'Accepted',
  );
  useLiveRefresh(
    () => {
      void feed.refreshHead();
      if (inFlight) void commands.refresh();
    },
    (e) => e.sessionId === id || e.eventType === 'device.status.changed',
  );
  // Messages sent from here show at once; one that could not be sent stays, to send again.
  const outbox = useOutbox({
    chat: { sessionId: id, deviceId: state.data?.deviceId ?? '' },
    accepted: (command) => {
      if (command.status === 'Failed') buzz(false);
      void commands.refresh();
      void feed.refreshHead();
      void refresh();
    },
    held: () => {},
    failed: () => buzz(false),
  });
  // Messages that couldn't go yet (no connection, or the PC is offline): they go by themselves.
  const waiting = useChatWaiting(id);
  const hidden = useHiddenCommands();
  const connected = useLiveConnection() === 'live';
  const pc = useDevices().state.data?.find((d) => d.id === state.data?.deviceId);
  const waitingReason = !connected
    ? 'No connection · sends when you’re back online'
    : pc && pc.status !== 'Online'
      ? 'PC offline · sends when it’s back'
      : 'Sending…';
  // While some wait, a new message waits behind them: they reach Claude in the order written.
  const { send, retry: resend } = outbox;
  const submit = useCallback(
    (m: OutgoingMessage) => {
      // Files still uploading: the outbox waits for them (and holds the message if it then can't go).
      if (!waiting.some((w) => !w.error) || !state.data || m.uploads?.length) return send(m);
      holdMessage({ sessionId: id, deviceId: state.data.deviceId, ...m });
    },
    [waiting, state.data, id, send],
  );
  const retry = useCallback(
    (key: string) => (key.startsWith('wait-') ? retryWaiting(key.slice(5)) : resend(key.slice(4))),
    [resend],
  );
  // A message the PC refused before it ran: the same words and files go once more, as a new message.
  const sendAgainMessage = useCallback(
    (item: Extract<ChatItem, { kind: 'user' }>) => {
      const key = newId();
      const files = item.attachments ?? [];
      submit({
        key,
        path: `/sessions/${id}/instructions`,
        body: {
          text: item.text,
          idempotencyKey: key,
          ...(files.length ? { attachmentIds: files.map((f) => f.id) } : {}),
        },
        text: item.text,
        files,
      });
    },
    [id, submit],
  );
  const pcVersion = pc?.agentVersion;
  const sendAgain = useMemo(
    () => ({ offer: (c: CommandDto) => neverRan(c, pcVersion), send: sendAgainMessage }),
    [pcVersion, sendAgainMessage],
  );
  const items = useMemo(() => {
    // Messages you sent are listed separately; while older events aren't loaded yet, show only
    // the ones from the loaded stretch, so your messages and Claude's replies always line up.
    // A command that failed only because the PC was offline was sent again: only the new one shows.
    const all = (commands.state.data ?? []).filter((c) => !hidden.has(c.id));
    const sent = feed.hasMore && feed.oldestAt ? all.filter((c) => c.createdAt >= feed.oldestAt!) : all;
    const held = waiting.map((w): Extract<ChatItem, { kind: 'user' }> => ({
      kind: 'user',
      key: `wait-${w.key}`,
      at: w.at,
      text: w.text,
      ...(w.files.length ? { attachments: w.files } : {}),
      local: w.error ? 'failed' : 'waiting',
    }));
    const history = projected.data
      ? projectedChatItems(id, projected.data, sent)
      : buildChat(feed.events, sent, { compact: true });
    return outbox.rekey([...history, ...held, ...outbox.items(all, history)]);
    // `outbox.items` reads `outbox.outgoing`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    id,
    projected.data,
    feed.events,
    feed.hasMore,
    feed.oldestAt,
    commands.state.data,
    outbox.outgoing,
    waiting,
    hidden,
  ]);
  // One-tap replies that fit what Claude just said and did.
  const replies = useMemo(() => quickReplies(items), [items]);

  /**
   * Edit a message Claude hasn't started on: it is taken back (it leaves the chat) and its text
   * goes into the message box, before anything already typed there.
   */
  const editWaiting = async (item: {
    key: string;
    text: string;
    command?: { id: string };
    attachments?: AttachmentRef[];
  }) => {
    // Its text goes before anything already typed; its photos and files go back in the box too
    // (they are still on the server, so they are sent again as they are, without uploading).
    const intoBox = () => {
      const d = getDraft(id);
      saveDraft(id, {
        ...d,
        text: d.text.trim() ? `${item.text}\n${d.text}` : item.text,
      });
      putBackFiles(
        id,
        (item.attachments ?? []).map((ref) => ({
          ref,
          file: { uri: thumbUrl(ref.id), name: ref.name, mime: ref.mime, size: ref.size },
          uploadedAt: Date.now(),
        })),
      );
    };
    if (!item.command) {
      // Never sent: just take it out of the chat.
      if (item.key.startsWith('wait-')) dropWaiting(item.key.slice(5));
      else outbox.discard(item.key.replace(/^out-/, ''));
      intoBox();
      return;
    }
    try {
      await apiRequest(`/commands/${item.command.id}/withdraw`, CommandResponse, { method: 'POST' });
      intoBox();
      buzz(true);
      void commands.refresh();
    } catch (err) {
      buzz(false);
      toast({ title: 'Couldn’t edit it', body: (err as Error).message, tone: 'danger' });
    }
  };

  // The question being asked is shown below, not also in the conversation.
  const asking = !!question;
  // Claude is asking (its question shows) but its answer sheet hasn't arrived yet: check again every few seconds
  // instead of waiting for the next live update, so the sheet opens without restarting the app (phone, 2026-12-18).
  const unanswerable = !asking && items.some((i) => i.kind === 'question' && i.state === 'running');
  const refreshApprovals = approvals.refresh;
  // Live, the question's approval.created event refreshes it; two quick looks cover the event and the chat item
  // racing each other (the approvals' own 30 s safety net covers a missed event). Not live: every 3 s.
  const liveNow = useLiveState() === 'live';
  useEffect(() => {
    if (!unanswerable) return;
    void refreshApprovals();
    if (liveNow) {
      const a = setTimeout(() => void refreshApprovals(), 1_500);
      const b = setTimeout(() => void refreshApprovals(), 5_000);
      return () => {
        clearTimeout(a);
        clearTimeout(b);
      };
    }
    const t = setInterval(() => void refreshApprovals(), 3_000);
    return () => clearInterval(t);
  }, [unanswerable, refreshApprovals, liveNow]);
  // Claude is asking, or needs permission: that takes the message box's place until decided.
  const panel = asking || permissions.length > 0;
  // The question or request folded down into its bar (by its id: a new one opens unfolded).
  const [folded, setFolded] = useState<string | null>(null);
  const waitingId = question ? question.approval.id : permissions[0]?.id;
  const barUp = !!waitingId && folded === waitingId;
  // Once the question or request is decided, the message box rises back into its place.
  const reduce = useReducedMotion();
  const boxIn = useSharedValue(panel ? 0 : 1);
  useEffect(() => {
    if (panel) boxIn.set(0);
    else boxIn.set(reduce ? 1 : withTiming(1, { duration: dur.enter, easing: ease.out }));
  }, [panel, reduce, boxIn]);
  const boxStyle = useAnimatedStyle(() => ({
    opacity: boxIn.get(),
    transform: [{ translateY: (1 - boxIn.get()) * 12 }],
  }));
  // The reply being written (M10): the last row until its final form arrives (never stored).
  const working = !!state.data && typingKind(state.data) !== null;
  const { drafting, visible } = useReplyDraft(id, items, working);
  const shown = useMemo(
    () => (asking ? visible.filter((i) => !(i.kind === 'question' && i.state === 'running')) : visible),
    [visible, asking],
  );
  // Search in the chat (the messages loaded so far): matches oldest first, the newest shown first.
  const matches = useMemo(() => (searching ? chatMatches(shown, query) : []), [searching, shown, query]);
  const matchSet = useMemo(() => new Set(matches), [matches]);
  const shownMatch = matches.length ? Math.min(matchIndex ?? matches.length - 1, matches.length - 1) : -1;

  if (state.status === 'loading') {
    return (
      <View style={{ flex: 1, backgroundColor: c.chatBackground }} accessibilityState={{ busy: true }}>
        <View
          style={{
            paddingTop: insets.top + 4,
            paddingBottom: 8,
            paddingHorizontal: 16,
            height: insets.top + 64,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            backgroundColor: c.bar,
            borderBottomWidth: 1,
            borderBottomColor: c.border,
          }}
        >
          <Skeleton width={36} height={36} round={18} />
          <Skeleton width={160} height={16} />
        </View>
        <FeedSkeleton />
      </View>
    );
  }
  if (state.status === 'error') {
    const notFound = state.error === 'Not found';
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: c.chatBackground,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 24,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        <Animated.View entering={enter.rise()} style={{ alignItems: 'center', gap: 8 }}>
          <T variant="heading" center accessibilityRole="header">
            {notFound ? 'Session not found' : 'Could not load this session'}
          </T>
          <T variant="small" tone="muted" center>
            {state.error}
          </T>
          <Button
            label="Back to agents"
            variant="outline"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            style={{ marginTop: 16, alignSelf: 'center' }}
          />
        </Animated.View>
      </View>
    );
  }

  const s = state.data;
  const ended = () => {
    if (navigation.isFocused()) router.dismissTo('/');
  };
  const changed = () => {
    void refresh();
    void feed.refreshHead();
    void commands.refresh();
  };
  const decided = () => {
    // Live, the decision's own events (the approval, then the PC applying it) refresh what changed; fetching here
    // too only doubled the requests. Not live: fetch now.
    if (!liveNow) {
      void approvals.refresh();
      changed();
    }
    // Answered: back to the newest message, like after sending one (the sheet leaves, the answer
    // and Claude's next steps arrive below).
    setJump((j) => j + 1);
  };

  return (
    <View
      style={{ flex: 1, backgroundColor: c.chatBackground }}
      accessibilityLabel={`Conversation with ${s.projectName}`}
    >
      {searching ? (
        <ChatSearchBar
          query={query}
          onQuery={(q) => {
            setQuery(q);
            setMatchIndex(null);
          }}
          count={matches.length}
          index={Math.max(0, shownMatch)}
          onIndex={setMatchIndex}
          onClose={closeSearch}
        />
      ) : (
        <Header
          session={s}
          onInfo={() => setInfoOpen(true)}
          onSearch={() => setSearching(true)}
          onEnded={ended}
        />
      )}
      <ConnectionStrip />
      <ChatGrantsStrip session={s} events={feed.events} onChange={changed} />
      <SessionInfo
        session={s}
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        onChange={changed}
        onEnded={ended}
      />

      {/*
        The keyboard pushes the composer up and the list shrinks with it. The composer already pads
        for the bottom inset, so that much of the keyboard's height is not added again.
      */}
      <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={-insets.bottom} style={{ flex: 1 }}>
        {/* The list and what floats over its foot; this view shrinks with the keyboard. */}
        <View style={{ flex: 1 }}>
          {feed.status === 'loading' ? (
            <FeedSkeleton />
          ) : feed.status === 'error' ? (
            <View style={{ flex: 1, padding: 24 }}>
              <T variant="small" tone="danger" center accessibilityRole="alert">
                {feed.error}
              </T>
            </View>
          ) : (
            <AgentName.Provider value={agentName(state.data?.provider)}>
              <ChatConnectorsProvider deviceId={s.deviceId}>
                <ChatPlace.Provider value={place}>
                  <WaitingReason.Provider value={waitingReason}>
                    <RetryContext.Provider value={retry}>
                      <SendAgainContext.Provider value={sendAgain}>
                        <EditContext.Provider value={editWaiting}>
                        <ChatMessages
                          items={shown}
                          search={
                            searching
                              ? {
                                  query,
                                  matches: matchSet,
                                  current: shownMatch >= 0 ? matches[shownMatch]! : null,
                                }
                              : undefined
                          }
                          typing={typingKind(s)}
                          bottomInset={dock}
                          jumpKey={jump}
                          focusKey={focus}
                          onOlder={
                            projected.data && feed.hasMore && !feed.loadingMore && !feed.error
                              ? feed.loadMore
                              : undefined
                          }
                          header={
                            feed.hasMore && (!projected.data || feed.loadingMore || feed.error) ? (
                              <Button
                                label={
                                  feed.loadingMore
                                    ? 'Loading…'
                                    : projected.error && projected.data
                                      ? 'Retry older messages'
                                      : 'Load older messages'
                                }
                                variant="outline"
                                size="sm"
                                disabled={feed.loadingMore}
                                onPress={() => void feed.loadMore()}
                                style={{ alignSelf: 'center', borderRadius: radius.full, marginVertical: 8 }}
                              />
                            ) : undefined
                          }
                        />
                        </EditContext.Provider>
                      </SendAgainContext.Provider>
                    </RetryContext.Provider>
                  </WaitingReason.Provider>
                </ChatPlace.Provider>
              </ChatConnectorsProvider>
            </AgentName.Provider>
          )}

          {/*
          The message box (or Claude's question / permission request) floats over the end of the
          conversation; above it the background fades in, so messages scroll under it and fade out.
        */}
          <View
            pointerEvents="box-none"
            onLayout={(e) => measureDock(Math.round(e.nativeEvent.layout.height))}
            style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
          >
            {/* Behind the message box, or the question folded into its bar. */}
            {(!panel || barUp) && (
              <Animated.View
                entering={enter.fade}
                pointerEvents="none"
                style={{ position: 'absolute', left: 0, right: 0, top: -FADE, bottom: 0 }}
              >
                <LinearGradient
                  colors={[alpha(c.chatBackground, 0), alpha(c.chatBackground, 0.88), c.chatBackground]}
                  locations={[0, 0.4, 1]}
                  style={{ flex: 1 }}
                />
              </Animated.View>
            )}
            {panel && (
              // Claude is asking, or needs permission: that takes the message box's place until decided.
              <Animated.View
                key={question ? question.approval.id : permissions[0]!.id}
                entering={FadeInDown.duration(360)
                  .easing(ease.out)
                  .withInitialValues({ opacity: 0, transform: [{ translateY: 24 }] })}
              >
                {question ? (
                  <QuestionSheet
                    approval={question.approval}
                    questions={question.questions}
                    onDone={decided}
                    // Folded, it is a bar where the message box was; the list pads for whichever is up.
                    onCollapse={(down) => setFolded(down ? question.approval.id : null)}
                  />
                ) : (
                  <PermissionSheet
                    approval={permissions[0]!}
                    more={permissions.length - 1}
                    onDone={decided}
                    onCollapse={(down) => setFolded(down ? permissions[0]!.id : null)}
                  />
                )}
              </Animated.View>
            )}
            {/* Hidden, not removed, while a sheet is up: the typed message and picked files stay. */}
            <Animated.View
              entering={enter.fade}
              style={{
                display: panel ? 'none' : 'flex',
                paddingHorizontal: 12,
                paddingTop: 4,
                paddingBottom: 12 + insets.bottom,
              }}
            >
              <Animated.View style={boxStyle}>
                <ShellsChip
                  deviceId={s.deviceId}
                  owner={{ providerId: s.provider, sessionId: s.externalSessionId }}
                />
                <Composer
                  session={s}
                  // The message itself says "Sending…" until Claude takes it; the typing line waits
                  // for the PC to report Claude actually working.
                  onSending={() => setJump((j) => j + 1)}
                  submit={submit}
                  onSent={changed}
                  onInfo={() => setInfoOpen(true)}
                  replies={replies}
                  drafting={drafting}
                />
              </Animated.View>
            </Animated.View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}
