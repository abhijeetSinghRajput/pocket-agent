import type {
  RevisionView,
  WorkflowDetailResponse,
  WorkflowDevice,
  WorkflowListItem,
  WorkflowListResponse,
} from '@pocket-agent/core';
import {
  EDITABLE_DRAFT_STATUSES,
  type BackendToWeb,
  type WorkflowDefinition,
  type WorkflowDraftView,
} from '@pocket-agent/protocol';
import { ApiClientError } from '@/lib/api';

/**
 * The web dashboard's small workflow helpers. What a screen says (freshness, statuses, actions,
 * diffs) comes from @pocket-agent/core, shared with the phone app; this file only holds what is
 * specific to the web screens (JSON editing, grouping, error wording).
 */

/** The editor's text for a definition. */
export function definitionText(definition: unknown): string {
  return JSON.stringify(definition, null, 2);
}

/**
 * Reads the editor's text. Only the JSON syntax is checked here: the PC validates the definition
 * itself when it checks the draft.
 */
export function parseDefinitionText(
  text: string,
): { ok: true; definition: WorkflowDefinition } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `Not valid JSON: ${(err as Error).message}` };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { ok: false, error: 'The definition must be a JSON object ({ … }).' };
  return { ok: true, definition: value as WorkflowDefinition };
}

const ERROR_TEXT: Record<string, string> = {
  device_offline: 'Your PC is offline.',
  device_revoked: 'This PC was removed.',
  stale_approval: 'This revision changed. Showing the latest.',
  stale_decision: 'This revision changed. Showing the latest.',
  older_than_active: 'This revision is older than the active one, so it can’t be restored.',
  already_decided: 'This was already answered.',
  expired: 'This request expired.',
  being_checked: 'Being checked by your PC. Try again in a moment.',
  not_editable: 'This draft can’t be changed any more.',
  version_conflict: 'This draft was changed somewhere else.',
};

/** What a failed workflow request says on screen. */
export function workflowErrorText(err: unknown): string {
  if (err instanceof ApiClientError) return ERROR_TEXT[err.code] ?? err.message;
  return (err as Error)?.message ?? 'Request failed';
}

export const isApiError = (err: unknown, ...codes: string[]): err is ApiClientError =>
  err instanceof ApiClientError && codes.includes(err.code);

/** The server's copy a 409 on a draft carries (version_conflict, being_checked, not_editable). */
export function conflictCopy(err: unknown): WorkflowDraftView | null {
  if (!(err instanceof ApiClientError) || err.status !== 409) return null;
  const current = (err.body as { current?: WorkflowDraftView } | null)?.current;
  return current && typeof current === 'object' && 'draftId' in current ? current : null;
}

/**
 * Workflows grouped by PC for the list: every PC that has workflows or can run them, in the list's
 * order (PCs with workflows first). A workflow whose PC is unknown still shows, under no PC.
 */
export function groupByDevice(
  list: WorkflowListResponse,
): Array<{ device: WorkflowDevice | undefined; workflows: WorkflowListItem[] }> {
  const groups = new Map<string, { device: WorkflowDevice | undefined; workflows: WorkflowListItem[] }>();
  for (const w of list.workflows) {
    const g = groups.get(w.deviceId) ?? {
      device: list.devices.find((d) => d.deviceId === w.deviceId),
      workflows: [],
    };
    g.workflows.push(w);
    groups.set(w.deviceId, g);
  }
  for (const d of list.devices)
    if (!groups.has(d.deviceId) && d.supportsWorkflows && !d.removed)
      groups.set(d.deviceId, { device: d, workflows: [] });
  return [...groups.values()];
}

/** PCs a new workflow can be made for. */
export const workflowDevices = (devices: WorkflowDevice[]) =>
  devices.filter((d) => d.supportsWorkflows && !d.removed);

/** The head revision (newest active or pending, plan §5.6): what an edit starts from. */
export function headRevision(detail: Pick<WorkflowDetailResponse, 'workflow' | 'revisions'>) {
  const { headRev } = detail.workflow;
  return headRev === null ? null : (detail.revisions.find((r) => r.rev === headRev) ?? null);
}

export function activeRevision(detail: Pick<WorkflowDetailResponse, 'workflow' | 'revisions'>) {
  const { activeRev } = detail.workflow;
  return activeRev === null ? null : (detail.revisions.find((r) => r.rev === activeRev) ?? null);
}

export const isEditableDraft = (d: WorkflowDraftView) => EDITABLE_DRAFT_STATUSES.has(d.status);

/**
 * A conflicting draft's three-way view: the revision it was edited from, the draft, and the
 * revision that now exists (the PC names it; otherwise the current head). Rebase goes onto `current`.
 */
export function conflictViews(
  draft: WorkflowDraftView,
  detail: Pick<WorkflowDetailResponse, 'workflow' | 'revisions'>,
): { base: RevisionView | null; current: RevisionView | null } {
  const byRev = (rev: number | null | undefined) =>
    rev == null ? null : (detail.revisions.find((r) => r.rev === rev) ?? null);
  return {
    base: byRev(draft.baseRev),
    current: byRev(draft.result?.currentRev) ?? headRevision(detail),
  };
}

/** Live events that change what workflow screens show. */
export const isWorkflowEvent = (e: BackendToWeb) =>
  e.eventType === 'workflow.synced' ||
  e.eventType === 'workflow.draft.changed' ||
  e.eventType === 'workflow.ask.changed' ||
  e.eventType === 'workflow.run.progress' ||
  e.eventType === 'device.status.changed';

/** Whether a run approval can still be answered (the cloud also refuses expired ones). */
export function askState(
  ask: { status: string; decision: string | null; expiresAt: string | null },
  now: number = Date.now(),
): { open: boolean; expired: boolean } {
  const expired = !!ask.expiresAt && Date.parse(ask.expiresAt) <= now;
  return { open: ask.status === 'Pending' && !ask.decision && !expired, expired };
}

/** How a run started. */
export function triggerText(trigger: { kind: string; scheduledFor?: string; catchUp?: boolean }): string {
  if (trigger.kind === 'schedule') return trigger.catchUp ? 'Scheduled (caught up)' : 'Scheduled';
  if (trigger.kind === 'manual') return 'Run now';
  if (trigger.kind === 'retry') return 'Retry';
  return trigger.kind;
}

/** A short id for headings ("Run 3f2a9c1b"). */
export const shortId = (id: string) => id.slice(0, 8);
