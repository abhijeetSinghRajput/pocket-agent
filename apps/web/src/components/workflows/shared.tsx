'use client';

import {
  agentName,
  connectorHandleName,
  freshness,
  PERMISSION_TONE_WORDS,
  RUN_ISSUE_TEXT,
  runStatusText,
  splitRich,
  workflowApps,
  workflowOverview,
  type Rich,
  type StepKind,
  type WorkflowApps,
  type WorkflowDevice,
} from '@pocket-agent/core';
import {
  TERMINAL_RUN_STATUSES,
  type IntegrationMirror,
  type RunStatus,
  type WorkflowDefinition,
} from '@pocket-agent/protocol';
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  GitBranch,
  Plug,
  ShieldQuestion,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, type ReactNode } from 'react';
import { ConnectorIcon } from '@/components/devices/device-integrations';
import { Badge } from '@/components/ui/badge';
import { apiRequest } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/use-poll';
import { cn } from '@/lib/utils';

/** "PC online" / "PC offline since 14:02" and "Last synced 14:01": on every workflow screen (plan §5.3). */
export function FreshnessBanner({
  device,
  className,
}: {
  device: WorkflowDevice | undefined;
  className?: string;
}) {
  const f = freshness(device);
  return (
    <p
      data-testid="workflow-freshness"
      data-online={f.online || undefined}
      className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground', className)}
    >
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden
          className={cn('size-2 rounded-full', f.online ? 'bg-success' : 'bg-muted-foreground/50')}
        />
        <span className={cn(f.online && 'text-foreground')}>{f.pc}</span>
      </span>
      <span>{f.synced}</span>
    </p>
  );
}

/** A run's status as a badge. Never "running now" while the PC is offline (runStatusText). */
export function RunStatusBadge({
  status,
  online,
  issue,
}: {
  status: string;
  online: boolean;
  /** The run finished but some of its actions were refused. */
  issue?: string | null | undefined;
}) {
  if (issue && status === 'succeeded')
    return (
      <Badge variant="warning" data-testid="run-status" data-status="issue" title={issue}>
        {RUN_ISSUE_TEXT}
      </Badge>
    );
  const terminal = TERMINAL_RUN_STATUSES.has(status as RunStatus);
  const variant =
    status === 'succeeded'
      ? 'success'
      : status === 'failed' || status === 'timed_out' || status === 'blocked'
        ? 'danger'
        : status === 'waiting_approval'
          ? 'warning'
          : terminal || !online
            ? 'neutral'
            : 'accent';
  return (
    <Badge variant={variant} data-testid="run-status" data-status={status}>
      {runStatusText(status, online)}
    </Badge>
  );
}

export function Loading() {
  return <div className="h-40 animate-pulse rounded-xl bg-muted" aria-busy="true" />;
}

export function LoadError({ message }: { message: string }) {
  return (
    <p
      role="alert"
      className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
    >
      {message}
    </p>
  );
}

export function BackLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
    >
      <ArrowLeft className="size-4" aria-hidden />
      {children}
    </Link>
  );
}

/** JSON (a definition, a step's output, a log's data) as readable code. */
export function JsonBlock({ value, className }: { value: unknown; className?: string }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <pre
      className={cn(
        'max-h-96 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]',
        className,
      )}
    >
      {text}
    </pre>
  );
}

export function Section({
  title,
  actions,
  children,
  testId,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="mt-8" data-testid={testId}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

// ───────────── Plain words (packages/core workflow-words) ─────────────

/** Text whose `**key parts**` are highlighted, so the one thing that matters in a line stands out. */
export function Hi({ text, className }: { text: Rich; className?: string }) {
  return (
    <span className={className}>
      {splitRich(text).map((p, i) =>
        p.strong ? (
          <mark key={i} className="rounded-[5px] bg-primary/12 px-1 py-px font-medium text-foreground">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </span>
  );
}

// ───────────── The PC's apps (names and logos, never ids) ─────────────

/** The PC's connected apps (turned-off ones included), to name them and show their logos. */
export function useWorkflowApps(deviceId: string | null): {
  mirrors: IntegrationMirror[];
  apps: WorkflowApps;
} {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      deviceId
        ? (apiRequest(`/devices/${deviceId}/integrations`, null, { signal }) as Promise<{
            integrations?: IntegrationMirror[];
          }>)
        : Promise.resolve({ integrations: [] }),
    [deviceId],
  );
  // Not polled while live: a change to the PC's integrations (a new connection, a sign-in) refreshes it.
  const q = usePoll(['workflow-form-apps', deviceId], fetcher, 120_000);
  useLiveRefresh(
    () => void q.refresh(),
    (e) =>
      (e.eventType === 'integrations.changed' && e.payload.deviceId === deviceId) ||
      e.eventType === 'device.status.changed',
  );
  const mirrors = q.state.data?.integrations ?? [];
  return { mirrors, apps: workflowApps(mirrors) };
}

/** An app's logo by its integration id; a generic plug when the PC doesn't know it (any more). */
export function AppIcon({
  id,
  mirrors,
  size = 20,
}: {
  id: string;
  mirrors: readonly IntegrationMirror[];
  size?: number;
}) {
  const m = mirrors.find((x) => x.id === id);
  return <ConnectorIcon integration={m ?? {}} alias={m ? undefined : connectorHandleName(id)} size={size} />;
}

const STEP_ICON: Record<StepKind, LucideIcon> = {
  mcp: Plug,
  notify: Bell,
  approval: ShieldQuestion,
  condition: GitBranch,
  agent: Sparkles,
};
const TONE = {
  allow: { label: 'Without asking', className: 'bg-success/12 text-success' },
  ask: { label: 'Asks you first', className: 'bg-warning/15 text-warning' },
  deny: { label: 'Refused', className: 'bg-muted text-muted-foreground' },
} as const;

const PERMISSION_TONE_CLASS = {
  allow: 'text-success',
  ask: 'text-warning',
  deny: 'text-muted-foreground',
} as const;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5 py-3.5 sm:grid-cols-[9.5rem_1fr] sm:gap-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

/**
 * A workflow in plain words: when it runs, what it does step by step, and what it may do. Shown on
 * the workflow's page, in the editor's preview and when approving (never JSON).
 */
export function WorkflowOverviewCard({
  definition,
  deviceId,
  className,
}: {
  definition: WorkflowDefinition;
  /** The PC it runs on: its apps name the steps and permissions. */
  deviceId: string | null;
  className?: string;
}) {
  const { mirrors, apps } = useWorkflowApps(deviceId);
  const o = workflowOverview(definition, definition.agent ? agentName(definition.agent.id) : null, apps);
  return (
    <dl className={cn('divide-y divide-border/70', className)} data-testid="workflow-overview">
      <Row label="When it runs">
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <Hi text={o.schedule} />
          {o.zone && <span className="text-xs text-muted-foreground">{o.zone}</span>}
        </p>
      </Row>
      <Row label="What it does">
        {o.steps.length === 0 ? (
          <p className="text-muted-foreground">No steps yet.</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {o.steps.map((s, i) => {
              const Icon = STEP_ICON[s.kind];
              return (
                <li key={s.id} className="flex gap-3">
                  {s.integration ? (
                    <span className="mt-px shrink-0">
                      <AppIcon id={s.integration} mirrors={mirrors} size={24} />
                    </span>
                  ) : (
                    <span className="mt-px grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                      <Icon className="size-3.5" aria-hidden />
                    </span>
                  )}
                  <div className="min-w-0">
                    <p>
                      <span className="mr-1.5 text-muted-foreground tabular-nums">{i + 1}.</span>
                      <Hi text={s.title} />
                    </p>
                    {s.detail && (
                      <p className="mt-0.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                        {s.detail}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </Row>
      <Row label="What it may do">
        <ul className="flex flex-col gap-2">
          {o.permissions.map((p, i) => (
            <li key={i} className="flex items-start gap-2.5">
              {p.integration ? (
                <AppIcon id={p.integration} mirrors={mirrors} size={20} />
              ) : (
                <span className="w-5 shrink-0" aria-hidden />
              )}
              <p className="min-w-0 [overflow-wrap:anywhere]">
                <Hi text={p.text} />
                <span className={cn('font-medium', PERMISSION_TONE_CLASS[p.tone])}>
                  {` — ${PERMISSION_TONE_WORDS[p.tone]}`}
                </span>
              </p>
            </li>
          ))}
          {o.folders.map((f) => (
            <li key={f} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                Folder
              </span>
              <span className="font-mono text-[12.5px] [overflow-wrap:anywhere]">{f}</span>
            </li>
          ))}
          {o.permissions.length === 0 && o.folders.length === 0 && (
            <li className="text-muted-foreground">No apps, files or commands.</li>
          )}
          <li data-testid="sensitive-tools">
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-xs font-medium',
                  TONE[o.sensitive.tone].className,
                )}
              >
                {o.sensitive.tone === 'ask' ? 'Asks with a preview' : 'Refused'}
              </span>
              <Hi text={o.sensitive.text} />
            </p>
            <p className="mt-1 text-[13px] text-muted-foreground">{o.sensitive.detail}</p>
          </li>
        </ul>
      </Row>
      <Row label="Good to know">
        <ul className="flex flex-col gap-1.5 text-muted-foreground">
          {o.notes.map((n) => (
            <li key={n}>
              <Hi text={n} />
            </li>
          ))}
        </ul>
      </Row>
    </dl>
  );
}

/** Anything raw (hashes, JSON) stays out of the way until asked for. */
export function Technical({
  label = 'Technical details',
  children,
  testId,
}: {
  label?: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <details className="group text-sm" data-testid={testId}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-md py-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
        {label}
      </summary>
      <div className="mt-2 flex flex-col gap-3">{children}</div>
    </details>
  );
}
