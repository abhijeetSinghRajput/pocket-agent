'use client';

import type {
  RunDetailResponse,
  RunView,
  WorkflowAskView,
  WorkflowDetailResponse,
  WorkflowListResponse,
} from '@pocket-agent/core';
import type { WorkflowDefinition, WorkflowDraftView } from '@pocket-agent/protocol';
import { useCallback, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/use-poll';
import { isWorkflowEvent } from '@/lib/workflows';

/**
 * Workflow data, read from the cloud copy (works with the PC offline). Live workflow events
 * re-fetch it; without a live connection it polls slowly (usePoll).
 */

function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return apiRequest(path, null, { signal }) as Promise<T>;
}

function useWorkflowPoll<T>(key: unknown[], path: string, intervalMs = 30_000) {
  const fetcher = useCallback((signal: AbortSignal) => get<T>(path, signal), [path]);
  const poll = usePoll<T>(key, fetcher, intervalMs);
  useLiveRefresh(() => void poll.refresh(), isWorkflowEvent);
  return poll;
}

export const useWorkflowList = () => useWorkflowPoll<WorkflowListResponse>(['workflows'], '/workflows');

export const useWorkflow = (id: string) =>
  useWorkflowPoll<WorkflowDetailResponse>(['workflow', id], `/workflows/${id}`);

export const useWorkflowRun = (runId: string) =>
  useWorkflowPoll<RunDetailResponse>(['workflow-run', runId], `/workflows/runs/${runId}`, 15_000);

export const useWorkflowAsks = (status: 'Pending' | 'all') =>
  useWorkflowPoll<{ asks: WorkflowAskView[] }>(['workflow-asks', status], `/workflows/asks?status=${status}`);

/** Open drafts (all PCs): the list shows new-workflow drafts, which belong to no workflow yet. */
export const useOpenDrafts = () =>
  useWorkflowPoll<{ drafts: WorkflowDraftView[] }>(['workflow-drafts', 'open'], '/workflows/drafts?open=1');

/** Every draft (any status), for the editor to find the one it was opened with. */
export const useAllDrafts = () =>
  useWorkflowPoll<{ drafts: WorkflowDraftView[] }>(['workflow-drafts', 'all'], '/workflows/drafts');

const RUNS_PAGE = 30;

/** A workflow's runs, newest first: the newest page live, older pages on "Load older". */
export function useWorkflowRuns(id: string) {
  const head = useWorkflowPoll<{ runs: RunView[] }>(
    ['workflow-runs', id],
    `/workflows/${id}/runs?limit=${RUNS_PAGE}`,
  );
  const [older, setOlder] = useState<RunView[]>([]);
  const [done, setDone] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newest = head.state.data?.runs ?? [];
  const seen = new Set(newest.map((r) => r.runId));
  const runs = [...newest, ...older.filter((r) => !seen.has(r.runId))];
  const last = runs[runs.length - 1];
  const hasMore = !done && newest.length >= RUNS_PAGE && !!last?.startedAt;

  const loadMore = async () => {
    if (!last?.startedAt) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await get<{ runs: RunView[] }>(
        `/workflows/${id}/runs?limit=${RUNS_PAGE}&before=${encodeURIComponent(last.startedAt)}`,
      );
      setOlder((prev) => [...prev, ...page.runs]);
      if (page.runs.length < RUNS_PAGE) setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };
  return { state: head.state, runs, hasMore, loadMore, loadingMore, error, refresh: head.refresh };
}

export function useWorkflowSettings() {
  return usePoll<{ historyRetentionDays: number }>(
    ['workflow-settings'],
    (signal) => get('/workflows/settings', signal),
    5 * 60_000,
  );
}

// ───────────── Writes ─────────────

/** Relays a request to the PC (needs it online; see apps/api/src/workflows/routes.ts). */
export type WorkflowRequest =
  | { op: 'approveRevision'; rev: number; revHash: string; policyHash: string }
  | {
      op: 'rejectRevision' | 'discardRevision' | 'restoreRevision';
      rev: number;
      revHash: string;
      reason?: string;
    }
  | { op: 'setEnabled'; enabled: boolean }
  | { op: 'delete' }
  | { op: 'deleteHistory' }
  | { op: 'runNow' }
  | { op: 'cancelRun'; runId: string };

export const workflowRequest = (workflowId: string, body: WorkflowRequest) =>
  apiRequest(`/workflows/${workflowId}/request`, null, { method: 'POST', body }) as Promise<{
    ok: true;
    eligibleRev?: number | null;
  }>;

type DraftResponse = Promise<{ draft: WorkflowDraftView }>;

export const createDraft = (request: {
  draftId: string;
  deviceId: string;
  workflowId: string | null;
  baseRev: number | null;
  baseRevHash: string | null;
  body: { definition: WorkflowDefinition };
}) => apiRequest('/workflows/drafts', null, { method: 'POST', body: request }) as DraftResponse;

export const updateDraft = (draftId: string, version: number, definition: WorkflowDefinition) =>
  apiRequest(`/workflows/drafts/${draftId}`, null, {
    method: 'PUT',
    headers: { 'If-Match': String(version) },
    body: { body: { definition } },
  }) as DraftResponse;

export const discardDraft = (draftId: string) =>
  apiRequest(`/workflows/drafts/${draftId}/discard`, null, { method: 'POST', body: {} }) as DraftResponse;

export const rebaseDraft = (draftId: string, onto: { rev: number; hash: string }) =>
  apiRequest(`/workflows/drafts/${draftId}/rebase`, null, {
    method: 'POST',
    body: { newDraftId: globalThis.crypto.randomUUID(), onRev: onto.rev, onRevHash: onto.hash },
  }) as DraftResponse;

export const decideAsk = (askId: string, decision: 'allow' | 'deny') =>
  apiRequest(`/workflows/asks/${askId}/decide`, null, { method: 'POST', body: { decision } });

export const saveWorkflowSettings = (historyRetentionDays: number) =>
  apiRequest('/workflows/settings', null, { method: 'PUT', body: { historyRetentionDays } }) as Promise<{
    historyRetentionDays: number;
  }>;
