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
import { ChevronRight, ClipboardCheck, FilePen, Plus, Workflow } from 'lucide-react-native';
import { RefreshControl, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated from 'react-native-reanimated';
import { enter, exit, layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { useDevices } from '@/lib/data';
import { useDrafts, useWorkflows } from '@/lib/workflows';
import { Badge, Button, CountBubble, IconButton, Press, T } from '@/ui/core';
import { GROUP_GAP, GroupTile } from '@/ui/group-tile';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { NavBar } from '@/ui/screen';
import { AgentLogo } from '../sessions/badges';
import { draftName, draftTone, FreshnessBanner, runTone } from './parts';

/** Starts the chat that writes a workflow; the user finishes the sentence. */
const DESCRIBE_PROMPT = 'Set up a workflow: ';

function WorkflowRow({
  workflow: w,
  online,
  drafts,
}: {
  workflow: WorkflowListItem;
  online: boolean;
  drafts: number;
}) {
  const { c } = useTheme();
  const router = useRouter();
  const lines = [
    workflowAgentLabel(w.agentId, agentName),
    w.activeRev !== null ? `Revision ${w.activeRev} active` : 'No active revision',
  ];
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={w.name}
      testID="workflow-row"
      scale={0.98}
      onPress={() => router.push({ pathname: '/workflows/[id]', params: { id: w.workflowId } })}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <T variant="bodyMedium" numberOfLines={1}>
          {w.name}
        </T>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {w.agentId && <AgentLogo provider={w.agentId as ProviderId} size={16} />}
          <T variant="small" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {lines.join(' · ')}
          </T>
        </View>
        {w.lastRunStatus && (
          <T variant="caption" numberOfLines={1} tone={runTone(w.lastRunStatus)}>
            Last run: {runStatusText(w.lastRunStatus, online)}
            {w.lastRunAt ? ` · ${timeAgo(w.lastRunAt)}` : ''}
          </T>
        )}
        <T variant="caption" tone="muted" numberOfLines={1}>
          {!w.enabled ? 'Turned off' : w.nextRunAt ? `Next run ${timeAgo(w.nextRunAt)}` : 'No run scheduled'}
        </T>
        {(w.eligibleRev !== null || drafts > 0) && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
            {w.eligibleRev !== null && (
              <Animated.View entering={enter.pop}>
                <Badge label={`Revision ${w.eligibleRev} waits for approval`} tone="warning" dot />
              </Animated.View>
            )}
            {drafts > 0 && (
              <Animated.View entering={enter.pop}>
                <Badge label={drafts === 1 ? '1 open draft' : `${drafts} open drafts`} tone="primary" />
              </Animated.View>
            )}
          </View>
        )}
      </View>
      <ChevronRight size={18} color={c.mutedForeground} />
    </Press>
  );
}

function DraftRow({ draft }: { draft: WorkflowDraftView }) {
  const { c } = useTheme();
  const router = useRouter();
  return (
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
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
    >
      <FilePen size={18} color={c.mutedForeground} />
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <T variant="bodyMedium" numberOfLines={1}>
          {draftName(draft)}
        </T>
        <Badge label={DRAFT_STATUS_TEXT[draft.status]} tone={draftTone(draft.status)} />
      </View>
      <ChevronRight size={18} color={c.mutedForeground} />
    </Press>
  );
}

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
  const router = useRouter();
  const { online } = freshness(device);
  // Where the chat starts: the PC's first folder (its home folder, unless the owner limited folders).
  const pc = useDevices().state.data?.find((d) => d.id === device.deviceId);
  const place = online && pc?.projects[0] ? pc.projects[0] : null;
  const empty = !workflows.length && !standalone.length;
  const rows = workflows.length + standalone.length;
  return (
    <Animated.View entering={enter.rise(index)} layout={layout} style={{ gap: 10 }} testID="workflow-pc">
      <FreshnessBanner device={device} name={device.name} />
      {(!empty || device.removed) && (
        // A grouped list, as on the MCP page: each row its own tile, round at the group's two ends.
        <View style={{ gap: GROUP_GAP }}>
          {workflows.map((w, i) => (
            <GroupTile key={w.workflowId} first={i === 0} last={i === rows - 1}>
              <WorkflowRow
                workflow={w}
                online={online}
                drafts={drafts.filter((d) => d.workflowId === w.workflowId).length}
              />
            </GroupTile>
          ))}
          {standalone.map((d, i) => (
            <GroupTile
              key={d.draftId}
              first={workflows.length + i === 0}
              last={workflows.length + i === rows - 1}
            >
              <DraftRow draft={d} />
            </GroupTile>
          ))}
          {empty && (
            <GroupTile first last>
              <T variant="small" tone="muted" style={{ padding: 14 }}>
                No workflows on this PC.
              </T>
            </GroupTile>
          )}
        </View>
      )}
      {empty && !device.removed && (
        <T variant="small" tone="muted" style={{ paddingHorizontal: 4 }}>
          No workflows yet. Tell the AI what should happen, like “Every day at 9 PM, read my email, put
          important dates in my calendar and save notes to Notion”. It sets it up; you approve it; it runs on
          this PC on its own.
        </T>
      )}
      {!device.removed && (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {/* AI first (docs/workflow-ai-first-plan.md): a chat on this PC writes the workflow; the form is secondary. */}
          {place && (
            <Button
              label="Describe a workflow"
              size="sm"
              testID="describe-workflow"
              onPress={() =>
                router.push({
                  pathname: '/new-chat',
                  params: {
                    deviceId: device.deviceId,
                    path: place.path,
                    name: place.name,
                    prompt: DESCRIBE_PROMPT,
                  },
                })
              }
            />
          )}
          <Button
            label={place ? 'Build step by step' : 'New workflow'}
            icon={Plus}
            variant="outline"
            size="sm"
            testID="new-workflow"
            onPress={() =>
              router.push({ pathname: '/workflows/edit', params: { deviceId: device.deviceId } })
            }
          />
        </View>
      )}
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

  return (
    // The same bar as the PC's MCP page: back, title, the action; no subtitle.
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title="Workflows" right={<AsksButton count={data?.pendingAsks ?? 0} />} />
      <ScrollView
        contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: insets.bottom + 24 }}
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
        {data &&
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
    </View>
  );
}
