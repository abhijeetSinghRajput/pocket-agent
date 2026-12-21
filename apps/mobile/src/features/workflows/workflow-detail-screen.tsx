import {
  freshness,
  isOpenDraft,
  REVISION_STATUS_TEXT,
  revisionActions,
  RUN_ISSUE_TEXT,
  runStatusText,
  timeAgo,
  type RevisionView,
  type RunView,
  type WorkflowListItem,
} from '@pocket-agent/core';
import type { WorkflowDefinition, WorkflowDraftView } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ChevronRight, Pencil, Play, Trash2, Workflow } from 'lucide-react-native';
import { useRef, useState, type ComponentRef } from 'react';
import { RefreshControl, ScrollView, useWindowDimensions, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { enter, exit, layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import {
  createDraft,
  discardDraft,
  headRevision,
  isStale,
  olderRuns,
  rebaseDraft,
  requestErrorText,
  RUNS_PAGE,
  useRefreshWorkflows,
  useWorkflow,
  useWorkflowRuns,
  workflowRequest,
} from '@/lib/workflows';
import { Badge, Button, buzz, Card, Divider, Press, T, thud } from '@/ui/core';
import { GROUP_GAP, GroupTile } from '@/ui/group-tile';
import { JumpPill } from '@/ui/jump-pill';
import { EmptyState, Notice, Roll, Skeleton } from '@/ui/feedback';
import { Toggle } from '@/ui/form';
import { NavBar } from '@/ui/screen';
import { Sheet } from '@/ui/sheet';
import { useToast } from '@/ui/toast';
import { ApprovalSheet, type RevisionDecision } from './approval-sheet';
import { conflictTarget, DraftCard, type DraftAction } from './draft-card';
import {
  FreshnessBanner,
  InfoRow,
  JsonBlock,
  NeedsPcOnline,
  revisionTone,
  RowCard,
  runTone,
  Section,
  stamp,
  WorkflowOverview,
  AgentLabel,
} from './parts';

/** One revision in the history: its state, who decided, and the decisions it offers. */
function RevisionCard({
  revision: r,
  workflow,
  online,
  head,
  busy,
  onReview,
  onDecide,
  index,
  first,
  last,
}: {
  revision: RevisionView;
  workflow: WorkflowListItem;
  online: boolean;
  head: boolean;
  busy: string | null;
  onReview: (r: RevisionView) => void;
  onDecide: (op: 'restoreRevision' | 'rejectRevision' | 'discardRevision', r: RevisionView) => void;
  index: number;
  first: boolean;
  last: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const can = revisionActions(r, workflow, online);
  const eligible = workflow.eligibleRev === r.rev;
  const status = r.state?.status;
  const key = (op: string) => `${op}:${r.rev}`;
  const working = busy !== null;
  const offers = can.approve || can.reject || can.discard || can.restore;
  return (
    // No entering of its own: it is inside a section that rises (nested entering animations can stay
    // invisible on Android).
    <Animated.View layout={layout}>
      <RowCard accent={eligible} first={first} last={last} testID={`revision-${r.rev}`}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <T variant="bodyMedium" style={{ flex: 1 }}>
            Revision {r.rev}
          </T>
          <Badge
            label={status ? REVISION_STATUS_TEXT[status] : 'Unknown'}
            tone={revisionTone(status)}
            dot={eligible}
          />
        </View>
        <T variant="caption" tone="muted">
          {r.origin.kind === 'draft' ? 'From a draft' : 'Set up by AI in a chat'} · {stamp(r.createdAt)}
          {r.state?.changedAt && status !== 'pending' ? ` · decided ${stamp(r.state.changedAt)}` : ''}
          {r.state?.supersededByRev ? ` · by revision ${r.state.supersededByRev}` : ''}
        </T>
        {r.state?.reason && (
          <T variant="small" tone="muted">
            “{r.state.reason}”
          </T>
        )}
        {eligible && (
          <T variant="small" tone="primary">
            Revision {r.rev} is ready; approve to activate.
          </T>
        )}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 }}>
          {(can.approve || (eligible && status === 'pending')) && (
            <Button
              label="Review and approve"
              size="sm"
              testID="review-revision"
              disabled={working}
              onPress={() => onReview(r)}
            />
          )}
          {(can.reject || (eligible && status === 'pending')) && (
            <Button
              label="Reject"
              size="sm"
              variant="outline"
              loading={busy === key('rejectRevision')}
              disabled={!can.reject || working}
              onPress={() => onDecide('rejectRevision', r)}
            />
          )}
          {(can.discard || (eligible && status === 'pending')) && (
            <Button
              label="Discard"
              size="sm"
              variant="outline"
              loading={busy === key('discardRevision')}
              disabled={!can.discard || working}
              onPress={() => onDecide('discardRevision', r)}
            />
          )}
          {(can.restore || (can.disabledReason && (status === 'rejected' || status === 'discarded'))) && (
            <Button
              label="Restore"
              size="sm"
              variant="outline"
              testID="restore-revision"
              loading={busy === key('restoreRevision')}
              disabled={!can.restore || working}
              onPress={() => onDecide('restoreRevision', r)}
            />
          )}
          <Button
            label={open ? 'Hide definition' : 'Definition'}
            size="sm"
            variant="ghost"
            onPress={() => setOpen((o) => !o)}
          />
          {!head && (
            <Button
              label="Edit from here"
              size="sm"
              variant="ghost"
              onPress={() =>
                router.push({
                  pathname: '/workflows/edit',
                  params: {
                    deviceId: workflow.deviceId,
                    workflowId: workflow.workflowId,
                    fromRev: String(r.rev),
                  },
                })
              }
            />
          )}
        </View>
        {can.disabledReason && !offers && (
          <T variant="caption" tone="muted">
            {can.disabledReason}
          </T>
        )}
        {open && (
          <Animated.View entering={enter.fade} exiting={exit.fade}>
            <JsonBlock value={r.definition} maxHeight={320} />
          </Animated.View>
        )}
      </RowCard>
    </Animated.View>
  );
}

function RunRow({ run, workflowId, online }: { run: RunView; workflowId: string; online: boolean }) {
  const { c } = useTheme();
  const router = useRouter();
  const text = runStatusText(run.status, online);
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={`Run ${stamp(run.startedAt)}, ${text}`}
      testID="workflow-run-row"
      scale={0.98}
      onPress={() =>
        router.push({
          pathname: '/workflows/[id]/runs/[runId]',
          params: { id: workflowId, runId: run.runId },
        })
      }
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="smallMedium" tone={runTone(run.status)} numberOfLines={1}>
          {text}
        </T>
        <T variant="caption" tone="muted" numberOfLines={1}>
          {stamp(run.startedAt)} · revision {run.rev}
          {run.trigger.kind === 'manual' ? ' · Run now' : run.trigger.catchUp ? ' · catch-up' : ''}
        </T>
      </View>
      <ChevronRight size={18} color={c.mutedForeground} />
    </Press>
  );
}

/** Older runs, loaded on demand under the newest page. */
function useOlderRuns(workflowId: string, first: RunView[]) {
  const [older, setOlder] = useState<RunView[]>([]);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const all = [...first, ...older.filter((o) => !first.some((f) => f.runId === o.runId))];
  const last = all[all.length - 1];
  const more = !done && first.length >= RUNS_PAGE && !!last?.startedAt;
  const load = async () => {
    if (!last?.startedAt) return;
    setLoading(true);
    try {
      const page = await olderRuns(workflowId, last.startedAt);
      setOlder((o) => [...o, ...page]);
      if (page.length < RUNS_PAGE) setDone(true);
    } finally {
      setLoading(false);
    }
  };
  return { all, more, loading, load };
}

/**
 * One workflow, from the cloud copy: freshness, what runs, the revision history with the eligible
 * revision's decisions, drafts with their status, and runs. Acting on execution needs the PC online.
 */
export function WorkflowDetailScreen({ workflowId }: { workflowId: string }) {
  const insets = useSafeAreaInsets();
  // The ready notice takes you down to the Revisions section (like Profile's update notice).
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [revisionsY, setRevisionsY] = useState<number | null>(null);
  const [scrollY, setScrollY] = useState(0);
  const { height } = useWindowDimensions();
  const { c } = useTheme();
  const router = useRouter();
  const toast = useToast();
  const wf = useWorkflow(workflowId);
  const runs = useWorkflowRuns(workflowId);
  const refreshAll = useRefreshWorkflows();
  const [busy, setBusy] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<RevisionView | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const older = useOlderRuns(workflowId, runs.state.data ?? []);

  const data = wf.state.data;
  const online = freshness(data?.device).online;

  /** Runs one action; a refusal says why (offline, the revision changed…) and the screen refetches. */
  async function act(key: string, fn: () => Promise<unknown>, done?: string): Promise<boolean> {
    setBusy(key);
    setNotice(null);
    setSheetError(null);
    try {
      await fn();
      buzz(true);
      if (done) toast({ title: done, tone: 'success', key: `workflow-${key}` });
      return true;
    } catch (err) {
      buzz(false);
      const text = requestErrorText(err);
      if (isStale(err)) {
        setReviewing(null);
        setNotice(text);
      } else if (reviewing) setSheetError(text);
      else toast({ title: text, tone: 'danger', key: `workflow-${key}` });
      return false;
    } finally {
      setBusy(null);
      void refreshAll();
    }
  }

  const decide = (op: RevisionDecision | 'restoreRevision', r: RevisionView) =>
    void act(
      `${op}:${r.rev}`,
      () =>
        workflowRequest(
          workflowId,
          op === 'approveRevision'
            ? { op, rev: r.rev, revHash: r.hash, policyHash: r.policyHash }
            : { op, rev: r.rev, revHash: r.hash },
        ),
      {
        approveRevision: `Revision ${r.rev} approved`,
        rejectRevision: `Revision ${r.rev} rejected`,
        discardRevision: `Revision ${r.rev} discarded`,
        restoreRevision: `Revision ${r.rev} restored`,
      }[op],
    ).then((ok) => {
      if (ok) setReviewing(null);
    });

  const onDraft = (action: DraftAction, d: WorkflowDraftView) => {
    const key = `${action}:${d.draftId}`;
    if (action === 'discard') void act(key, () => discardDraft(d.draftId), 'Draft discarded');
    else if (action === 'rebase') {
      const target = conflictTarget(d, data?.revisions ?? []);
      if (target)
        void act(key, () => rebaseDraft(d.draftId, target), 'Rebased: a new draft waits for your PC');
    } else
      void act(
        key,
        async () => {
          await createDraft({
            deviceId: d.deviceId,
            workflowId: null,
            base: null,
            definition: d.body.definition as WorkflowDefinition,
          });
          await discardDraft(d.draftId).catch(() => undefined);
        },
        'Saved as a new workflow draft',
      );
  };

  if (wf.state.status !== 'ready') {
    const gone = wf.state.status === 'error' && /not found/i.test(wf.state.error);
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        <NavBar title="Workflow" />
        <View style={{ padding: 16, gap: 12 }}>
          {wf.state.status === 'loading' && (
            <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
              <Skeleton height={44} />
              <Skeleton height={160} />
            </View>
          )}
          {gone && (
            <EmptyState
              icon={Workflow}
              title="Workflow not found"
              body="It may have been deleted on your PC."
              action="All workflows"
              onAction={() => router.replace('/workflows')}
            />
          )}
          {wf.state.status === 'error' && !gone && (
            <>
              <Notice>{wf.state.error}</Notice>
              <Button label="Try again" variant="outline" size="sm" onPress={() => void wf.refresh()} />
            </>
          )}
        </View>
      </View>
    );
  }

  const { workflow: w, revisions, drafts, device } = data!;
  const issue = w.lastRunStatus === 'succeeded' ? w.lastRunIssue : null;
  const headRev = headRevision(revisions)?.rev;
  const eligible = revisions.find((r) => r.rev === w.eligibleRev) ?? null;
  // In plain words: the active revision, or the newest one while nothing is approved yet.
  const shown =
    revisions.find((r) => r.rev === w.activeRev) ?? [...revisions].sort((x, y) => y.rev - x.rev)[0] ?? null;
  const openDrafts = drafts.filter(isOpenDraft);
  // Closed drafts: the last few, for what became of them.
  const closedDrafts = drafts.filter((d) => !isOpenDraft(d)).slice(0, 3);

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title={w.name} />
      <ScrollView
        ref={scroll}
        onScroll={(e) => setScrollY(e.nativeEvent.contentOffset.y)}
        scrollEventThrottle={64}
        contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: insets.bottom + 32 }}
        refreshControl={
          <RefreshControl
            refreshing={wf.refreshing}
            onRefresh={() => void Promise.all([wf.refresh(), runs.refresh()])}
            tintColor={c.primary}
            colors={[c.primary]}
            progressBackgroundColor={c.card}
          />
        }
      >
        <FreshnessBanner device={device} />
        {notice && <Notice tone="warning">{notice}</Notice>}

        <Animated.View entering={enter.rise(0)}>
          <Card style={{ padding: 16, gap: 10 }}>
            <InfoRow label="Agent" value={<AgentLabel agentId={w.agentId} />} />
            <InfoRow
              label="Active"
              value={w.activeRev !== null ? `Revision ${w.activeRev}` : 'No approved revision yet'}
            />
            <InfoRow label="Next run" value={w.enabled && w.nextRunAt ? timeAgo(w.nextRunAt) : '—'} />
            <InfoRow
              label="Last run"
              value={
                w.lastRunStatus ? (
                  <Roll
                    text={`${issue ? RUN_ISSUE_TEXT : runStatusText(w.lastRunStatus, online)}${w.lastRunAt ? ` · ${timeAgo(w.lastRunAt)}` : ''}`}
                    variant="small"
                    tone={issue ? 'warning' : runTone(w.lastRunStatus)}
                  />
                ) : (
                  'Never'
                )
              }
            />
            {issue && (
              <T variant="small" tone="muted" testID="workflow-last-run-issue">
                {issue}
              </T>
            )}
            <Divider />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <T variant="bodyMedium" style={{ flex: 1 }}>
                Runs on schedule
              </T>
              <Toggle
                value={w.enabled}
                label="Runs on schedule"
                testID="workflow-enabled"
                disabled={!online || busy !== null}
                onChange={(enabled) =>
                  void act('enabled', () => workflowRequest(workflowId, { op: 'setEnabled', enabled }))
                }
              />
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Button
                label="Run now"
                icon={Play}
                size="sm"
                testID="workflow-run-now"
                loading={busy === 'runNow'}
                disabled={!online || busy !== null || w.activeRev === null}
                onPress={() =>
                  void act('runNow', () => workflowRequest(workflowId, { op: 'runNow' }), 'Run started')
                }
              />
              <Button
                label="Edit"
                icon={Pencil}
                size="sm"
                variant="outline"
                testID="workflow-edit"
                onPress={() =>
                  router.push({
                    pathname: '/workflows/edit',
                    params: { deviceId: w.deviceId, workflowId: w.workflowId },
                  })
                }
              />
              <Button
                label="Delete"
                icon={Trash2}
                size="sm"
                variant="ghost"
                testID="workflow-delete"
                disabled={!online || busy !== null}
                onPress={() => setDeleting(true)}
              />
            </View>
            <NeedsPcOnline online={online} />
          </Card>
        </Animated.View>

        {shown && (
          <Section
            title={w.activeRev !== null ? 'What it does' : `What it will do (revision ${shown.rev})`}
            index={1}
            testID="workflow-what"
          >
            <Card style={{ padding: 16 }}>
              <WorkflowOverview definition={shown.definition} deviceId={w.deviceId} />
            </Card>
          </Section>
        )}

        {(openDrafts.length > 0 || closedDrafts.length > 0) && (
          <Section title="Drafts" index={1} testID="workflow-drafts">
            <View style={{ gap: GROUP_GAP }}>
              {[...openDrafts, ...closedDrafts].map((d, i, all) => (
                <DraftCard
                  key={d.draftId}
                  first={i === 0}
                  last={i === all.length - 1}
                  draft={d}
                  revisions={revisions}
                  index={i}
                  busy={busy}
                  onAction={onDraft}
                />
              ))}
            </View>
          </Section>
        )}

        <View onLayout={(e) => setRevisionsY(e.nativeEvent.layout.y)}>
          <Section title="Revisions" index={2} testID="workflow-revisions">
            <View style={{ gap: GROUP_GAP }}>
              {revisions.map((r, i) => (
                <RevisionCard
                  key={r.rev}
                  first={i === 0}
                  last={i === revisions.length - 1}
                  revision={r}
                  workflow={w}
                  online={online}
                  head={r.rev === headRev}
                  busy={busy}
                  index={i}
                  onReview={(rev) => {
                    setSheetError(null);
                    setReviewing(rev);
                  }}
                  onDecide={(op, rev) => decide(op, rev)}
                />
              ))}
            </View>
            {!revisions.length && (
              <T variant="small" tone="muted">
                No revisions synced yet.
              </T>
            )}
          </Section>
        </View>

        <Section title="Runs" index={3} testID="workflow-runs">
          {runs.state.status === 'loading' && <Skeleton height={64} />}
          {runs.state.status === 'error' && <Notice>{runs.state.error}</Notice>}
          {runs.state.status === 'ready' && older.all.length === 0 && (
            <T variant="small" tone="muted">
              No runs yet.
            </T>
          )}
          {older.all.length > 0 && (
            <View style={{ gap: GROUP_GAP }}>
              {older.all.map((r, i) => (
                <GroupTile key={r.runId} first={i === 0} last={i === older.all.length - 1}>
                  <RunRow run={r} workflowId={workflowId} online={online} />
                </GroupTile>
              ))}
            </View>
          )}
          {older.more && (
            <Button
              label="Show older runs"
              variant="outline"
              size="sm"
              loading={older.loading}
              onPress={() =>
                void older.load().catch((e: Error) => toast({ title: e.message, tone: 'danger' }))
              }
            />
          )}
        </Section>
      </ScrollView>
      {/* Like Profile's "Update waiting": while the revision to approve is further down, a pill takes you there. */}
      {eligible && revisionsY !== null && revisionsY > scrollY + height - 220 && (
        <JumpPill
          label={`Revision ${eligible.rev} waits for approval`}
          accessibilityLabel={`Revision ${eligible.rev} waits for approval. Go to it`}
          testID="revision-waiting"
          onPress={() => {
            thud();
            scroll.current?.scrollTo({ y: Math.max(0, revisionsY - 12), animated: true });
          }}
        />
      )}

      <ApprovalSheet
        open={!!reviewing}
        onClose={() => setReviewing(null)}
        workflow={w}
        revisions={revisions}
        revision={reviewing}
        online={online}
        busy={busy && reviewing && busy.endsWith(`:${reviewing.rev}`) ? busy.split(':')[0]! : null}
        error={sheetError}
        onDecide={(op, r) => decide(op, r)}
      />
      <DeleteSheet
        open={deleting}
        name={w.name}
        busy={busy}
        onClose={() => setDeleting(false)}
        onDelete={async (what) => {
          const ok = await act(
            what,
            () => workflowRequest(workflowId, { op: what }),
            what === 'delete' ? 'Workflow deleted' : 'Run history deleted',
          );
          if (!ok) return;
          setDeleting(false);
          if (what === 'delete') router.back();
        }}
      />
    </View>
  );
}

function DeleteSheet({
  open,
  name,
  busy,
  onClose,
  onDelete,
}: {
  open: boolean;
  name: string;
  busy: string | null;
  onClose: () => void;
  onDelete: (what: 'delete' | 'deleteHistory') => void;
}) {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissable={busy === null}
      title={`Delete “${name}”?`}
      description="Your PC deletes the workflow and stops its schedule. Its drafts stay, and can be saved as a new workflow."
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
        <Button
          label={busy === 'delete' ? 'Deleting…' : 'Delete workflow'}
          variant="destructive"
          size="lg"
          full
          testID="workflow-delete-confirm"
          loading={busy === 'delete'}
          disabled={busy !== null && busy !== 'delete'}
          onPress={() => onDelete('delete')}
        />
        <Button
          label={busy === 'deleteHistory' ? 'Deleting…' : 'Only delete its run history'}
          variant="outline"
          size="lg"
          full
          loading={busy === 'deleteHistory'}
          disabled={busy !== null && busy !== 'deleteHistory'}
          onPress={() => onDelete('deleteHistory')}
        />
        <Button label="Cancel" variant="ghost" size="lg" full disabled={busy !== null} onPress={onClose} />
      </View>
    </Sheet>
  );
}
