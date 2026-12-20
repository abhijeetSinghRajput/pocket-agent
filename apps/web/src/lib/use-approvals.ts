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
/**
 * Approvals that just arrived by live event (kept a minute): a list fetch that started before one was created can
 * answer after the event, without it; it is added back. Older than a minute, the fetched list is the truth.
 */
const arrived = new Map<string, { approval: ApprovalDto; at: number }>();
const ARRIVED_KEEP_MS = 60_000;
function withArrived(list: ApprovalDto[], scope: 'pending' | 'all'): ApprovalDto[] {
  let out = list;
  for (const [id, { approval, at }] of arrived) {
    if (Date.now() - at > ARRIVED_KEEP_MS) {
      arrived.delete(id);
      continue;
    }
    if (decided.has(id) || out.some((x) => x.id === id)) continue;
    if (scope === 'pending' && approval.status !== 'Pending') continue;
    out = addApproval(out, approval) ?? out;
  }
  return out;
}

export function useApprovals(scope: 'pending' | 'all' = 'pending') {
  const client = useQueryClient();
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/approvals?status=${scope}`, ApprovalListResponse, { signal }).then((r) =>
        withArrived(scope === 'pending' ? r.approvals.filter((a) => !decided.has(a.id)) : r.approvals, scope),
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
      arrived.set(a.id, { approval: a, at: Date.now() });
      if (decided.has(a.id) || (scope === 'pending' && a.status !== 'Pending')) return;
      client.setQueryData<ApprovalDto[]>(['approvals', scope], (list) => addApproval(list, a));
      return;
    }
    if (e.eventType !== 'approval.updated') return;
    const { approvalId, status, approval } = e.payload;
    if (status === 'Pending') {
      // Decided, waiting for the PC: the event carries it as it now is (an older server's doesn't: fetch).
      if (!approval) return void poll.refresh();
      client.setQueryData<ApprovalDto[]>(['approvals', scope], (list) =>
        list?.some((x) => x.id === approval.id)
          ? list.map((x) => (x.id === approval.id ? approval : x))
          : addApproval(list, approval),
      );
      return;
    }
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

/** Puts an approval as the server now has it into both cached lists (pending and all), in place. */
export function useApprovalCache(): (a: ApprovalDto) => void {
  const client = useQueryClient();
  return useCallback(
    (a: ApprovalDto) => {
      const put = (list: ApprovalDto[] | undefined) => list?.map((x) => (x.id === a.id ? a : x));
      client.setQueryData<ApprovalDto[]>(['approvals', 'all'], put);
      client.setQueryData<ApprovalDto[]>(['approvals', 'pending'], (list) =>
        a.status === 'Pending' ? put(list) : list?.filter((x) => x.id !== a.id),
      );
    },
    [client],
  );
}
