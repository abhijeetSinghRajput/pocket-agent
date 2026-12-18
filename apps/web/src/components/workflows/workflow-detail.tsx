'use client';

import {
  definitionChanges,
  draftStatusText,
  failureText,
  freshness,
  NEEDS_PC_ONLINE,
  newDraftRequest,
  rejectedLineageWarning,
  REVISION_STATUS_TEXT,
  revisionActions,
  type RevisionView,
  type WorkflowDetailResponse,
  workflowAgentLabel,
  agentName,
  changeLines,
  plainText,
} from '@pocket-agent/core';
import type { WorkflowDraftView } from '@pocket-agent/protocol';
import { ChevronRight, Pencil, Play, Power, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import {
  BackLink,
  FreshnessBanner,
  Hi,
  JsonBlock,
  Technical,
  useWorkflowApps,
  WorkflowOverviewCard,
  LoadError,
  Loading,
  RunStatusBadge,
  Section,
} from '@/components/workflows/shared';
import { formatDate, timeAgo } from '@/lib/format';
import { routes } from '@/lib/nav';
import {
  createDraft,
  discardDraft,
  rebaseDraft,
  useWorkflow,
  useWorkflowRuns,
  workflowRequest,
  type WorkflowRequest,
} from '@/lib/use-workflows';
import {
  activeRevision,
  conflictViews,
  isApiError,
  isEditableDraft,
  shortId,
  triggerText,
  workflowErrorText,
} from '@/lib/workflows';
import { cn } from '@/lib/utils';

type Detail = WorkflowDetailResponse;

export function WorkflowDetail({ id }: { id: string }) {
  const q = useWorkflow(id);
  const [notice, setNotice] = useState<string | null>(null);
  const detail = q.state.data;

  if (!detail)
    return (
      <>
        <BackLink href={routes.workflows}>Workflows</BackLink>
        {q.state.status === 'error' ? <LoadError message={q.state.error} /> : <Loading />}
      </>
    );

  const { workflow, device } = detail;
  const online = freshness(device).online;
  const refresh = () => void q.refresh();

  return (
    <>
      <BackLink href={routes.workflows}>Workflows</BackLink>
      <PageHeader
        title={workflow.name}
        description={`${device?.name ?? 'Unknown PC'} · ${workflowAgentLabel(workflow.agentId, agentName)} · ${
          workflow.activeRev !== null ? `active revision ${workflow.activeRev}` : 'no approved revision yet'
        }${workflow.enabled ? '' : ' · off'}`}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href={routes.editWorkflow(id)}>
              <Pencil aria-hidden /> Edit
            </Link>
          </Button>
        }
      />
      <FreshnessBanner device={device} className="-mt-3 mb-4" />
      {notice && (
        <div className="mb-4">
          <Notice>{notice}</Notice>
        </div>
      )}

      <Actions detail={detail} online={online} onDone={refresh} onError={setNotice} />
      <Overview detail={detail} />
      <Revisions detail={detail} online={online} onDone={refresh} onNotice={setNotice} />
      <Drafts detail={detail} onDone={refresh} />
      <Runs id={id} online={online} />
    </>
  );
}

// ───────────── What it does, in plain words ─────────────

function Overview({ detail }: { detail: Detail }) {
  const active = activeRevision(detail);
  const shown = active ?? [...detail.revisions].sort((a, b) => b.rev - a.rev)[0];
  if (!shown) return null;
  return (
    <Section title={active ? 'What it does' : `What it will do (revision ${shown.rev}, not approved yet)`}>
      <div className="rounded-2xl bg-card px-4 py-1 sm:px-5">
        <WorkflowOverviewCard definition={shown.definition} deviceId={detail.workflow.deviceId} />
      </div>
    </Section>
  );
}

// ───────────── Execution actions (PC online only) ─────────────

function Actions({
  detail,
  online,
  onDone,
  onError,
}: {
  detail: Detail;
  online: boolean;
  onDone: () => void;
  onError: (m: string | null) => void;
}) {
  const { workflow } = detail;
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'delete' | 'deleteHistory' | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const send = async (key: string, body: WorkflowRequest, ok: string) => {
    setBusy(key);
    onError(null);
    setDone(null);
    try {
      await workflowRequest(workflow.workflowId, body);
      setDone(ok);
      if (body.op === 'delete') router.push(routes.workflows);
      onDone();
    } catch (err) {
      onError(workflowErrorText(err));
    } finally {
      setBusy(null);
    }
  };

  const off = !online || !!busy;
  return (
    <section className="rounded-xl bg-card p-4" data-testid="workflow-actions">
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={off || workflow.activeRev === null}
          onClick={() => void send('run', { op: 'runNow' }, 'Run started on your PC.')}
        >
          <Play aria-hidden /> Run now
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={off}
          onClick={() =>
            void send(
              'enable',
              { op: 'setEnabled', enabled: !workflow.enabled },
              workflow.enabled ? 'Turned off.' : 'Turned on.',
            )
          }
        >
          <Power aria-hidden /> {workflow.enabled ? 'Turn off' : 'Turn on'}
        </Button>
        <Button size="sm" variant="outline" disabled={off} onClick={() => setConfirm('deleteHistory')}>
          Delete history
        </Button>
        <Button size="sm" variant="outline" disabled={off} onClick={() => setConfirm('delete')}>
          <Trash2 aria-hidden /> Delete
        </Button>
      </div>
      {!online && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="needs-pc-online">
          {NEEDS_PC_ONLINE}. Edits still work: they are saved as drafts.
        </p>
      )}
      {online && workflow.activeRev === null && (
        <p className="mt-2 text-xs text-muted-foreground">Approve a revision before it can run.</p>
      )}
      {done && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {done}
        </p>
      )}
      <Modal
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        role="alertdialog"
        title={confirm === 'delete' ? `Delete “${workflow.name}”?` : 'Delete run history?'}
        description={
          confirm === 'delete'
            ? 'Your PC deletes the workflow, its revisions and its runs. A run going on now keeps going; cancel it first if you want it stopped.'
            : 'Runs, steps and logs of this workflow are deleted on your PC and in the cloud.'
        }
      >
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => setConfirm(null)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={off}
            onClick={async () => {
              const op = confirm!;
              await send(op, { op }, op === 'delete' ? 'Deleted.' : 'History deleted.');
              setConfirm(null);
            }}
          >
            Delete
          </Button>
        </div>
      </Modal>
    </section>
  );
}

// ───────────── Revisions (D6) ─────────────

type Decision = 'approve' | 'reject' | 'discard' | 'restore';

function Revisions({
  detail,
  online,
  onDone,
  onNotice,
}: {
  detail: Detail;
  online: boolean;
  onDone: () => void;
  onNotice: (m: string | null) => void;
}) {
  const { workflow, revisions } = detail;
  const [open, setOpen] = useState<{ rev: number; decision: Decision } | null>(null);
  const target = open ? revisions.find((r) => r.rev === open.rev) : undefined;
  const eligible = revisions.find((r) => r.rev === workflow.eligibleRev);

  return (
    <Section title="Revisions" testId="revisions">
      {eligible && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3">
          <p className="text-sm">
            <span className="font-medium">Revision {eligible.rev} is ready.</span>{' '}
            <span className="text-muted-foreground">Approve it to make it active.</span>
          </p>
          <Button
            size="sm"
            disabled={!online}
            title={online ? undefined : NEEDS_PC_ONLINE}
            onClick={() => setOpen({ rev: eligible.rev, decision: 'approve' })}
          >
            Review
          </Button>
        </div>
      )}
      {revisions.length === 0 ? (
        <p className="rounded-xl bg-card px-4 py-4 text-sm text-muted-foreground">
          No revisions yet. Your PC creates one when it accepts a draft.
        </p>
      ) : (
        <ul className="divide-y rounded-xl bg-card">
          {revisions.map((r) => (
            <RevisionRow
              key={r.rev}
              r={r}
              detail={detail}
              online={online}
              onDecide={(decision) => setOpen({ rev: r.rev, decision })}
            />
          ))}
        </ul>
      )}
      {open && target && (
        <DecisionModal
          key={`${open.rev}-${open.decision}`}
          detail={detail}
          rev={target}
          decision={open.decision}
          online={online}
          onClose={() => setOpen(null)}
          onDone={(notice) => {
            setOpen(null);
            onNotice(notice);
            onDone();
          }}
        />
      )}
    </Section>
  );
}

function RevisionRow({
  r,
  detail,
  online,
  onDecide,
}: {
  r: RevisionView;
  detail: Detail;
  online: boolean;
  onDecide: (d: Decision) => void;
}) {
  // Which decisions this revision offers at all, and which are on now (off while the PC is offline).
  const can = revisionActions(r, detail.workflow, true);
  const a = revisionActions(r, detail.workflow, online);
  const status = r.state?.status;
  const eligible = detail.workflow.eligibleRev === r.rev;
  return (
    <li
      data-testid="revision"
      data-status={status}
      data-eligible={eligible || undefined}
      className={cn(
        'flex flex-col gap-2 px-4 py-3',
        eligible && 'bg-primary/5 ring-1 ring-primary/30 ring-inset',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">Revision {r.rev}</p>
        <Badge
          variant={
            status === 'active'
              ? 'success'
              : status === 'pending'
                ? 'warning'
                : status === 'rejected'
                  ? 'danger'
                  : 'neutral'
          }
        >
          {status ? REVISION_STATUS_TEXT[status] : 'State not synced'}
        </Badge>
        {eligible && <Badge variant="accent">Can be approved</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">
        {r.createdAt ? `Created ${formatDate(r.createdAt)}` : 'Created'}
        {r.origin.kind === 'draft' ? ' from a draft' : ' by AI in a chat on the PC'}
        {r.state?.changedAt && ` · changed ${timeAgo(r.state.changedAt)}`}
        {r.state?.approval && ` · approved ${formatDate(r.state.approval.approvedAt)}`}
        {r.state?.supersededByRev && ` · replaced by revision ${r.state.supersededByRev}`}
      </p>
      {r.state?.reason && <p className="text-sm text-muted-foreground">Reason: {r.state.reason}</p>}
      {(can.approve || can.reject || can.discard || can.restore) && (
        <div className="flex flex-wrap items-center gap-2">
          {can.approve && (
            <Button size="sm" disabled={!a.approve} onClick={() => onDecide('approve')}>
              Approve
            </Button>
          )}
          {can.reject && (
            <Button size="sm" variant="outline" disabled={!a.reject} onClick={() => onDecide('reject')}>
              Reject
            </Button>
          )}
          {can.discard && (
            <Button size="sm" variant="ghost" disabled={!a.discard} onClick={() => onDecide('discard')}>
              Discard
            </Button>
          )}
          {can.restore && (
            <Button size="sm" variant="outline" disabled={!a.restore} onClick={() => onDecide('restore')}>
              Restore
            </Button>
          )}
          {a.disabledReason && <span className="text-xs text-muted-foreground">{a.disabledReason}</span>}
        </div>
      )}
    </li>
  );
}

const DECISION: Record<Decision, { title: string; button: string; op: WorkflowRequest['op'] }> = {
  approve: { title: 'Approve revision', button: 'Approve', op: 'approveRevision' },
  reject: { title: 'Reject revision', button: 'Reject', op: 'rejectRevision' },
  discard: { title: 'Discard revision', button: 'Discard', op: 'discardRevision' },
  restore: { title: 'Restore revision', button: 'Restore', op: 'restoreRevision' },
};

/**
 * The approval screen (and reject/discard/restore). Approval names one exact revision: its number,
 * content hash and policy hash, all shown. The changes are against the active revision, not the
 * revision's parent (plan §3.1 "Lineage note").
 */
function DecisionModal({
  detail,
  rev,
  decision,
  online,
  onClose,
  onDone,
}: {
  detail: Detail;
  rev: RevisionView;
  decision: Decision;
  online: boolean;
  onClose: () => void;
  onDone: (notice: string | null) => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const d = DECISION[decision];
  const active = activeRevision(detail);
  const changes = decision === 'approve' ? definitionChanges(active?.definition ?? null, rev.definition) : [];
  const warning = decision === 'approve' ? rejectedLineageWarning(detail.revisions, detail.workflow) : null;
  const { apps } = useWorkflowApps(detail.workflow.deviceId);
  const words = decision === 'approve' && active ? changeLines(active.definition, rev.definition, apps) : [];

  const submit = async () => {
    setBusy(true);
    setError(null);
    const body: WorkflowRequest =
      decision === 'approve'
        ? { op: 'approveRevision', rev: rev.rev, revHash: rev.hash, policyHash: rev.policyHash }
        : {
            op: d.op as 'rejectRevision' | 'discardRevision' | 'restoreRevision',
            rev: rev.rev,
            revHash: rev.hash,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
          };
    try {
      await workflowRequest(detail.workflow.workflowId, body);
      onDone(null);
    } catch (err) {
      // Someone else decided, or a newer revision arrived: show the latest instead.
      if (isApiError(err, 'stale_approval', 'stale_decision'))
        onDone('This revision changed. Showing the latest.');
      else setError(workflowErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`${d.title} ${rev.rev}`}
      description={
        decision === 'approve'
          ? active
            ? `It replaces revision ${active.rev}. Runs use the new one from then on.`
            : 'Nothing runs until you approve. Check what it does and what it may do.'
          : undefined
      }
    >
      <div className="flex flex-col gap-4" data-testid="decision-dialog" data-decision={decision}>
        {warning && (
          <p
            className="rounded-md bg-warning/12 px-3 py-2.5 text-sm text-warning"
            data-testid="lineage-warning"
          >
            {warning}
          </p>
        )}
        {decision === 'approve' && (
          <>
            {active && (
              <section data-testid="approval-changes">
                <h3 className="mb-2 text-sm font-semibold">What changes</h3>
                {words.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    Nothing changes against the active revision.
                  </p>
                ) : (
                  <ul className="flex flex-col gap-2.5">
                    {words.map((c) => (
                      <li key={c.label} className="grid gap-1 text-sm sm:grid-cols-[7.5rem_1fr] sm:gap-3">
                        <span className="text-muted-foreground">{c.label}</span>
                        <span className="min-w-0">
                          {c.before && (
                            <span className="mr-2 text-muted-foreground line-through decoration-muted-foreground/50">
                              {plainText(c.before)}
                            </span>
                          )}
                          <Hi text={c.after} />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            <section>
              <h3 className="text-sm font-semibold">
                {active ? `Revision ${rev.rev} in full` : 'What you are approving'}
              </h3>
              <WorkflowOverviewCard definition={rev.definition} deviceId={detail.workflow.deviceId} />
            </section>
            <Technical testId="approval-technical">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs" data-testid="approval-hashes">
                <dt className="text-muted-foreground">Revision</dt>
                <dd className="font-mono">{rev.rev}</dd>
                <dt className="text-muted-foreground">Revision hash</dt>
                <dd className="font-mono break-all">{rev.hash}</dd>
                <dt className="text-muted-foreground">Policy hash</dt>
                <dd className="font-mono break-all">{rev.policyHash}</dd>
              </dl>
              {changes.map((c) => (
                <div key={c.field}>
                  <p className="mb-1 font-mono text-xs text-muted-foreground">{c.field}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {active && (
                      <JsonBlock value={c.before || '(none)'} className="max-h-60 bg-destructive/8" />
                    )}
                    <JsonBlock
                      value={c.after}
                      className={cn('max-h-60 bg-success/8', !active && 'sm:col-span-2')}
                    />
                  </div>
                </div>
              ))}
            </Technical>
            <p className="text-xs text-muted-foreground" data-testid="approval-fingerprint">
              You approve exactly revision {rev.rev} (fingerprint{' '}
              <span className="font-mono">{rev.hash.slice(0, 8)}</span>). Any later edit needs a new approval.
            </p>
          </>
        )}
        {decision !== 'approve' && (
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="font-medium">Reason (optional)</span>
            <textarea
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              className="rounded-md border bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:text-sm"
            />
          </label>
        )}
        {error && <Notice>{error}</Notice>}
        {!online && <p className="text-xs text-muted-foreground">{NEEDS_PC_ONLINE}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={decision === 'reject' ? 'destructive' : 'default'}
            disabled={busy || !online}
            onClick={() => void submit()}
            data-testid="decision-submit"
          >
            {d.button}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ───────────── Drafts (D4) ─────────────

const DRAFT_TONE: Partial<Record<WorkflowDraftView['status'], 'warning' | 'danger' | 'success' | 'accent'>> =
  {
    pending: 'accent',
    claimed: 'accent',
    accepted: 'success',
    rejected: 'danger',
    conflict: 'warning',
    orphaned: 'warning',
  };

function Drafts({ detail, onDone }: { detail: Detail; onDone: () => void }) {
  if (!detail.drafts.length) return null;
  return (
    <Section title="Drafts" testId="drafts">
      <ul className="divide-y rounded-xl bg-card">
        {detail.drafts.map((d) => (
          <DraftRow key={d.draftId} d={d} detail={detail} onDone={onDone} />
        ))}
      </ul>
    </Section>
  );
}

function DraftRow({ d, detail, onDone }: { d: WorkflowDraftView; detail: Detail; onDone: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threeWay, setThreeWay] = useState(false);
  const { workflow } = detail;
  const views = d.status === 'conflict' ? conflictViews(d, detail) : null;
  const current = views?.current;
  const rebaseOnto =
    d.result?.currentRev && d.result.currentRevHash
      ? { rev: d.result.currentRev, hash: d.result.currentRevHash }
      : current
        ? { rev: current.rev, hash: current.hash }
        : null;

  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      after?.();
      onDone();
    } catch (err) {
      setError(workflowErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex flex-col gap-2 px-4 py-3" data-testid="draft" data-status={d.status}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={DRAFT_TONE[d.status] ?? 'neutral'}>{draftStatusText(d, detail.revisions)}</Badge>
        <span className="text-xs text-muted-foreground">
          {d.baseRev !== null ? `Based on revision ${d.baseRev}` : 'New workflow'} · saved{' '}
          {timeAgo(d.updatedAt)} · version {d.version}
        </span>
      </div>

      {d.status === 'accepted' && d.result?.rev && (
        <p className="text-sm text-muted-foreground">
          Became revision {d.result.rev}.
          {workflow.eligibleRev === d.result.rev && ' Approve it above to make it active.'}
        </p>
      )}
      {d.status === 'rejected' && !!d.result?.errors?.length && (
        <ul className="list-disc pl-5 text-sm text-destructive" data-testid="draft-errors">
          {d.result.errors.map((e, i) => (
            <li key={i}>
              <code className="font-mono text-[12.5px]">{e.path || '(definition)'}</code>: {e.message}
            </li>
          ))}
        </ul>
      )}
      {!!d.result?.warnings?.length && (
        <ul className="list-disc pl-5 text-sm text-warning">
          {d.result.warnings.map((e, i) => (
            <li key={i}>{e.message}</li>
          ))}
        </ul>
      )}
      {d.status === 'conflict' && (
        <p className="text-sm text-muted-foreground">
          Based on revision {d.baseRev ?? '?'}; revision {rebaseOnto?.rev ?? '?'} now exists. Review the
          changes, then rebase your draft onto it or discard it.
        </p>
      )}
      {d.status === 'orphaned' && (
        <p className="text-sm text-muted-foreground">
          The workflow was deleted on your PC. You can still create this as a new workflow.
        </p>
      )}

      {threeWay && views && (
        <div className="grid gap-2 lg:grid-cols-3" data-testid="three-way">
          <Pane title={`Base: revision ${views.base?.rev ?? d.baseRev ?? '?'}`}>
            {views.base ? <JsonBlock value={views.base.definition} /> : <Missing />}
          </Pane>
          <Pane title="Your draft">
            <JsonBlock value={d.body.definition} />
          </Pane>
          <Pane title={`Current: revision ${views.current?.rev ?? '?'}`}>
            {views.current ? <JsonBlock value={views.current.definition} /> : <Missing />}
          </Pane>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {isEditableDraft(d) && (
          <Button asChild size="sm" variant="outline">
            <Link href={routes.editWorkflow(workflow.workflowId, d.draftId)}>
              <Pencil aria-hidden /> Edit
            </Link>
          </Button>
        )}
        {d.status === 'conflict' && (
          <>
            <Button size="sm" variant="outline" onClick={() => setThreeWay((v) => !v)}>
              {threeWay ? 'Hide changes' : 'Compare'}
            </Button>
            <Button
              size="sm"
              disabled={busy || !rebaseOnto}
              onClick={() => void act(() => rebaseDraft(d.draftId, rebaseOnto!))}
            >
              Rebase onto revision {rebaseOnto?.rev ?? '?'}
            </Button>
          </>
        )}
        {d.status === 'orphaned' && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void act(
                () =>
                  createDraft(
                    newDraftRequest({
                      deviceId: d.deviceId,
                      workflowId: null,
                      base: null,
                      definition: d.body.definition as Parameters<typeof newDraftRequest>[0]['definition'],
                    }),
                  ),
                () => router.push(routes.workflows),
              )
            }
          >
            Create as a new workflow
          </Button>
        )}
        {isEditableDraft(d) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void act(() => discardDraft(d.draftId))}
          >
            Discard
          </Button>
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </li>
  );
}

function Pane({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="mb-0.5 text-xs font-medium text-muted-foreground">{title}</p>
      {children}
    </div>
  );
}

const Missing = () => <p className="text-sm text-muted-foreground">Not in the synced copy.</p>;

// ───────────── Runs ─────────────

function Runs({ id, online }: { id: string; online: boolean }) {
  const r = useWorkflowRuns(id);
  return (
    <Section title="Runs" testId="runs">
      {r.state.status === 'loading' && <Loading />}
      {r.state.status === 'error' && <LoadError message={r.state.error} />}
      {r.state.status === 'ready' && r.runs.length === 0 && (
        <p className="rounded-xl bg-card px-4 py-4 text-sm text-muted-foreground">No runs yet.</p>
      )}
      {r.runs.length > 0 && (
        <ul className="divide-y rounded-xl bg-card">
          {r.runs.map((run) => (
            <li key={run.runId} data-testid="run-row">
              <Link
                href={routes.workflowRun(id, run.runId)}
                className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-accent/50 focus-visible:bg-accent"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <RunStatusBadge status={run.status} online={online} />
                    <span className="text-sm">
                      {run.startedAt ? formatDate(run.startedAt) : `Run ${shortId(run.runId)}`}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {triggerText(run.trigger)} · revision {run.rev}
                    {run.failureCode && ` · ${failureText(run.failureCode)}`}
                  </p>
                </div>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {r.error && <p className="mt-2 text-sm text-destructive">{r.error}</p>}
      {r.hasMore && (
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          disabled={r.loadingMore}
          onClick={() => void r.loadMore()}
        >
          Load older runs
        </Button>
      )}
    </Section>
  );
}
