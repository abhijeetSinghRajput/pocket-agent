'use client';

import {
  agentName,
  DRAFT_STATUS_TEXT,
  freshness,
  workflowAgentLabel,
  type WorkflowListItem,
  runningFirst,
} from '@pocket-agent/core';
import { WORKFLOWS_AGENT_VERSION, type WorkflowDraftView } from '@pocket-agent/protocol';
import { ChevronRight, Plus, ShieldAlert, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { PageHeader } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { FreshnessBanner, LoadError, Loading, RunStatusBadge, Section } from '@/components/workflows/shared';
import { formatDate, timeAgo } from '@/lib/format';
import { routes } from '@/lib/nav';
import {
  discardDraft,
  saveWorkflowSettings,
  useOpenDrafts,
  useWorkflowList,
  useWorkflowSettings,
} from '@/lib/use-workflows';
import { groupByDevice, isEditableDraft, workflowDevices, workflowErrorText } from '@/lib/workflows';

/** Workflows, grouped by PC, read from the copy each PC last synced. */
export function WorkflowsView() {
  const list = useWorkflowList();
  const data = list.state.data;
  const canCreate = !!data && workflowDevices(data.devices).length > 0;

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Scheduled jobs your PCs run. This is what each PC last synced, so it works with the PC offline."
        actions={
          canCreate ? (
            <Button asChild data-testid="new-workflow">
              <Link href={routes.newWorkflow}>
                <Plus aria-hidden /> New workflow
              </Link>
            </Button>
          ) : (
            <Button
              disabled
              data-testid="new-workflow"
              title={`Needs a PC with Pocket Agent ${WORKFLOWS_AGENT_VERSION} or newer`}
            >
              <Plus aria-hidden /> New workflow
            </Button>
          )
        }
      />

      {list.state.status === 'loading' && <Loading />}
      {list.state.status === 'error' && <LoadError message={list.state.error} />}

      {data && (
        <>
          {(data.pendingAsks > 0 || data.openDrafts > 0) && (
            <div className="mb-4 flex flex-wrap gap-2" data-testid="workflow-counts">
              {data.pendingAsks > 0 && (
                <Link
                  href={routes.workflowAsks}
                  className="inline-flex items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm font-medium text-warning outline-none hover:bg-warning/15 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                >
                  <ShieldAlert className="size-4" aria-hidden />
                  {data.pendingAsks} run approval{data.pendingAsks === 1 ? '' : 's'} waiting
                </Link>
              )}
              {data.openDrafts > 0 && (
                <span className="inline-flex items-center rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
                  {data.openDrafts} open draft{data.openDrafts === 1 ? '' : 's'}
                </span>
              )}
            </div>
          )}

          {!canCreate && data.workflows.length === 0 && (
            <section className="flex flex-col items-center rounded-xl border border-dashed px-6 py-14 text-center">
              <span className="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
                <Workflow className="size-5" aria-hidden />
              </span>
              <h2 className="mt-4 text-base font-semibold">No PC can run workflows yet</h2>
              <p className="mt-2 max-w-md text-sm text-pretty text-muted-foreground">
                Update Pocket Agent on your PC to {WORKFLOWS_AGENT_VERSION} or newer, then come back here.
              </p>
            </section>
          )}

          <div className="flex flex-col gap-4">
            {groupByDevice(data).map(({ device, workflows }) => {
              const online = freshness(device).online;
              return (
                <section
                  key={device?.deviceId ?? 'unknown'}
                  className="rounded-xl bg-card"
                  data-testid="workflow-device"
                >
                  <div className="flex flex-col gap-1 border-b px-4 py-3">
                    <h2 className="text-sm font-semibold">{device?.name ?? 'Unknown PC'}</h2>
                    <FreshnessBanner device={device} />
                  </div>
                  {workflows.length === 0 ? (
                    <p className="px-4 py-4 text-sm text-muted-foreground">No workflows on this PC yet.</p>
                  ) : (
                    <ul className="divide-y">
                      {runningFirst(workflows).map((w) => (
                        <WorkflowRow key={w.workflowId} w={w} online={online} />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>

          <NewWorkflowDrafts />
          <RetentionSettings />
        </>
      )}
    </>
  );
}

function WorkflowRow({ w, online }: { w: WorkflowListItem; online: boolean }) {
  return (
    <li data-testid="workflow-row">
      <Link
        href={routes.workflow(w.workflowId)}
        className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-accent/50 focus-visible:bg-accent"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="truncate text-sm font-medium">{w.name}</p>
            {!w.enabled && <Badge>Off</Badge>}
            {w.eligibleRev !== null && (
              <Badge variant="warning" data-testid="awaiting-approval">
                Revision {w.eligibleRev} waits for approval
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {workflowAgentLabel(w.agentId, agentName)} ·{' '}
            {w.activeRev !== null ? `Active revision ${w.activeRev}` : 'No approved revision yet'}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {w.nextRunAt && w.enabled && <span>Next run {formatDate(w.nextRunAt)}</span>}
            {w.lastRunAt && (
              <span className="inline-flex items-center gap-1.5">
                Last run {timeAgo(w.lastRunAt)}
                {w.lastRunStatus && (
                  <RunStatusBadge status={w.lastRunStatus} online={online} issue={w.lastRunIssue} />
                )}
              </span>
            )}
            {!w.lastRunAt && <span>No runs yet</span>}
          </p>
        </div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Link>
    </li>
  );
}

/** Drafts of new workflows: they belong to no workflow until the PC accepts them. */
function NewWorkflowDrafts() {
  const open = useOpenDrafts();
  const [error, setError] = useState<string | null>(null);
  const drafts = (open.state.data?.drafts ?? []).filter((d) => d.workflowId === null);
  if (!drafts.length) return null;
  return (
    <Section title="New workflows (drafts)" testId="new-workflow-drafts">
      {error && <p className="mb-2 text-sm text-destructive">{error}</p>}
      <ul className="divide-y rounded-xl bg-card">
        {drafts.map((d) => (
          <NewDraftRow
            key={d.draftId}
            d={d}
            onDiscard={async () => {
              setError(null);
              try {
                await discardDraft(d.draftId);
                await open.refresh();
              } catch (err) {
                setError(workflowErrorText(err));
              }
            }}
          />
        ))}
      </ul>
    </Section>
  );
}

function NewDraftRow({ d, onDiscard }: { d: WorkflowDraftView; onDiscard: () => void }) {
  const name = (d.body.definition as { name?: unknown } | null)?.name;
  return (
    <li className="flex flex-col gap-2 px-4 py-3" data-testid="new-workflow-draft">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">{typeof name === 'string' && name ? name : 'Untitled'}</p>
        <Badge variant={d.status === 'rejected' ? 'danger' : 'neutral'}>{DRAFT_STATUS_TEXT[d.status]}</Badge>
        <span className="text-xs text-muted-foreground">Saved {timeAgo(d.updatedAt)}</span>
      </div>
      {d.status === 'rejected' && !!d.result?.errors?.length && (
        <ul className="list-disc pl-5 text-sm text-destructive">
          {d.result.errors.map((e, i) => (
            <li key={i}>
              <code className="font-mono text-[12.5px]">{e.path || '(definition)'}</code>: {e.message}
            </li>
          ))}
        </ul>
      )}
      {isEditableDraft(d) && (
        <div className="flex gap-2">
          <Button asChild size="sm" variant="outline">
            <Link href={`${routes.newWorkflow}?draft=${d.draftId}`}>Edit</Link>
          </Button>
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            Discard
          </Button>
        </div>
      )}
    </li>
  );
}

/** How long the cloud keeps run history (the PC keeps its own, per workflow). */
function RetentionSettings() {
  const settings = useWorkflowSettings();
  const current = settings.state.data?.historyRetentionDays;
  if (current === undefined) return null;
  return <RetentionForm key={current} current={current} onSaved={() => void settings.refresh()} />;
}

function RetentionForm({ current, onSaved }: { current: number; onSaved: () => void }) {
  const [value, setValue] = useState(String(current));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const days = Number(value);
  const valid = Number.isInteger(days) && days >= 1 && days <= 3650;
  return (
    <Section title="Run history" testId="workflow-settings">
      <form
        className="flex flex-col gap-3 rounded-xl bg-card p-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!valid) return;
          setBusy(true);
          setMessage(null);
          try {
            await saveWorkflowSettings(days);
            setMessage({ ok: true, text: 'Saved.' });
            onSaved();
          } catch (err) {
            setMessage({ ok: false, text: workflowErrorText(err) });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field
          id="history-retention"
          label="Keep run history in the cloud for (days)"
          error={valid ? undefined : 'Enter a whole number from 1 to 3650.'}
          hint="Runs, steps and logs older than this are deleted from the cloud. Your PC keeps its own history."
        >
          <Input
            id="history-retention"
            type="number"
            inputMode="numeric"
            min={1}
            max={3650}
            value={value}
            aria-invalid={!valid || undefined}
            onChange={(e) => setValue(e.target.value)}
            className="max-w-40"
          />
        </Field>
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={busy || !valid || days === current}>
            Save
          </Button>
          {message && (
            <p
              role={message.ok ? 'status' : 'alert'}
              className={message.ok ? 'text-sm text-muted-foreground' : 'text-sm text-destructive'}
            >
              {message.text}
            </p>
          )}
        </div>
      </form>
    </Section>
  );
}
