import {
  agentName,
  DRAFT_STATUS_TEXT,
  freshness,
  isOpenDraft,
  runStatusText,
  timeAgo,
  type WorkflowDevice,
  type WorkflowListItem,
  workflowAgentLabel,
} from '@pocket-agent/core';
import type { ProviderId, WorkflowDraftView } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  ClipboardCheck,
  FilePen,
  LoaderCircle,
  Workflow,
  type LucideIcon,
} from 'lucide-react-native';
import type { ReactNode } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated from 'react-native-reanimated';
import { enter, exit, layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { useDevices } from '@/lib/data';
import { useDrafts, useWorkflows } from '@/lib/workflows';
import {
  Button,
  Card,
  CountBubble,
  Divider,
  Dot,
  IconButton,
  Press,
  T,
  toneColor,
  type Tone,
} from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';
import { AgentLogo } from '../sessions/badges';
import { draftName, draftTone, runTone } from './parts';
import { CreateActions, UpdateRequired, WorkflowOnboarding } from './workflow-onboarding';

/** Starts the chat that writes a workflow; the user finishes the sentence. */
const DESCRIBE_PROMPT = 'Set up a workflow: ';

/** A run's status as an icon in its colour: done, failed, waiting, stopped, going. */
const RUN_ICON: Record<Tone, LucideIcon> = {
  success: CircleCheck,
  danger: CircleX,
  warning: CircleAlert,
  muted: CircleDashed,
  primary: LoaderCircle,
  default: CircleDashed,
  inverse: CircleDashed,
};

/** Where a workflow stands, in one word and a colour. */
function workflowState(w: WorkflowListItem): { label: string; tone: Tone } {
  if (w.eligibleRev !== null) return { label: 'Needs approval', tone: 'warning' };
  if (w.activeRev === null) return { label: 'Not active', tone: 'muted' };
  if (!w.enabled) return { label: 'Off', tone: 'muted' };
  return { label: 'Active', tone: 'success' };
}

const sentenceCase = (s: string) => s.replace(/^./, (x) => x.toUpperCase());

/** A label and its value, the labels lined up in one column. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 22 }}>
      <T variant="small" tone="muted" style={{ width: 76 }}>
        {label}
      </T>
      <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        {children}
      </View>
    </View>
  );
}

/** One workflow as a card: name and state, its agent and revision, then its last and next run. */
function WorkflowCard({
  workflow: w,
  online,
  drafts,
  index,
}: {
  workflow: WorkflowListItem;
  online: boolean;
  drafts: number;
  index: number;
}) {
  const { c } = useTheme();
  const router = useRouter();
  const state = workflowState(w);
  const runTone_ = w.lastRunStatus ? runTone(w.lastRunStatus) : 'muted';
  const RunIcon = RUN_ICON[runTone_];
  const meta = [
    workflowAgentLabel(w.agentId, agentName),
    w.activeRev !== null ? `Revision ${w.activeRev}` : null,
    drafts ? (drafts === 1 ? '1 draft' : `${drafts} drafts`) : null,
  ].filter(Boolean);
  const next = !w.enabled ? 'Turned off' : w.nextRunAt ? sentenceCase(timeAgo(w.nextRunAt)) : 'Not scheduled';
  return (
    // No entering of its own: it is inside a section that rises (nested entering animations can stay
    // invisible on Android).
    <Animated.View layout={layout}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`${w.name}, ${state.label}`}
        testID="workflow-row"
        scale={0.98}
        onPress={() => router.push({ pathname: '/workflows/[id]', params: { id: w.workflowId } })}
      >
        <Card style={{ padding: 16, gap: 12 }}>
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <T variant="bodyMedium" numberOfLines={1} style={{ flex: 1, fontSize: 17 }}>
                {w.name}
              </T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Dot color={toneColor(c, state.tone)} size={7} />
                <T variant="smallMedium" tone={state.tone}>
                  {state.label}
                </T>
              </View>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {w.agentId && <AgentLogo provider={w.agentId as ProviderId} size={16} />}
              <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                {meta.join(' · ')}
              </T>
            </View>
          </View>
          <Divider />
          <View style={{ gap: 8 }}>
            <Fact label="Last run">
              {w.lastRunStatus ? (
                <>
                  <RunIcon size={16} color={toneColor(c, runTone_)} strokeWidth={2.2} />
                  <T variant="small" tone={runTone_} numberOfLines={1} style={{ flexShrink: 1 }}>
                    {runStatusText(w.lastRunStatus, online)}
                    {w.lastRunAt ? ` · ${timeAgo(w.lastRunAt)}` : ''}
                  </T>
                </>
              ) : (
                <T variant="small" tone="muted">
                  Not yet
                </T>
              )}
            </Fact>
            <Fact label="Next run">
              <T variant="small" tone={w.enabled && w.nextRunAt ? 'default' : 'muted'} numberOfLines={1}>
                {next}
              </T>
            </Fact>
          </View>
        </Card>
      </Press>
    </Animated.View>
  );
}

/** A draft of a new workflow: its name and where it stands. */
function DraftCard({ draft, index }: { draft: WorkflowDraftView; index: number }) {
  const { c } = useTheme();
  const router = useRouter();
  return (
    // No entering of its own: it is inside a section that rises (nested entering animations can stay
    // invisible on Android).
    <Animated.View layout={layout}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`Draft: ${draftName(draft)}`}
        testID="workflow-draft-row"
        scale={0.98}
        onPress={() =>
          router.push({
            pathname: '/workflows/edit',
            params: { deviceId: draft.deviceId, draftId: draft.draftId },
          })
        }
      >
        <Card style={{ padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <FilePen size={18} color={c.mutedForeground} />
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <T variant="bodyMedium" numberOfLines={1}>
              {draftName(draft)}
            </T>
            <T variant="small" tone={draftTone(draft.status)} numberOfLines={1}>
              {DRAFT_STATUS_TEXT[draft.status]}
            </T>
          </View>
          <ChevronRight size={18} color={c.mutedForeground} />
        </Card>
      </Press>
    </Animated.View>
  );
}

/** The PC's status on one quiet line: a dot and "SRM PC online" on the left, when it last synced on the right. */
function PcStatus({ device }: { device: WorkflowDevice }) {
  const { c } = useTheme();
  const f = freshness(device);
  const state = device.removed ? 'removed' : f.online ? 'online' : 'offline';
  const synced = f.synced.replace(/^Last synced/, 'Synced');
  return (
    <View
      accessible
      accessibilityLabel={`${device.name} ${state}. ${synced}.`}
      testID="workflow-freshness"
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 4 }}
    >
      <Dot color={f.online ? c.success : c.mutedForeground} size={8} />
      <T variant="smallMedium" numberOfLines={1} style={{ flex: 1 }}>
        {device.name} {state}
      </T>
      <T variant="small" tone="muted" numberOfLines={1}>
        {synced}
      </T>
    </View>
  );
}

/** One PC's workflows: its status line, the update it needs (if any), then a card per workflow and draft. */
function PcGroup({
  device,
  workflows,
  drafts,
  standalone,
  index,
}: {
  device: WorkflowDevice;
  workflows: WorkflowListItem[];
  drafts: WorkflowDraftView[];
  standalone: WorkflowDraftView[];
  index: number;
}) {
  const { online } = freshness(device);
  const empty = !workflows.length && !standalone.length;
  return (
    <Animated.View entering={enter.rise(index)} layout={layout} style={{ gap: 12 }} testID="workflow-pc">
      <PcStatus device={device} />
      {!device.supportsWorkflows && !device.removed && <UpdateRequired />}
      {workflows.map((w, i) => (
        <WorkflowCard
          key={w.workflowId}
          workflow={w}
          online={online}
          index={i}
          drafts={drafts.filter((d) => d.workflowId === w.workflowId).length}
        />
      ))}
      {standalone.map((d, i) => (
        <DraftCard key={d.draftId} draft={d} index={workflows.length + i} />
      ))}
      {empty && (
        <T variant="small" tone="muted" style={{ paddingHorizontal: 4 }}>
          No workflows on this PC yet.
        </T>
      )}
    </Animated.View>
  );
}

type Place = { path: string; name: string };

/** Where a chat on the PC starts: its first folder (its home folder, unless the owner limited folders). */
function usePlace(device: WorkflowDevice | undefined): Place | null {
  const pc = useDevices().state.data?.find((d) => d.id === device?.deviceId);
  return device && freshness(device).online && pc?.projects[0] ? pc.projects[0] : null;
}

/** AI first (docs/workflow-ai-first-plan.md): a chat on the PC writes the workflow. */
function startDescribing(router: ReturnType<typeof useRouter>, device: WorkflowDevice, place: Place) {
  router.push({
    pathname: '/new-chat',
    params: { deviceId: device.deviceId, path: place.path, name: place.name, prompt: DESCRIBE_PROMPT },
  });
}

/** The PC's name with its status (a dot and Online / Offline), under the screen's title. */
function PcSubtitle({ device }: { device: WorkflowDevice }) {
  const { c } = useTheme();
  const { online } = freshness(device);
  return (
    <View
      accessible
      accessibilityLabel={`${device.name}, ${online ? 'online' : 'offline'}`}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
      testID="workflow-freshness"
    >
      <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
        {device.name}
      </T>
      <Dot color={online ? c.success : c.mutedForeground} size={6} />
      <T variant="captionMedium" tone={online ? 'success' : 'muted'}>
        {online ? 'Online' : 'Offline'}
      </T>
    </View>
  );
}

/** A PC with no workflows yet: the update it needs (if any), then the first-workflow onboarding. */
function FirstWorkflow({ device }: { device: WorkflowDevice }) {
  const router = useRouter();
  const place = usePlace(device);
  return (
    <Animated.View entering={enter.fade} style={{ flex: 1, gap: 28 }}>
      {!device.supportsWorkflows && <UpdateRequired />}
      <WorkflowOnboarding
        onCreateWithAi={place ? () => startDescribing(router, device, place) : null}
        onBuildManually={() =>
          router.push({ pathname: '/workflows/edit', params: { deviceId: device.deviceId } })
        }
      />
    </Animated.View>
  );
}

/** Run approvals behind a button, with how many wait on its corner. */
function AsksButton({ count }: { count: number }) {
  const router = useRouter();
  const { c } = useTheme();
  return (
    <View>
      <IconButton
        icon={ClipboardCheck}
        label={count ? `Run approvals, ${count} waiting` : 'Run approvals'}
        tone="default"
        filled
        size={44}
        testID="open-workflow-asks"
        onPress={() => router.push('/workflows/asks')}
      />
      {count > 0 && (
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
          <CountBubble count={count} />
        </Animated.View>
      )}
    </View>
  );
}

/**
 * Workflows, grouped by PC, read from the cloud copy (works with the PC offline). Opened from a PC
 * (Devices → a PC → Workflows): only that PC's workflows.
 */
export function WorkflowsScreen({ deviceId }: { deviceId?: string | undefined } = {}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const list = useWorkflows();
  const open = useDrafts({ open: true });
  const data = list.state.data;
  const drafts = (open.state.data ?? []).filter(isOpenDraft);
  const known = new Set((data?.workflows ?? []).map((w) => w.workflowId));
  // Drafts that belong to no workflow shown: new workflows, and ones whose workflow was deleted.
  const standalone = drafts.filter((d) => !d.workflowId || !known.has(d.workflowId));
  const devices = (data?.devices ?? []).filter(
    (d) =>
      (!deviceId || d.deviceId === deviceId) &&
      (!d.removed ||
        data!.workflows.some((w) => w.deviceId === d.deviceId) ||
        standalone.some((s) => s.deviceId === d.deviceId)),
  );

  const live = devices.filter((d) => !d.removed);
  // No workflows and no drafts on any PC shown: the first-workflow onboarding, for one PC (the one
  // opened, else the first online one).
  const none =
    !!data &&
    live.length > 0 &&
    !data.workflows.some((w) => devices.some((d) => d.deviceId === w.deviceId)) &&
    !standalone.some((x) => devices.some((d) => d.deviceId === x.deviceId));
  const first = none ? (live.find((d) => freshness(d).online) ?? live[0]!) : null;
  // Where new workflows go from the actions at the foot: the PC opened, else the first online one.
  const target = first ?? live.find((d) => freshness(d).online) ?? live[0] ?? null;

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar
        title="Workflows"
        // The first-workflow screen names the PC here; the list says it on its own line instead.
        subtitle={first ? <PcSubtitle device={first} /> : undefined}
        right={<AsksButton count={data?.pendingAsks ?? 0} />}
      />
      <ScrollView
        contentContainerStyle={{
          flexGrow: 1,
          padding: 16,
          gap: 22,
          paddingBottom: first || !target ? insets.bottom + 24 : 16,
        }}
        refreshControl={
          <RefreshControl
            refreshing={list.refreshing}
            onRefresh={() => void Promise.all([list.refresh(), open.refresh()])}
            tintColor={c.primary}
            colors={[c.primary]}
            progressBackgroundColor={c.card}
          />
        }
      >
        {list.state.status === 'loading' && (
          <Animated.View exiting={exit.fade} style={{ gap: 10 }} accessibilityState={{ busy: true }}>
            <Skeleton height={44} />
            <Skeleton height={120} />
          </Animated.View>
        )}
        {list.state.status === 'error' && (
          <View style={{ gap: 12 }}>
            <Notice>{list.state.error}</Notice>
            <Button label="Try again" variant="outline" size="sm" onPress={() => void list.refresh()} />
          </View>
        )}
        {list.state.status === 'ready' && list.state.error && (
          <T variant="small" tone="muted" accessibilityLiveRegion="polite">
            Showing the last known state; refreshing failed: {list.state.error}
          </T>
        )}
        {data && devices.length === 0 && (
          <EmptyState
            icon={Workflow}
            title="No PCs yet"
            body="Workflows run on a paired PC. Pair one on the Devices tab first."
          />
        )}
        {first && <FirstWorkflow device={first} />}
        {data &&
          !first &&
          devices.map((d, i) => (
            <PcGroup
              key={d.deviceId}
              index={i}
              device={d}
              workflows={data.workflows.filter((w) => w.deviceId === d.deviceId)}
              drafts={drafts.filter((x) => x.deviceId === d.deviceId)}
              standalone={standalone.filter((x) => x.deviceId === d.deviceId)}
            />
          ))}
      </ScrollView>
      {/* The list scrolls; the ways to add one stay at the foot. */}
      {data && !first && target && (
        <View
          style={{
            paddingHorizontal: 16,
            paddingTop: 10,
            paddingBottom: insets.bottom + 8,
            backgroundColor: c.background,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: c.border,
          }}
        >
          <ListActions device={target} />
        </View>
      )}
    </View>
  );
}

/** The foot of the list: Create with AI (a chat on the PC writes it) and Build manually (the form). */
function ListActions({ device }: { device: WorkflowDevice }) {
  const router = useRouter();
  const place = usePlace(device);
  return (
    <CreateActions
      onCreateWithAi={place ? () => startDescribing(router, device, place) : null}
      onBuildManually={() =>
        router.push({ pathname: '/workflows/edit', params: { deviceId: device.deviceId } })
      }
    />
  );
}
