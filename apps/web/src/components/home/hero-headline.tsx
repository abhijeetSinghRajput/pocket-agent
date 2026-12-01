'use client';

import type { ProviderId } from '@pocket-agent/protocol';
import type { LucideProps } from 'lucide-react';
import type { ComponentType } from 'react';
import { AgentsIcon } from '@/components/agents-icon';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AGENT_LOGOS, AgentLogo } from '@/components/agents/agent-logos';
import './hero-headline.css';

type Word = { text: string; icon?: ComponentType<LucideProps>; agent?: ProviderId };

/** "Run any agent", then each agent by name ("Run Codex"): `any` only goes with the word agent. */
const WHAT: Word[] = [
  // The app's own Agents mark (its Agents tab), not a generic robot.
  { text: 'agent', icon: AgentsIcon },
  { text: 'Claude', agent: 'claude-code' },
  { text: 'Codex', agent: 'codex' },
  { text: 'Cursor', agent: 'cursor' },
  { text: 'Copilot', agent: 'copilot' },
  { text: 'OpenCode', agent: 'opencode' },
  { text: 'Antigravity', agent: 'antigravity' },
];
const WHERE: Word[] = [{ text: 'phone' }, { text: 'couch' }, { text: 'commute' }, { text: 'bed' }];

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
          <span
            className="hh-swap__mark"
            aria-hidden
            // A mark with its own tile (Cursor's black) sits on it, so its light ink reads in both themes.
            style={AGENT_LOGOS[agent].tile ? { background: AGENT_LOGOS[agent].tile } : undefined}
          >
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
      <p className="hh-hint">Tap a highlighted word to swap it.</p>
    </>
  );
}
