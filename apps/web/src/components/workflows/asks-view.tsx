'use client';

import type { WorkflowAskView, WorkflowDevice } from '@pocket-agent/core';
import { ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { IntegrationDetails } from '@/components/approvals/integration-details';
import { PageHeader } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BackLink, FreshnessBanner, LoadError, Loading, Section } from '@/components/workflows/shared';
import { formatDate, timeAgo } from '@/lib/format';
import { routes } from '@/lib/nav';
import { decideAsk, useWorkflowAsks, useWorkflowList } from '@/lib/use-workflows';
import { cn } from '@/lib/utils';
import { askState, workflowErrorText } from '@/lib/workflows';

/**
 * Run approvals: a workflow's approval step or a tool call its policy says to ask about. Notifications
 * link to one (`/workflows/asks/<askId>`), which is shown first, whatever its state.
 */
export function AsksView({ askId }: { askId?: string }) {
  const pending = useWorkflowAsks('Pending');
  const all = useWorkflowAsks('all');
  const devices = useWorkflowList().state.data?.devices ?? [];
  const refresh = () => {
    void pending.refresh();
    void all.refresh();
  };
  const open = pending.state.data?.asks ?? [];
  const linked = askId
    ? (all.state.data?.asks.find((a) => a.askId === askId) ?? open.find((a) => a.askId === askId))
    : undefined;
  const others = open.filter((a) => a.askId !== askId);
  const loading = pending.state.status === 'loading' || (!!askId && all.state.status === 'loading');

  return (
    <>
      <BackLink href={routes.workflows}>Workflows</BackLink>
      <PageHeader title="Run approvals" description="Workflow runs waiting for your decision." />
      {loading && <Loading />}
      {pending.state.status === 'error' && <LoadError message={pending.state.error} />}

      {!loading && askId && !linked && (
        <p className="mb-4 rounded-xl bg-card px-4 py-4 text-sm text-muted-foreground">
          This request isn’t here any more (it may have expired and been cleaned up).
        </p>
      )}
      {linked && (
        <div className="mb-6">
          <AskCard ask={linked} devices={devices} highlight onDecided={refresh} />
        </div>
      )}

      {!loading && open.length === 0 && !linked && (
        <section className="flex items-center gap-3 rounded-2xl bg-card p-4 sm:p-5" data-testid="no-asks">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-success/12 text-success">
            <ShieldCheck className="size-5" aria-hidden />
          </span>
          <div>
            <h2 className="text-base font-semibold">No runs waiting</h2>
            <p className="text-sm text-muted-foreground">
              When a workflow run needs your OK, it shows up here.
            </p>
          </div>
        </section>
      )}

      {others.length > 0 &&
        (linked ? (
          <Section title="Also waiting">
            <AskList asks={others} devices={devices} onDecided={refresh} />
          </Section>
        ) : (
          <AskList asks={others} devices={devices} onDecided={refresh} />
        ))}
    </>
  );
}

type Devices = WorkflowDevice[];

function AskList({
  asks,
  devices,
  onDecided,
}: {
  asks: WorkflowAskView[];
  devices: Devices;
  onDecided: () => void;
}) {
  return (
    <div className="grid gap-3 md:grid-cols-2" aria-label="Pending run approvals">
      {asks.map((a) => (
        <AskCard key={a.askId} ask={a} devices={devices} onDecided={onDecided} />
      ))}
    </div>
  );
}

function AskCard({
  ask,
  devices,
  highlight,
  onDecided,
}: {
  ask: WorkflowAskView;
  devices: Devices;
  highlight?: boolean;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const device = devices.find((d) => d.deviceId === ask.deviceId);
  const { open, expired } = askState(ask);

  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      await decideAsk(ask.askId, decision);
      onDecided();
    } catch (err) {
      setError(workflowErrorText(err));
      onDecided();
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      data-testid="workflow-ask"
      data-status={ask.status}
      className={cn('flex flex-col gap-3 rounded-xl bg-card p-4', highlight && 'ring-1 ring-primary/40')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{ask.workflowName}</p>
          <h2 className="text-sm font-semibold [overflow-wrap:anywhere]">
            {ask.tool ? `Use ${ask.tool}?` : ask.kind === 'step' ? 'Continue this run?' : 'Allow this?'}
          </h2>
        </div>
        <Badge
          variant={open ? 'warning' : ask.decision === 'allow' ? 'success' : 'neutral'}
          className="shrink-0"
        >
          {open
            ? 'Waiting'
            : ask.decision === 'allow'
              ? 'Allowed'
              : ask.decision === 'deny'
                ? 'Denied'
                : expired
                  ? 'Expired'
                  : ask.status}
        </Badge>
      </div>
      <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{ask.message}</p>
      {/* A sensitive tool's preview: sent by the server only while the approval waits. */}
      {open && ask.preview && <IntegrationDetails preview={ask.preview} />}
      <p className="text-xs text-muted-foreground">
        {ask.stepId && `Step ${ask.stepId} · `}
        {ask.createdAt && `asked ${timeAgo(ask.createdAt)}`}
        {open && ask.expiresAt && ` · expires ${formatDate(ask.expiresAt)}`}
      </p>
      <FreshnessBanner device={device} />
      {open && (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => void decide('allow')} data-testid="ask-allow">
            Allow
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void decide('deny')}
            data-testid="ask-deny"
          >
            Deny
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Link
        href={routes.workflowRun(ask.workflowId, ask.runId)}
        className="text-sm text-primary outline-none hover:underline focus-visible:underline"
      >
        Open the run
      </Link>
    </article>
  );
}
