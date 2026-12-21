'use client';

import { useEffect, useRef, useState } from 'react';
import { MAKE, MakeWorkflowScreen, useSteps } from './app-screens';
import './workflows-section.css';

/** The three parts, each with the step of the phone's story it starts at. */
const PARTS = [
  {
    from: 0,
    title: 'Say what you want',
    text: 'Describe the job and when it should run. Claude Code turns it into a workflow on your PC.',
  },
  {
    from: 3,
    title: 'Check it and approve',
    text: 'You see when it runs and what it may do in each app. Nothing runs until you approve.',
  },
  {
    from: 5,
    title: 'It runs on schedule',
    text: 'You get a notification with the result, and a log of every action it took.',
  },
] as const;

export function WorkflowsSection() {
  const phone = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = phone.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setInView(e?.isIntersecting ?? false), { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const { step, playing } = useSteps(inView, MAKE, 3);
  const at = PARTS.findLastIndex((p) => step >= p.from);

  return (
    <section id="workflows" className="scroll-mt-20 border-b">
      <div className="mx-auto grid max-w-6xl items-center gap-12 px-5 py-20 sm:px-8 sm:py-28 lg:grid-cols-[1fr_400px] lg:gap-20">
        <div className="min-w-0">
          <h2 className="display text-5xl leading-[0.9] uppercase sm:text-7xl lg:text-6xl">
            Workflows that run without you
          </h2>
          <p className="mt-6 max-w-xl text-[15px] text-pretty text-muted-foreground">
            Give your agent a job once and it repeats on a schedule: sort the morning inbox, write the weekly
            release notes, check for overdue invoices.
          </p>
          <ol className="wf-parts mt-10">
            {PARTS.map((p, i) => (
              <li key={p.title} data-on={i === at || undefined}>
                <span>{i + 1}</span>
                <div>
                  <h3 className="text-lg font-semibold tracking-tight">{p.title}</h3>
                  <p className="mt-1 max-w-md text-[15px] text-pretty text-muted-foreground">{p.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-8 max-w-xl text-xs text-pretty text-muted-foreground">
            Scheduled runs use Claude Code, with the sign-in it already has on your PC. If the PC is off at
            the time, a workflow can run once when it is back.
          </p>
        </div>
        <div
          ref={phone}
          role="img"
          aria-label="Making a workflow on the phone: it is described in a chat, approved, then runs and reports back"
          className="wf-phone"
        >
          <div>
            <MakeWorkflowScreen step={step} playing={playing} />
          </div>
        </div>
      </div>
    </section>
  );
}
