'use client';

import {
  Bot,
  Check,
  FilePen,
  FileText,
  Globe,
  ListTodo,
  Search,
  SquareTerminal,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatItem } from '@/lib/chat';
import { duration, toolView, type SubRow, type ToolIcon } from '@/lib/tool-view';
import { cn } from '@/lib/utils';

type Tool = Extract<ChatItem, { kind: 'tool' }>;
type Permission = Extract<ChatItem, { kind: 'permission' }>;

/** One step of a run: a tool call, and the permission it asked for, if any. */
export interface RunStep {
  tool: Tool;
  permission?: Permission;
}

/** Git's own mark. */
function GitMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="currentColor">
      <path d="M23.546 10.93 13.067.452a1.55 1.55 0 0 0-2.188 0L8.708 2.627l2.76 2.76a1.838 1.838 0 0 1 2.327 2.341l2.658 2.66a1.838 1.838 0 1 1-1.103 1.033l-2.48-2.48v6.525a1.838 1.838 0 1 1-1.51-.054V8.835a1.838 1.838 0 0 1-.997-2.41L7.636 3.7.45 10.881c-.6.605-.6 1.584 0 2.189l10.48 10.477a1.545 1.545 0 0 0 2.186 0l10.43-10.43a1.544 1.544 0 0 0 0-2.187" />
    </svg>
  );
}

/** GitHub's own mark. */
function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="currentColor">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

const ICONS: Record<Exclude<ToolIcon, 'git' | 'github'>, typeof Bot> = {
  terminal: SquareTerminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  web: Globe,
  agent: Bot,
  plan: ListTodo,
  tool: Wrench,
};

export function ToolGlyph({ icon, className }: { icon: ToolIcon; className?: string }) {
  if (icon === 'git') return <GitMark className={cn('text-[#f05133]', className)} />;
  if (icon === 'github') return <GitHubMark className={cn('text-foreground', className)} />;
  const Icon = ICONS[icon];
  return <Icon className={className} aria-hidden strokeWidth={2} />;
}

type MarkerState = 'running' | 'done' | 'failed' | 'asking';

/** The step's ring: a spinner while it runs, a tick when done, a dashed ring while it needs you. */
function Marker({ state }: { state: MarkerState }) {
  return (
    <span
      data-marker=""
      aria-hidden
      className={cn(
        'run-marker absolute top-1/2 -translate-y-1/2',
        state === 'running' && 'run-marker-live',
        state === 'asking' && 'run-marker-asking',
      )}
    >
      {state === 'running' && (
        <svg viewBox="0 0 18 18" className="size-full">
          <circle cx="9" cy="9" r="7.25" fill="none" strokeWidth="1.5" className="stroke-primary/25" />
          <circle
            cx="9"
            cy="9"
            r="7.25"
            fill="none"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeDasharray="12 34"
            className="run-spin stroke-primary"
          />
          <circle cx="9" cy="9" r="2.75" className="fill-primary" />
        </svg>
      )}
      {state === 'done' && (
        <span className="grid size-full place-items-center rounded-full border-[1.5px] border-primary text-primary">
          <Check className="size-2.5" strokeWidth={3.5} />
        </span>
      )}
      {state === 'failed' && (
        <span className="grid size-full place-items-center rounded-full border-[1.5px] border-destructive text-destructive">
          <X className="size-2.5" strokeWidth={3.5} />
        </span>
      )}
      {state === 'asking' && (
        <span className="grid size-full place-items-center rounded-full border-[1.5px] border-dashed border-warning">
          <span className="size-1.5 rounded-full bg-warning" />
        </span>
      )}
    </span>
  );
}

/** Seconds since `from`, ticking (only this tiny piece re-renders). */
function Ticker({ from }: { from: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <>{duration(now - Date.parse(from))}</>;
}

function Meta({ row }: { row: SubRow }) {
  if (row.diff)
    return (
      <span className="shrink-0 font-mono text-[12px] tabular-nums">
        <span className="text-success">+{row.diff.added}</span>{' '}
        <span className="text-destructive">−{row.diff.removed}</span>
      </span>
    );
  if (!row.meta) return null;
  return <span className="shrink-0 font-mono text-[12px] text-muted-foreground">{row.meta}</span>;
}

/** A line under a step: a hollow dot on the branch line, the fact, its detail on the right. */
function SubLine({ row, latest }: { row: SubRow; latest: boolean }) {
  const [open, setOpen] = useState(false);
  const foldable = !!row.output && row.text.split('\n').length > 3;
  const text = (
    <span
      className={cn(
        'min-w-0 flex-1',
        row.mono ? 'font-mono text-[12.5px]' : 'text-[13.5px]',
        row.output
          ? cn(
              'whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]',
              open ? 'max-h-80 overflow-y-auto' : 'tool-out-fold',
            )
          : 'truncate',
        row.tone === 'danger' && 'text-destructive',
      )}
    >
      {row.text}
    </span>
  );
  return (
    <li className="sub-row relative flex min-w-0 items-start gap-2 py-[3px]">
      <span aria-hidden data-subdot="" className={cn('run-subdot', latest && 'run-subdot-live')} />
      {row.icon && row.icon !== 'terminal' && (
        <ToolGlyph icon={row.icon} className="mt-[3px] size-3.5 shrink-0" />
      )}
      {foldable ? (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={open ? 'Show less output' : 'Show all output'}
          className="flex min-w-0 flex-1 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          {text}
        </button>
      ) : (
        text
      )}
      <Meta row={row} />
    </li>
  );
}

/** One step: its ring, title, what it's doing and for how long; its lines fold away (accordion). */
function Step({ step, last, onToggle }: { step: RunStep; last: boolean; onToggle: () => void }) {
  const { tool, permission } = step;
  const view = toolView(tool);
  const asking = !!permission && !permission.outcome && tool.state === 'running';
  const state: MarkerState = asking ? 'asking' : tool.state;
  const [override, setOverride] = useState<boolean | null>(null);
  const open = override ?? (tool.state !== 'done' || last);
  const running = tool.state === 'running';
  const lines = view.rows.length + (permission ? 1 : 0);

  return (
    <li className="relative" data-tool-state={tool.state} data-testid="run-step">
      <button
        type="button"
        aria-expanded={lines ? open : undefined}
        disabled={!lines}
        onClick={() => {
          setOverride(!open);
          onToggle();
        }}
        className={cn(
          'relative flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40',
          running && view.shimmer && 'iris-sweep',
        )}
      >
        <Marker state={state} />
        <ToolGlyph icon={view.icon} className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-[14px]',
            running || asking ? 'font-medium text-foreground' : 'text-foreground/75',
          )}
        >
          <span className="sr-only">{tool.toolName}: </span>
          {view.title}
        </span>
        <span className="flex shrink-0 items-center gap-3">
          {asking ? (
            <span className="verb-in text-[13px] font-medium text-warning">Needs you</span>
          ) : running ? (
            <span key={view.verb} className="verb-in shimmer-text text-[13px] font-medium">
              {view.verb}
            </span>
          ) : tool.state === 'failed' ? (
            <span className="text-[13px] font-medium text-destructive">Failed</span>
          ) : null}
          <span className="w-11 text-right font-mono text-[12px] text-muted-foreground tabular-nums">
            {running ? (
              <Ticker from={tool.at} />
            ) : tool.endedAt ? (
              duration(Date.parse(tool.endedAt) - Date.parse(tool.at))
            ) : (
              ''
            )}
          </span>
        </span>
      </button>
      {lines > 0 && (
        <div
          className="grid transition-[grid-template-rows] duration-300 ease-(--ease-move)"
          style={{ gridTemplateRows: open ? '1fr' : '0fr' }}
          data-open={open ? '' : undefined}
        >
          <div className="min-h-0 overflow-hidden">
            <ul className="run-sub flex flex-col pt-1.5 pb-2" inert={!open}>
              {view.rows.map((row, i) => (
                <SubLine key={i} row={row} latest={running && !permission && i === view.rows.length - 1} />
              ))}
              {permission && (
                <li className="sub-row relative py-1">
                  <span
                    aria-hidden
                    data-subdot=""
                    className={cn('run-subdot', asking && 'run-subdot-asking')}
                  />
                  <div className={cn('rounded-lg px-3 py-2', asking ? 'bg-warning/12' : 'bg-muted/60')}>
                    <p className="text-[13.5px] font-medium">
                      <span className="sr-only">Permission requested: {permission.toolName}. </span>
                      {asking ? 'Wants your OK to go on' : 'Asked for your OK'}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {permission.outcome ??
                        (permission.onPc ? 'Answer it on the PC.' : 'Waiting for a decision…')}
                    </p>
                  </div>
                </li>
              )}
            </ul>
          </div>
        </div>
      )}
    </li>
  );
}

const R = 9; // marker radius
const GAP = 2; // line stops this far from a ring

/**
 * The line through a run, drawn from where the rings and dots really are: straight between steps,
 * and where a step is open it curves out to its lines, runs down through their dots and curves back.
 * Done is in the brand colour; the way back from the step still running is grey.
 */
function useConnector(root: React.RefObject<HTMLLIElement | null>, deps: unknown[]) {
  const [paths, setPaths] = useState<{ d: string; tone: 'on' | 'off' | 'join' }[]>([]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const draw = () => {
      const box = el.getBoundingClientRect();
      const at = (n: Element) => {
        const r = n.getBoundingClientRect();
        return { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top, h: r.height };
      };
      const steps = [...el.querySelectorAll<HTMLElement>('[data-testid="run-step"]')];
      const out: { d: string; tone: 'on' | 'off' | 'join' }[] = [];
      const curve = (x0: number, y0: number, x1: number, y1: number) => {
        const k = (y1 - y0) * 0.55;
        return `M${x0} ${y0} C${x0} ${y0 + k} ${x1} ${y1 - k} ${x1} ${y1}`;
      };
      steps.forEach((s, i) => {
        const m = s.querySelector('[data-marker]');
        if (!m) return;
        const c = at(m);
        const next = steps[i + 1]?.querySelector('[data-marker]');
        const n = next ? at(next) : null;
        const opened = s.querySelector('[data-open]');
        const dots = opened
          ? [...opened.querySelectorAll('[data-subdot]')].map(at).filter((d) => d.h > 0)
          : [];
        const visible = dots.filter((d) => d.y < (n ? n.y : Infinity));
        const done = s.dataset['toolState'] !== 'running';
        if (i === 0 && el.dataset['joinTop'] !== undefined)
          out.push({ d: `M${c.x} 0 L${c.x} ${c.y - R - GAP}`, tone: 'join' });
        if (visible.length) {
          const first = visible[0]!;
          const lastDot = visible.at(-1)!;
          out.push({ d: curve(c.x, c.y + R + GAP, first.x, first.y), tone: 'on' });
          if (lastDot.y > first.y)
            out.push({ d: `M${first.x} ${first.y} L${lastDot.x} ${lastDot.y}`, tone: 'on' });
          if (n) out.push({ d: curve(lastDot.x, lastDot.y, n.x, n.y - R - GAP), tone: done ? 'on' : 'off' });
          else if (el.dataset['joinBottom'] !== undefined)
            out.push({ d: curve(lastDot.x, lastDot.y, c.x, box.height), tone: 'join' });
        } else if (n) {
          out.push({ d: `M${c.x} ${c.y + R + GAP} L${n.x} ${n.y - R - GAP}`, tone: done ? 'on' : 'off' });
        } else if (el.dataset['joinBottom'] !== undefined) {
          out.push({ d: `M${c.x} ${c.y + R + GAP} L${c.x} ${box.height}`, tone: 'join' });
        }
      });
      setPaths((prev) => (JSON.stringify(prev) === JSON.stringify(out) ? prev : out));
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(el);
    el.querySelectorAll('.run-sub').forEach((n) => ro.observe(n));
    // The accordion animates: follow it frame by frame.
    let raf = 0;
    const follow = () => {
      cancelAnimationFrame(raf);
      const until = performance.now() + 400;
      const tick = () => {
        draw();
        if (performance.now() < until) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    el.addEventListener('transitionrun', follow);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      el.removeEventListener('transitionrun', follow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return paths;
}

/**
 * Consecutive tool calls, drawn as one run of steps (as in an agent's run card): a ring per step on
 * a line, the step at work spinning with its verb shimmering; an open step branches out to its lines
 * on a curve. A run that just finished gets one iridescent sweep.
 */
export function ToolRun({
  steps,
  joinTop,
  joinBottom,
}: {
  steps: RunStep[];
  joinTop: boolean;
  joinBottom: boolean;
}): ReactNode {
  const root = useRef<HTMLLIElement>(null);
  const live = steps.some((s) => s.tool.state === 'running');
  const [toggles, setToggles] = useState(0);
  const paths = useConnector(root, [steps, toggles]);
  // Finished while on screen: one sweep of light across it.
  const wasLive = useRef(live);
  const [finished, setFinished] = useState(false);
  useEffect(() => {
    if (wasLive.current && !live) {
      setFinished(true);
      const t = window.setTimeout(() => setFinished(false), 1600);
      wasLive.current = live;
      return () => window.clearTimeout(t);
    }
    wasLive.current = live;
  }, [live]);

  return (
    <li
      ref={root}
      className={cn('step step-run min-w-0', finished && 'iris-finish')}
      data-testid="tool-run"
      data-live={live ? '' : undefined}
      {...(joinTop ? { 'data-join-top': '' } : {})}
      {...(joinBottom ? { 'data-join-bottom': '' } : {})}
    >
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
        {paths.map((p, i) => (
          <path
            key={i}
            d={p.d}
            fill="none"
            strokeWidth={p.tone === 'join' ? 1 : 1.5}
            strokeLinecap="round"
            className={
              p.tone === 'on'
                ? 'stroke-primary'
                : p.tone === 'off'
                  ? 'stroke-muted-foreground/30'
                  : 'stroke-border'
            }
          />
        ))}
      </svg>
      <ol className="flex flex-col" aria-label="Steps">
        {steps.map((s, i) => (
          <Step
            key={s.tool.key}
            step={s}
            last={i === steps.length - 1}
            onToggle={() => setToggles((t) => t + 1)}
          />
        ))}
      </ol>
    </li>
  );
}
