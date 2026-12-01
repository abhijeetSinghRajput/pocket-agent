'use client';

import type { ProviderId } from '@pocket-agent/protocol';
import { BedDouble, Bot, Smartphone, Sofa, TrainFront, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AgentLogo } from '@/components/agents/agent-logos';
import './hero-headline.css';

type Word = { text: string; icon?: LucideIcon; agent?: ProviderId };

/** "Run any agent", then each agent by name ("Run Codex"): `any` only goes with the word agent. */
const WHAT: Word[] = [
  { text: 'agent', icon: Bot },
  { text: 'Claude Code', agent: 'claude-code' },
  { text: 'Codex', agent: 'codex' },
  { text: 'Cursor', agent: 'cursor' },
  { text: 'Copilot', agent: 'copilot' },
  { text: 'OpenCode', agent: 'opencode' },
  { text: 'Antigravity', agent: 'antigravity' },
];
const WHERE: Word[] = [
  { text: 'phone', icon: Smartphone },
  { text: 'couch', icon: Sofa },
  { text: 'commute', icon: TrainFront },
  { text: 'bed', icon: BedDouble },
];

/** How long each word stays before the next one rolls in by itself (the two words take turns). */
const STEP_MS = 2200;

/**
 * A highlighted word that swaps to the next option, by itself every few seconds or when tapped:
 * the new word rises in, the old one leaves upward, and the marker eases to the new width so the
 * line around it moves with it.
 */
function Swap({
  words,
  at,
  onNext,
  label,
}: {
  words: Word[];
  at: number;
  onNext: () => void;
  label: string;
}) {
  const { text, icon: Icon, agent } = words[at]!;
  const inner = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (inner.current) setWidth(inner.current.offsetWidth);
  }, [at]);
  return (
    <button
      type="button"
      className="hh-swap"
      onClick={onNext}
      aria-label={`${text}. ${label}`}
      style={width ? { width } : undefined}
    >
      <span ref={inner} key={at} className="hh-swap__inner">
        {agent ? (
          <span className="hh-swap__mark" aria-hidden>
            <AgentLogo provider={agent} className="hh-swap__logo" />
          </span>
        ) : Icon ? (
          <Icon className="hh-swap__icon" aria-hidden strokeWidth={2.4} />
        ) : null}
        {text}
      </span>
    </button>
  );
}

export function HeroHeadline() {
  const [what, setWhat] = useState(0);
  const [where, setWhere] = useState(0);
  const [touched, setTouched] = useState(false);
  // Bumped by a tap: the automatic turn starts over, so a word you picked stays a moment.
  const [tapped, setTapped] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let turn = 0;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      if (turn++ % 2 === 0) setWhat((i) => (i + 1) % WHAT.length);
      else setWhere((i) => (i + 1) % WHERE.length);
    }, STEP_MS);
    return () => window.clearInterval(id);
  }, [tapped, paused]);

  const next = (set: (f: (n: number) => number) => void, n: number) => () => {
    set((i) => (i + 1) % n);
    setTouched(true);
    setTapped((t) => t + 1);
  };
  return (
    <>
      {/* Hovering or focusing the headline holds the words still, so they can be read and tapped. */}
      <h1
        className="hh-title"
        onPointerEnter={() => setPaused(true)}
        onPointerLeave={() => setPaused(false)}
        onFocus={() => setPaused(true)}
        onBlur={() => setPaused(false)}
      >
        <span className="hh-line">
          Run{' '}
          {what === 0 && (
            <>
              <span className="hh-verb">any</span>{' '}
            </>
          )}
          <Swap words={WHAT} at={what} onNext={next(setWhat, WHAT.length)} label="Tap to swap" />.
        </span>
        <span className="hh-line hh-line--muted">
          From your{' '}
          <Swap words={WHERE} at={where} onNext={next(setWhere, WHERE.length)} label="Tap to swap" />.
        </span>
      </h1>
      <p className="hh-hint" aria-live="polite">
        {touched
          ? 'Every combination is something it really does. Keep going.'
          : 'Tap a highlighted word to swap it.'}
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden className="hh-hint__arrow">
          <path
            d="M4 18c6-1 11-5 13-12M12 6h5v5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </p>
    </>
  );
}
