import { chatList, chatListTime, type ChatScope } from '@pocket-agent/core';
import { sameShellOwner, type AgentSessionDto, type ShellOwner } from '@pocket-agent/protocol';
import { useIsFocused, useRouter } from 'expo-router';
import { ArchiveArt } from '@/features/sessions/archive-art';
import { Bell, Pin, Plus } from 'lucide-react-native';
import { useEffect, useMemo, useState } from 'react';
import { BackHandler, RefreshControl, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AgentLogo, agentBackdrop, SessionAvatar } from '@/features/sessions/badges';
import { plan } from '@/features/sessions/chat-actions';
import { NewChatSheet } from '@/features/sessions/new-chat-sheet';
import { EndSheet, SelectedTint, SelectionBar, SelectMark } from '@/features/sessions/selection';
import { Workspaces } from '@/features/sessions/workspaces';
import { useApprovals, useDevices, useNotifications, useSessions } from '@/lib/data';
import { parseNewChatDraftKey, useDrafts, type Draft } from '@/lib/drafts';
import { enter, exit, layout } from '@/lib/motion';
import { useRunningShellSessions } from '@/lib/shells';
import { alpha, fonts, useTheme } from '@/lib/theme';
import { useArrivals } from '@/ui/arrive';
import { CountBubble, IconButton, Press, T, thud } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';
import { Segmented } from '@/ui/form';
import { SwipePages } from '@/ui/pages';
import { Screen, TAB_BAR_HEIGHT } from '@/ui/screen';
import { GROUP_GAP, GroupTile } from '@/ui/group-tile';
import { SearchField } from '@/ui/search';
import { TerminalGuide } from '@/ui/terminal-guide';

const PREVIEW: Partial<Record<AgentSessionDto['status'], string>> = {
  Starting: 'Starting…',
  Running: 'Working…',
  WaitingForInput: 'Waiting for your next message',
  WaitingForPermission: 'Needs permission',
  Disconnected: 'PC offline',
};

function preview(s: AgentSessionDto): string {
  return s.currentTask || (s.endedAt ? 'Session ended' : (PREVIEW[s.status] ?? ''));
}

/** What a draft says in the list: its text, or what is attached when there is no text. */
function draftText(d: Draft): string {
  const text = d.text
    .trim()
    .split(/\s*\n\s*/)
    .join(' ');
  if (text) return text;
  const n = d.files.length;
  return n === 1 ? (d.files[0]!.file.mime.startsWith('image/') ? 'Photo' : '1 file') : `${n} files`;
}

function SessionRow({
  s,
  waiting,
  terminalRunning,
  draft,
  selecting,
  selected,
  onPress,
  onLongPress,
}: {
  s: AgentSessionDto;
  waiting: number;
  terminalRunning: boolean;
  draft?: Draft;
  /** Chats are being selected: a tap selects instead of opening. */
  selecting: boolean;
  selected: boolean;
  onPress: () => void;
  /** Starts selecting with this chat (or, while selecting, toggles it like a tap). */
  onLongPress: () => void;
}) {
  const { c } = useTheme();
  const busy = !s.endedAt && (s.status === 'Running' || s.status === 'WaitingForPermission');
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={`${s.projectName}, ${preview(s)}${terminalRunning ? ', terminal running' : ''}`}
      accessibilityState={selecting ? { selected } : undefined}
      testID="session-card"
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={350}
      accessibilityHint={selecting ? 'Selects or unselects this chat' : 'Long-press to select chats'}
      accessibilityActions={selecting ? undefined : [{ name: 'longpress', label: 'Select' }]}
      onAccessibilityAction={onLongPress}
      scale={0.99}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 12,
        paddingVertical: 12,
      }}
    >
      <SelectedTint selected={selected} />
      <SelectMark selected={selected}>
        <SessionAvatar session={s} terminalRunning={terminalRunning} />
      </SelectMark>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
          <T variant="subheading" style={{ flex: 1, fontSize: 15, lineHeight: 21 }} numberOfLines={1}>
            {s.projectName}
          </T>
          {s.pinned && (
            <Pin
              size={13}
              color={c.mutedForeground}
              strokeWidth={2.2}
              style={{ transform: [{ rotate: '45deg' }], alignSelf: 'center' }}
              accessibilityLabel="Pinned"
            />
          )}
          <T
            variant={waiting ? 'captionMedium' : 'caption'}
            style={{
              fontVariant: ['tabular-nums'],
              color: waiting ? c.warning : busy ? c.primary : c.mutedForeground,
            }}
          >
            {chatListTime(s.lastActivityAt)}
          </T>
        </View>
        <View style={{ marginTop: 2, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {draft ? (
            // An unsent message waits in this chat: like a messenger, it is what the row shows.
            <T
              variant="small"
              numberOfLines={1}
              style={{ flex: 1, color: alpha(c.foreground, 0.8) }}
              testID="chat-draft"
            >
              <T variant="smallMedium" tone="primary">
                Draft:{' '}
              </T>
              {draftText(draft)}
            </T>
          ) : (
            <T
              variant="small"
              numberOfLines={1}
              style={{
                flex: 1,
                color: s.currentTask ? alpha(c.foreground, 0.8) : c.mutedForeground,
                fontStyle: s.currentTask ? 'normal' : 'italic',
              }}
            >
              {preview(s)}
            </T>
          )}
          {waiting > 0 && (
            <View
              accessibilityLabel={`${waiting} waiting for your decision`}
              style={{
                minWidth: 20,
                height: 20,
                paddingHorizontal: 6,
                borderRadius: 10,
                backgroundColor: c.warning,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <T
                variant="caption"
                style={{ fontFamily: fonts.semibold, fontSize: 11, lineHeight: 14, color: '#000000' }}
              >
                {waiting}
              </T>
            </View>
          )}
        </View>
      </View>
    </Press>
  );
}

/** A chat typed in New chat but not sent yet: kept per PC and folder. */
interface NewChatDraft {
  key: string;
  deviceId: string;
  path: string;
  name: string;
  deviceName: string;
  draft: Draft;
}

/** A not-started chat's draft: like a chat row, it opens New chat in that folder with the text. */
function NewChatDraftRow({ d, onPress }: { d: NewChatDraft; onPress: () => void }) {
  const { c, dark } = useTheme();
  const provider = d.draft.provider ?? 'claude-code';
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={`${d.name} on ${d.deviceName}, draft: ${draftText(d.draft)}`}
      accessibilityHint="Opens New chat with the unsent message"
      testID="new-chat-draft"
      onPress={onPress}
      scale={0.99}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 12,
        paddingVertical: 12,
      }}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{
          width: 48,
          height: 48,
          borderRadius: 24,
          backgroundColor: agentBackdrop(provider, dark),
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <AgentLogo provider={provider} size={24} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
          <T variant="subheading" style={{ flex: 1, fontSize: 15, lineHeight: 21 }} numberOfLines={1}>
            {d.name}
          </T>
          {d.draft.at !== undefined && (
            <T variant="caption" style={{ fontVariant: ['tabular-nums'], color: c.mutedForeground }}>
              {chatListTime(new Date(d.draft.at).toISOString())}
            </T>
          )}
        </View>
        <T variant="small" numberOfLines={1} style={{ marginTop: 2, color: alpha(c.foreground, 0.8) }}>
          <T variant="smallMedium" tone="primary">
            Draft:{' '}
          </T>
          {draftText(d.draft)}
        </T>
      </View>
    </Press>
  );
}

type Scope = ChatScope;
const SCOPES: { value: Scope; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'all', label: 'All' },
  { value: 'archived', label: 'Archived' },
];
const SCOPE_VALUES = SCOPES.map((o) => o.value);

/**
 * A scope's chats, as its page lists them: pinned first, then by latest activity, archived ones only
 * under Archived, filtered by the search. The page and the selection bar both read it (one fetch:
 * they share the query).
 */
function useScopeChats(scope: Scope, query: string) {
  // Archived chats come from the full list.
  const { state, refresh } = useSessions(scope === 'archived' ? 'all' : scope);
  const sessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return chatList(state.data ?? [], scope).filter(
      (s) =>
        !q ||
        [s.projectName, s.currentTask ?? '', s.deviceName, s.projectPath].some((f) =>
          f.toLowerCase().includes(q),
        ),
    );
  }, [state.data, query, scope]);
  return { state, refresh, sessions };
}

const NONE: ReadonlySet<string> = new Set();

/** One page of the list: the sessions of one scope, filtered by the search. */
function SessionsPage({
  scope,
  query,
  width,
  runningShellSessions,
  selected,
  onSelect,
  onToggle,
}: {
  scope: Scope;
  query: string;
  width: number;
  runningShellSessions: ReadonlyMap<string, readonly ShellOwner[]>;
  /** The chats selected on this page (none on the pages beside it). */
  selected: ReadonlySet<string>;
  /** A long-press: start selecting with this chat. */
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
}) {
  const router = useRouter();
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const [pulling, setPulling] = useState(false);
  const { state, refresh, sessions } = useScopeChats(scope, query);
  const selecting = selected.size > 0;
  const approvals = useApprovals('pending').state.data;
  const drafts = useDrafts();
  const devices = useDevices().state.data;
  const hasDevices = (devices ?? []).some((d) => d.status !== 'Revoked');

  // Chats typed in New chat but not sent: on top, newest first (not under Archived).
  const newDrafts = useMemo(() => {
    if (scope === 'archived') return [];
    const q = query.trim().toLowerCase();
    const out: NewChatDraft[] = [];
    for (const [key, draft] of drafts) {
      const place = parseNewChatDraftKey(key);
      const device = place && devices?.find((d) => d.id === place.deviceId && d.status !== 'Revoked');
      if (!place || !device) continue;
      const name = place.path.split(/[\\/]/).filter(Boolean).at(-1) ?? place.path;
      if (q && ![name, place.path, device.name, draft.text].some((f) => f.toLowerCase().includes(q)))
        continue;
      out.push({ key, ...place, name, deviceName: device.name, draft });
    }
    return out.sort((a, b) => (b.draft.at ?? 0) - (a.draft.at ?? 0));
  }, [drafts, devices, scope, query]);

  const waitingBySession = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of approvals ?? []) m.set(a.sessionId, (m.get(a.sessionId) ?? 0) + 1);
    return m;
  }, [approvals]);

  const shown = useMemo(() => (state.data ? chatList(state.data, scope) : []), [state.data, scope]);

  const ids = useMemo(() => (state.data ? sessions.map((s) => s.id) : null), [state.data, sessions]);
  const arriving = useArrivals(ids);

  async function pull() {
    setPulling(true);
    try {
      await refresh();
    } finally {
      setPulling(false);
    }
  }

  const open = (id: string) => router.push({ pathname: '/chat/[id]', params: { id } });

  let body;
  if (state.status === 'loading') {
    body = (
      <View accessibilityState={{ busy: true }} style={{ paddingHorizontal: 8 }}>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 }}>
            <Skeleton width={48} height={48} round={24} />
            <View style={{ flex: 1, gap: 8 }}>
              <Skeleton width={160} height={16} />
              <Skeleton width="80%" height={12} />
            </View>
          </View>
        ))}
      </View>
    );
  } else if (state.status === 'error') {
    body = (
      <View style={{ paddingHorizontal: 20 }}>
        <Notice>{state.error}</Notice>
      </View>
    );
  } else if (!shown.length && scope === 'archived') {
    body = (
      <Animated.View
        entering={arriving('archived-empty', 0)}
        testID="no-archived"
        style={{ paddingHorizontal: 20, paddingTop: 24, alignItems: 'center', gap: 2 }}
      >
        <View style={{ marginBottom: 12 }}>
          <ArchiveArt width={260} />
        </View>
        <T variant="subheading" center>
          No archived chats
        </T>
        <T variant="small" tone="muted" center>
          Long-press a chat to archive it. It moves here; nothing is deleted.
        </T>
      </Animated.View>
    );
  } else if (!shown.length && scope === 'active' && hasDevices) {
    // Nothing running: the PCs and their workspaces, to start a chat in one.
    body = (
      <Animated.View entering={arriving('workspaces', 0)} style={{ paddingHorizontal: 12, gap: 16 }}>
        <Workspaces />
      </Animated.View>
    );
  } else if (!shown.length) {
    body = (
      <Animated.View
        entering={arriving('empty', 0)}
        testID="no-sessions"
        style={{ paddingHorizontal: 20, gap: 12 }}
      >
        <View style={{ gap: 2 }}>
          <T variant="subheading">{scope === 'active' ? 'No active chats' : 'No chats yet'}</T>
          <T variant="small" tone="muted">
            Claude Code sessions on your PC show up here.{' '}
            <T
              variant="smallMedium"
              tone="primary"
              accessibilityRole="link"
              onPress={() => router.push('/devices')}
            >
              Pair a PC
            </T>{' '}
            first.
          </T>
        </View>
        <T variant="smallMedium">To see sessions you start in your editor, run once:</T>
        <TerminalGuide
          steps={[{ command: 'pocket-agent hooks install', output: 'Installed Pocket Agent hooks' }]}
        />
      </Animated.View>
    );
  } else if (!sessions.length && !newDrafts.length) {
    body = (
      <Animated.View entering={arriving('none', 0)} style={{ paddingHorizontal: 20, paddingVertical: 40 }}>
        <T variant="small" tone="muted" center>
          No sessions match “{query.trim()}”.
        </T>
      </Animated.View>
    );
  }

  return (
    <>
      <Animated.FlatList
        data={sessions}
        keyExtractor={(s) => s.id}
        itemLayoutAnimation={layout}
        renderItem={({ item, index }) => (
          <Animated.View entering={arriving(item.id, index)} exiting={exit.fade}>
            {/* The chats as one grouped list: tiles a thin gap apart, round at its two ends. */}
            <GroupTile first={index === 0} last={index === sessions.length - 1}>
              <SessionRow
                s={item}
                waiting={waitingBySession.get(item.id) ?? 0}
                terminalRunning={
                  runningShellSessions
                    .get(item.deviceId)
                    ?.some((owner) =>
                      sameShellOwner(owner, { providerId: item.provider, sessionId: item.externalSessionId }),
                    ) ?? false
                }
                draft={drafts.get(item.id)}
                selecting={selecting}
                selected={selected.has(item.id)}
                onPress={() => (selecting ? onToggle(item.id) : open(item.id))}
                onLongPress={() => {
                  if (selecting) return onToggle(item.id);
                  thud();
                  onSelect(item.id);
                }}
              />
            </GroupTile>
          </Animated.View>
        )}
        ListHeaderComponent={
          newDrafts.length ? (
            // Unsent new chats: a group of their own above the chats.
            <View style={{ gap: GROUP_GAP, marginBottom: sessions.length ? 10 : 0 }}>
              {newDrafts.map((d, i) => (
                <Animated.View key={d.key} entering={arriving(d.key, i)} exiting={exit.fade}>
                  <GroupTile first={i === 0} last={i === newDrafts.length - 1}>
                    <NewChatDraftRow
                      d={d}
                      onPress={() =>
                        router.push({
                          pathname: '/new-chat',
                          params: { deviceId: d.deviceId, path: d.path, name: d.name },
                        })
                      }
                    />
                  </GroupTile>
                </Animated.View>
              ))}
            </View>
          ) : undefined
        }
        // A row's tick and tint follow the selection; FlatList only redraws rows when this changes.
        extraData={selected}
        ListEmptyComponent={body}
        accessibilityLabel={`${SCOPES.find((o) => o.value === scope)!.label} sessions`}
        testID={`sessions-${scope}`}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        style={{ width }}
        contentContainerStyle={{
          paddingHorizontal: 12,
          gap: GROUP_GAP,
          // Room for the last chat to scroll clear of the floating New chat button.
          paddingBottom: insets.bottom + TAB_BAR_HEIGHT + 100,
        }}
        refreshControl={
          <RefreshControl
            refreshing={pulling}
            onRefresh={() => void pull()}
            tintColor={c.primary}
            colors={[c.primary]}
            progressBackgroundColor={c.card}
          />
        }
      />
    </>
  );
}

/**
 * Every session as a chat, pinned ones first, then newest activity: the home tab. Active, All and
 * Archived are pages side by side: swipe between them, or tap the control, which follows the swipe.
 */
export function ChatsScreen() {
  const [scope, setScope] = useState<Scope>('active');
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const runningShellSessions = useRunningShellSessions(useDevices().state.data);
  // Selected chats (long-press one, as in Gmail), on the page in view only.
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [ending, setEnding] = useState(false);
  const { sessions } = useScopeChats(scope, query);
  const chosen = useMemo(() => sessions.filter((s) => selected.has(s.id)), [sessions, selected]);
  const endable = useMemo(() => plan(chosen).end, [chosen]);
  const selecting = selected.size > 0;
  const clear = () => setSelected(NONE);

  // A selected chat left the list (ended elsewhere, archived on another device, searched away): let
  // go of the selection rather than act on chats no longer shown. Not while ending is being asked.
  if (selecting && !ending && chosen.length !== selected.size) setSelected(NONE);

  // Another page is other chats: turning to it lets go of the selection.
  const turn = (to: Scope) => {
    setScope(to);
    clear();
  };

  // Back lets go of the selection first (only while this tab is the one in view).
  const focused = useIsFocused();
  useEffect(() => {
    if (!selecting || !focused) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setSelected(NONE);
      return true;
    });
    return () => sub.remove();
  }, [selecting, focused]);

  const toggle = (id: string) =>
    setSelected((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  // What an action failed for stays selected (to try again); the rest let go.
  const settle = (failed: readonly string[]) => setSelected(failed.length ? new Set(failed) : NONE);

  return (
    <Screen
      title="Chats"
      brand
      scroll={false}
      actions={<AlertsBell />}
      cover={
        selecting ? (
          <SelectionBar
            chats={chosen}
            all={chosen.length === sessions.length}
            onSelectAll={() => setSelected(new Set(sessions.map((s) => s.id)))}
            onClear={clear}
            onSettled={settle}
            onEnd={() => setEnding(true)}
          />
        ) : undefined
      }
      overlay={<NewChatFab onPress={() => setCreating(true)} />}
    >
      <View style={{ paddingHorizontal: 20, paddingBottom: 12, gap: 12 }}>
        <Segmented options={SCOPES} value={scope} onChange={turn} label="Which chats" />
        <SearchField value={query} onChangeText={setQuery} label="Search sessions" testID="session-search" />
      </View>
      <SwipePages pages={SCOPE_VALUES} value={scope} onChange={turn}>
        {(page, width) => (
          <SessionsPage
            scope={page}
            query={query}
            width={width}
            runningShellSessions={runningShellSessions}
            selected={page === scope ? selected : NONE}
            onSelect={(id) => setSelected(new Set([id]))}
            onToggle={toggle}
          />
        )}
      </SwipePages>
      <NewChatSheet open={creating} onClose={() => setCreating(false)} />
      <EndSheet
        open={ending}
        chats={endable}
        selected={chosen.length}
        onClose={() => setEnding(false)}
        onSettled={settle}
      />
    </Screen>
  );
}

/** Alerts (notification history) behind a bell, with the unread count on its corner. */
function AlertsBell() {
  const router = useRouter();
  const { c } = useTheme();
  const unread = useNotifications().state.data?.unread ?? 0;
  return (
    <View>
      <IconButton
        icon={Bell}
        label={unread ? `Alerts, ${unread} unread` : 'Alerts'}
        tone="default"
        filled
        size={44}
        testID="open-alerts"
        onPress={() => router.push('/alerts')}
      />
      {unread > 0 && (
        // On the bell's top-right corner, ringed by the page so it reads as sitting on it.
        <Animated.View
          entering={enter.pop}
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: -4,
            right: -6,
            padding: 2,
            borderRadius: 11,
            backgroundColor: c.background,
          }}
        >
          <CountBubble count={unread} />
        </Animated.View>
      )}
    </View>
  );
}

/** New chat: a round + floating over the list, above the tab bar on the right. */
function NewChatFab({ onPress }: { onPress: () => void }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel="New chat"
      testID="new-chat"
      onPress={onPress}
      scale={0.92}
      ripple={alpha('#ffffff', 0.25)}
      style={{
        position: 'absolute',
        right: 20,
        bottom: insets.bottom + TAB_BAR_HEIGHT + 20,
        width: 60,
        height: 60,
        borderRadius: 30,
        backgroundColor: c.primary,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        shadowColor: c.primary,
        shadowOpacity: 0.4,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 8 },
        elevation: 8,
      }}
    >
      <Plus size={28} color={c.primaryForeground} strokeWidth={2.4} />
    </Press>
  );
}
