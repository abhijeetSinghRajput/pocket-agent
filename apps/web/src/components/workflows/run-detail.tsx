'use client';

import {
  clockTime,
  failureText,
  freshness,
  logLine,
  NEEDS_PC_ONLINE,
  runStatusText,
  STEP_KIND_LABEL,
} from '@pocket-agent/core';
import { TERMINAL_RUN_STATUSES, type RunStatus } from '@pocket-agent/protocol';
import { useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import {
  AppIcon,
  BackLink,
  FreshnessBanner,
  Hi,
  JsonBlock,
  Technical,
  LoadError,
  Loading,
  RunStatusBadge,
  Section,
  useWorkflowApps,
} from '@/components/workflows/shared';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLiveEvents } from '@/lib/live';
import { routes } from '@/lib/nav';
import { useWorkflowRun, workflowRequest } from '@/lib/use-workflows';
import { shortId, triggerText, workflowErrorText } from '@/lib/workflows';

/** A run's moments need the time, not only the day. */
const when = (iso: string) => `${formatDate(iso)}, ${clockTime(iso)}`;

const LOG_DOT = {
  muted: 'bg-muted-foreground/40',
  ok: 'bg-success',
  bad: 'bg-destructive',
  ask: 'bg-warning',
};

/** One run: status, steps with their results, and its logs, from the cloud copy. */
export function RunDetail({ workflowId, runId }: { workflowId: string; runId: string }) {
  const q = useWorkflowRun(runId);
  const [live, setLive] = useState<{ status: string; stepId?: string; text?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Live progress while it runs (the stored copy follows through sync; the event also re-fetches).
  useLiveEvents((e) => {
    if (e.eventType === 'workflow.run.progress' && e.payload.runId === runId)
      setLive({ status: e.payload.status, stepId: e.payload.stepId, text: e.payload.text });
  });

  const data = q.state.data;
  const { apps, mirrors } = useWorkflowApps(data?.device?.deviceId ?? null);
  const back = <BackLink href={routes.workflow(workflowId)}>Workflow</BackLink>;
  if (!data)
    return (
      <>
        {back}
        {q.state.status === 'error' ? <LoadError message={q.state.error} /> : <Loading />}
      </>
    );

  const { run, steps, logs, device } = data;
  const online = freshness(device).online;
  const running = !TERMINAL_RUN_STATUSES.has(run.status as RunStatus);
  const failure = failureText(run.failureCode);

  const cancel = async () => {
    setBusy(true);
    setError(null);
    try {
      await workflowRequest(run.workflowId, { op: 'cancelRun', runId: run.runId });
      void q.refresh();
    } catch (err) {
      setError(workflowErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <BackLink href={routes.workflow(run.workflowId)}>{run.workflowName}</BackLink>
      <PageHeader
        title={`Run ${shortId(run.runId)}`}
        description={`${run.workflowName} · revision ${run.rev}`}
        actions={
          running ? (
            <Button
              variant="outline"
              size="sm"
              disabled={!online || busy}
              title={online ? undefined : NEEDS_PC_ONLINE}
              onClick={() => void cancel()}
              data-testid="cancel-run"
            >
              Cancel run
            </Button>
          ) : undefined
        }
      />
      <FreshnessBanner device={device} className="-mt-3 mb-4" />
      {error && (
        <div className="mb-4">
          <Notice>{error}</Notice>
        </div>
      )}

      <section className="flex flex-col gap-3 rounded-xl bg-card p-4" data-testid="run-summary">
        <div className="flex flex-wrap items-center gap-2">
          <RunStatusBadge status={run.status} online={online} />
          {running && !online && (
            <span className="text-xs text-muted-foreground">{NEEDS_PC_ONLINE} to cancel.</span>
          )}
        </div>
        {running && online && live && (
          <p className="text-sm text-muted-foreground" data-testid="run-live" aria-live="polite">
            Now: {runStatusText(live.status, online)}
            {live.stepId && ` · step ${live.stepId}`}
            {live.text && ` · ${live.text}`}
          </p>
        )}
        {(failure || run.failureDetail) && (
          <p className="text-sm text-destructive" data-testid="run-failure">
            {failure}
            {run.failureDetail && failure !== run.failureDetail && (
              <span className="block text-muted-foreground">{run.failureDetail}</span>
            )}
          </p>
        )}
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <Item label="Trigger">
            {triggerText(run.trigger)}
            {run.trigger.scheduledFor && ` · for ${when(run.trigger.scheduledFor)}`}
          </Item>
          <Item label="Started">{run.startedAt ? when(run.startedAt) : 'Not yet'}</Item>
          {run.endedAt && <Item label="Ended">{when(run.endedAt)}</Item>}
          <Item label="Revision">
            {run.rev} <span className="font-mono text-xs break-all text-muted-foreground">{run.revHash}</span>
          </Item>
          {run.agent && (
            <>
              <Item label="Agent">
                {run.agent.id}
                {run.agent.versionAtStart && ` ${run.agent.versionAtStart}`}
              </Item>
              {run.agent.model && <Item label="Model">{run.agent.model}</Item>}
              {run.agent.authMethod && <Item label="Sign-in method">{run.agent.authMethod}</Item>}
            </>
          )}
          {run.usage && (
            <Item label="Usage">
              {[
                run.usage.inputTokens !== undefined &&
                  `${run.usage.inputTokens.toLocaleString()} input tokens`,
                run.usage.outputTokens !== undefined &&
                  `${run.usage.outputTokens.toLocaleString()} output tokens`,
                run.usage.costUsd !== undefined && `$${run.usage.costUsd.toFixed(4)}`,
              ]
                .filter(Boolean)
                .join(' · ') || '—'}
            </Item>
          )}
          {run.syncedAt && <Item label="Synced">{when(run.syncedAt)}</Item>}
        </dl>
        {run.truncated && (
          <p className="text-xs text-muted-foreground" data-testid="run-truncated">
            Truncated: some of this run’s outputs or logs were cut short to save space. Your PC keeps the full
            copy.
          </p>
        )}
      </section>

      <Section title="Steps" testId="run-steps">
        {steps.length === 0 ? (
          <p className="rounded-xl bg-card px-4 py-4 text-sm text-muted-foreground">No steps yet.</p>
        ) : (
          <ol className="divide-y rounded-xl bg-card">
            {steps.map((s) => (
              <li
                key={`${s.stepId}-${s.attempt}`}
                className="flex flex-col gap-2 px-4 py-3"
                data-testid="run-step"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-mono text-[13px] font-medium">{s.stepId}</p>
                  <Badge>
                    {s.kind in STEP_KIND_LABEL
                      ? STEP_KIND_LABEL[s.kind as keyof typeof STEP_KIND_LABEL]
                      : s.kind}
                  </Badge>
                  <RunStatusBadge status={s.status} online={online} />
                  {s.attempt > 1 && (
                    <span className="text-xs text-muted-foreground">attempt {s.attempt}</span>
                  )}
                  {s.startedAt && (
                    <span className="text-xs text-muted-foreground">
                      {when(s.startedAt)}
                      {s.endedAt && ` → ${when(s.endedAt)}`}
                    </span>
                  )}
                </div>
                {(s.failureCode || s.failureDetail) && (
                  <p className="text-sm text-destructive">
                    {failureText(s.failureCode)}
                    {s.failureDetail && (
                      <span className="block text-muted-foreground">{s.failureDetail}</span>
                    )}
                  </p>
                )}
                {s.finalText && (
                  <div>
                    <p className="mb-0.5 text-xs text-muted-foreground">Result</p>
                    <JsonBlock value={s.finalText} className="font-sans text-sm" />
                  </div>
                )}
                {/* An AI step without a result format keeps its answer as both: show it once. */}
                {s.output !== null && s.output !== undefined && s.output !== s.finalText && (
                  <div>
                    <p className="mb-0.5 text-xs text-muted-foreground">Output</p>
                    <JsonBlock value={s.output} />
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="What happened" testId="run-logs">
        {logs.length === 0 ? (
          <p className="rounded-xl bg-card px-4 py-4 text-sm text-muted-foreground">Nothing recorded yet.</p>
        ) : (
          <div className="rounded-xl bg-card px-4 py-3">
            <ol className="flex flex-col gap-2.5">
              {logs.map((l) => {
                const line = logLine(l.kind, l.data, apps);
                return (
                  <li key={l.seq} className="flex items-baseline gap-3 text-sm" data-testid="run-log">
                    <time className="w-[4.5rem] shrink-0 text-xs text-muted-foreground tabular-nums">
                      {l.at ? clockTime(l.at) : ''}
                    </time>
                    <span
                      aria-hidden
                      className={cn('mt-1.5 size-1.5 shrink-0 self-start rounded-full', LOG_DOT[line.tone])}
                    />
                    {line.integration && (
                      <span className="self-start">
                        <AppIcon id={line.integration} mirrors={mirrors} size={18} />
                      </span>
                    )}
                    <Hi
                      text={line.text}
                      className={cn(
                        'min-w-0 [overflow-wrap:anywhere]',
                        line.tone === 'muted' && 'text-muted-foreground',
                      )}
                    />
                  </li>
                );
              })}
            </ol>
            <div className="mt-3 border-t border-border/70 pt-2">
              <Technical label="Raw log" testId="run-logs-raw">
                {logs.map((l) => (
                  <div key={l.seq}>
                    <p className="font-mono text-xs text-muted-foreground">{l.kind}</p>
                    {Object.keys(l.data ?? {}).length > 0 && (
                      <JsonBlock value={l.data} className="mt-1 max-h-48 text-xs" />
                    )}
                  </div>
                ))}
              </Technical>
            </div>
          </div>
        )}
      </Section>
    </>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}
