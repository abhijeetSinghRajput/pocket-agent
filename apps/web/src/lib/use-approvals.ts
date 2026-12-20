'use client';

import { addApproval } from '@pocket-agent/core';
import { ApprovalListResponse, type ApprovalDto } from '@pocket-agent/protocol';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { apiRequest } from '@/lib/api';
import { useLiveEvents, useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/use-poll';

/** Pending (or recent) approvals, refreshed live. Approval state always comes from the API. */
/**
 * Approvals decided or expired (from live events), by id: a fetch that started before the decision can't bring one
 * back into the pending list.
 */
const decided = new Set<string>();

export function useApprovals(scope: 'pending' | 'all' = 'pending') {
  const client = useQueryClient();
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/approvals?status=${scope}`, ApprovalListResponse, { signal }).then((r) =>
        scope === 'pending' ? r.approvals.filter((a) => !decided.has(a.id)) : r.approvals,
      ),
    [scope],
  );
  // Kept polling every 30 s even while live: a missed update must not leave a request unanswerable.
  const poll = usePoll(['approvals', scope], fetcher, 5_000, 30_000);
  // New requests and decisions carry what they change: applied in place, no request. Fetched only for a request
  // too large to send whole, an older server's event, or after a reconnect.
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'approval.created' && !e.payload.approval,
  );
  useLiveEvents((e) => {
    if (e.eventType === 'approval.created' && e.payload.approval) {
      const a = e.payload.approval;
      if (decided.has(a.id) || (scope === 'pending' && a.status !== 'Pending')) return;
      client.setQueryData<ApprovalDto[]>(['approvals', scope], (list) => addApproval(list, a));
      return;
    }
    if (e.eventType !== 'approval.updated') return;
    const { approvalId, status } = e.payload;
    if (status === 'Pending') return void poll.refresh();
    decided.add(approvalId);
    if (decided.size > 500) decided.delete(decided.values().next().value!);
    client.setQueryData<ApprovalDto[]>(['approvals', scope], (list) =>
      list
        ? scope === 'pending'
          ? list.filter((a) => a.id !== approvalId)
          : list.map((a) => (a.id === approvalId ? { ...a, status } : a))
        : list,
    );
  });
  return poll;
}
