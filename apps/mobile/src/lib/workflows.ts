import {
  NEEDS_PC_ONLINE,
  newDraftRequest,
  type RevisionView,
  type RunDetailResponse,
  type RunView,
  type WorkflowAskView,
  type WorkflowDetailResponse,
  type WorkflowListResponse,
} from '@pocket-agent/core';
import {
  WorkflowDraftView,
  type BackendToWeb,
  type WorkflowDefinition,
  type WorkflowRequestOp,
} from '@pocket-agent/protocol';
import { useQueryClient } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useCallback } from 'react';
import { z } from 'zod';
import { ApiClientError, apiRequest } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/query';

/**
 * Workflow data (docs/workflow-scheduler-plan.md §5): everything is read from the cloud copy, so it
 * works with the PC offline. Display logic lives in `@pocket-agent/core` (workflows.ts); this file
 * only fetches, sends, and says which live events refresh what.
 */

/** Anything about workflows, or a PC coming and going (the freshness banner follows it). */
const workflowChange = (e: BackendToWeb) =>
  e.eventType.startsWith('workflow.') || e.eventType === 'device.status.changed';

/** All workflows, grouped by PC on screen; with the PCs, open drafts and waiting run approvals. */
export function useWorkflows() {
  const fetcher = useCallback(
    (signal: AbortSignal) => apiRequest('/workflows', null, { signal }) as Promise<WorkflowListResponse>,
    [],
  );
  const poll = usePoll(['workflows'], fetcher, 30_000);
  useLiveRefresh(() => void poll.refresh(), workflowChange, 2000);
  return poll;
}

const DraftList = z.object({ drafts: z.array(WorkflowDraftView) });

/**
 * Drafts on their own (not under a workflow): new-workflow drafts and drafts whose workflow was
 * deleted on the PC. `open` = only the ones still waiting or needing the user.
 */
export function useDrafts(filter: { deviceId?: string; workflowId?: string; open?: boolean } = {}) {
  const q = new URLSearchParams();
  if (filter.deviceId) q.set('deviceId', filter.deviceId);
  if (filter.workflowId) q.set('workflowId', filter.workflowId);
  if (filter.open) q.set('open', '1');
  const query = q.toString();
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/workflows/drafts${query ? `?${query}` : ''}`, DraftList, { signal }).then((r) => r.drafts),
    [query],
  );
  const poll = usePoll(['workflow-drafts', query], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'workflow.draft.changed' || e.eventType === 'workflow.synced',
    2000,
  );
  return poll;
}

/** One workflow: its PC, revisions (newest first) and drafts. */
export function useWorkflow(id: string) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/workflows/${id}`, null, { signal }) as Promise<WorkflowDetailResponse>,
    [id],
  );
  const poll = usePoll(['workflow', id], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) =>
      e.eventType === 'device.status.changed' ||
      e.eventType === 'workflow.draft.changed' ||
      (e.eventType === 'workflow.synced' && e.payload.workflowIds.includes(id)) ||
      (e.eventType === 'workflow.run.progress' && e.payload.workflowId === id),
    2000,
  );
  return poll;
}

export const RUNS_PAGE = 30;

/** A workflow's newest runs (older pages: `olderRuns`). */
export function useWorkflowRuns(id: string) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      (
        apiRequest(`/workflows/${id}/runs?limit=${RUNS_PAGE}`, null, { signal }) as Promise<{
          runs: RunView[];
        }>
      ).then((r) => r.runs),
    [id],
  );
  const poll = usePoll(['workflow-runs', id], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) =>
      (e.eventType === 'workflow.synced' && e.payload.workflowIds.includes(id)) ||
      (e.eventType === 'workflow.run.progress' && e.payload.workflowId === id),
    2000,
  );
  return poll;
}

/** Runs that started before `before` (the "Show older" page). */
export async function olderRuns(id: string, before: string): Promise<RunView[]> {
  const r = (await apiRequest(
    `/workflows/${id}/runs?limit=${RUNS_PAGE}&before=${encodeURIComponent(before)}`,
    null,
  )) as { runs: RunView[] };
  return r.runs;
}

/** One run: its steps (with outputs) and logs. */
export function useWorkflowRun(runId: string) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/workflows/runs/${runId}`, null, { signal }) as Promise<RunDetailResponse>,
    [runId],
  );
  const poll = usePoll(['workflow-run', runId], fetcher, 15_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) =>
      e.eventType === 'device.status.changed' ||
      e.eventType === 'workflow.synced' ||
      (e.eventType === 'workflow.run.progress' && e.payload.runId === runId),
    1500,
  );
  return poll;
}

/** Run approvals waiting for a decision. */
export function useWorkflowAsks() {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      (
        apiRequest('/workflows/asks?status=Pending', null, { signal }) as Promise<{ asks: WorkflowAskView[] }>
      ).then((r) => r.asks),
    [],
  );
  const poll = usePoll(['workflow-asks'], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'workflow.ask.changed' || e.eventType === 'device.status.changed',
    1000,
  );
  return poll;
}

/** After a change here: every workflow screen fetches again (they share the cache). */
export function useRefreshWorkflows() {
  const client = useQueryClient();
  return useCallback(
    () =>
      Promise.all(
        ['workflows', 'workflow', 'workflow-runs', 'workflow-run', 'workflow-drafts', 'workflow-asks'].map(
          (k) => client.invalidateQueries({ queryKey: [k] }),
        ),
      ).then(() => undefined),
    [client],
  );
}

// ───────────── Requests relayed to the PC (need it online) ─────────────

type RequestBody = WorkflowRequestOp extends infer O
  ? O extends unknown
    ? Omit<O, 'workflowId'>
    : never
  : never;

/** Approve / reject / discard / restore, enable, delete, Run now, Cancel: relayed live to the PC. */
export async function workflowRequest(
  workflowId: string,
  body: RequestBody,
): Promise<{ ok: true; eligibleRev?: number | null }> {
  return (await apiRequest(`/workflows/${workflowId}/request`, null, { method: 'POST', body })) as {
    ok: true;
    eligibleRev?: number | null;
  };
}

/** The revision changed under the user (a newer one arrived, or it was decided elsewhere). */
export const isStale = (err: unknown) =>
  err instanceof ApiClientError && (err.code === 'stale_approval' || err.code === 'stale_decision');

/** What a refused request says on screen. */
export function requestErrorText(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (isStale(err)) return 'This revision changed. Showing the latest.';
    if (err.code === 'device_offline') return NEEDS_PC_ONLINE;
  }
  return (err as Error).message;
}

// ───────────── Drafts (work offline) ─────────────

const DraftResponse = z.object({ draft: WorkflowDraftView });

/** Saves a new draft: an edit of `base` (the head revision) or, without one, a new workflow. */
export async function createDraft(input: {
  deviceId: string;
  workflowId: string | null;
  base: { rev: number; hash: string } | null;
  definition: WorkflowDefinition;
}): Promise<WorkflowDraftView> {
  // Hermes has no crypto.randomUUID: draft ids come from expo-crypto.
  const body = newDraftRequest(input, Crypto.randomUUID);
  return (await apiRequest('/workflows/drafts', DraftResponse, { method: 'POST', body })).draft;
}

/** Saves an edit of a draft; a draft changed elsewhere meanwhile is refused (409 with its copy). */
export async function updateDraft(
  draftId: string,
  version: number,
  definition: unknown,
): Promise<WorkflowDraftView> {
  return (
    await apiRequest(`/workflows/drafts/${draftId}`, DraftResponse, {
      method: 'PUT',
      headers: { 'if-match': String(version) },
      body: { body: { definition } },
    })
  ).draft;
}

/** The server's copy a 409 on a draft carries (version_conflict, being_checked, not_editable). */
export function serverCopy(err: unknown): WorkflowDraftView | null {
  if (!(err instanceof ApiClientError) || err.status !== 409) return null;
  const parsed = z.object({ current: WorkflowDraftView }).safeParse(err.body);
  return parsed.success ? parsed.data.current : null;
}

export async function discardDraft(draftId: string): Promise<WorkflowDraftView> {
  return (await apiRequest(`/workflows/drafts/${draftId}/discard`, DraftResponse, { method: 'POST' })).draft;
}

/** A conflict draft's content as a new draft on the current head (the old one becomes superseded). */
export async function rebaseDraft(
  draftId: string,
  on: { rev: number; hash: string },
): Promise<WorkflowDraftView> {
  return (
    await apiRequest(`/workflows/drafts/${draftId}/rebase`, DraftResponse, {
      method: 'POST',
      body: { newDraftId: Crypto.randomUUID(), onRev: on.rev, onRevHash: on.hash },
    })
  ).draft;
}

/**
 * The head: the newest revision that is active or pending. An edit is based on it (plan §5.6 base
 * check), so a draft never starts from a rejected, discarded or superseded revision.
 */
export function headRevision(revisions: RevisionView[]): RevisionView | null {
  return (
    revisions
      .filter((r) => r.state?.status === 'active' || r.state?.status === 'pending')
      .sort((a, b) => b.rev - a.rev)[0] ?? null
  );
}

// ───────────── Run approvals ─────────────

export async function decideAsk(askId: string, decision: 'allow' | 'deny'): Promise<void> {
  await apiRequest(`/workflows/asks/${askId}/decide`, null, { method: 'POST', body: { decision } });
}
