'use client';

import { freshness, runStatusText, type WorkflowDevice } from '@pocket-agent/core';
import { TERMINAL_RUN_STATUSES, type RunStatus } from '@pocket-agent/protocol';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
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
export function RunStatusBadge({ status, online }: { status: string; online: boolean }) {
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
