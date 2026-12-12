import {
  closeMarkdown,
  revealCut,
  revealStep,
  settledLength,
  splitStreamBlocks,
  withFadeMarks,
} from '@pocket-agent/core';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { GAP, Markdown } from '@/features/chat/markdown';

/** How long a newly revealed word takes to fade in. */
const FADE_MS = 150;
/** Fade steps: a word is drawn at a few alphas on its way in, not a new one every frame. */
const STEPS = 5;

type Piece = { at: number; t: number };

/** What the loop has revealed (mutated by it; a redraw shows it). */
type Reveal = {
  cursor: number;
  cut: number;
  shown: string;
  /** Newly revealed words still fading in: where each starts, and when it appeared. */
  pieces: Piece[];
  /** Their alphas right now. */
  alphas: number[];
};

/**
 * A reply as it is written (M10). Drafts arrive in bursts (every 150 ms or so, a few words at a
 * time); here they go into a buffer that a per-frame loop reveals at a steady pace, a word at a
 * time, faster the further behind it is (never more than ~300 ms), and all of it once the reply is
 * complete. Each newly revealed word fades in; nothing already shown animates again.
 *
 * The text is drawn as blocks: the finished ones are memoized Markdown that never redraws, and
 * only the last block (with its half-written syntax closed for now) changes as words arrive.
 */
export function StreamingReply({ text, live }: { text: string; live: boolean }) {
  const reduced = useReducedMotion();
  // Opened while the reply was already long (a chat opened mid-reply): what is there just shows.
  const [start] = useState(() => (text.length > 160 ? (live ? settledLength(text) : text.length) : 0));
  /** What is on screen: the revealed text, and where its fading words start with their alphas. */
  const [view, setView] = useState(() => ({
    shown: text.slice(0, start),
    pieces: [] as { at: number; alpha: number }[],
  }));
  /** The loop's own state (only effects touch it). */
  const loop = useRef<Reveal | null>(null);

  useEffect(() => {
    loop.current ??= { cursor: start, cut: start, shown: text.slice(0, start), pieces: [], alphas: [] };
    const s = loop.current;
    const redraw = () =>
      setView({ shown: s.shown, pieces: s.pieces.map((p, i) => ({ at: p.at, alpha: s.alphas[i] ?? 1 })) });
    // The text was rewritten rather than grown (the final reply's spacing): keep what still matches.
    if (!text.startsWith(s.shown)) {
      let same = 0;
      while (same < s.shown.length && s.shown[same] === text[same]) same++;
      s.cut = s.cursor = revealCut(text, same);
      s.shown = text.slice(0, s.cut);
      s.pieces = [];
      redraw();
    }
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      const target = text;
      const writing = live;
      const avail = writing ? settledLength(target) : target.length;
      const dt = last ? Math.min(64, now - last) : 16;
      last = now;
      let changed = false;
      if (s.cut < avail) {
        s.cursor = reduced ? avail : Math.max(s.cursor, revealStep(s.cursor, avail, dt, !writing));
        const cut = Math.min(avail, Math.max(s.cut, revealCut(target, s.cursor)));
        if (cut > s.cut) {
          if (!reduced) s.pieces.push({ at: s.cut, t: now });
          s.cut = cut;
          s.shown = target.slice(0, cut);
          changed = true;
        }
      }
      // The fading words: redraw only when one of them reaches its next step.
      s.pieces = s.pieces.filter((p) => now - p.t < FADE_MS);
      const alphas = s.pieces.map((p) => step(now - p.t));
      if (alphas.join() !== s.alphas.join()) changed = true;
      s.alphas = alphas;
      if (changed) redraw();
      frame = s.cut < avail || s.pieces.length ? requestAnimationFrame(tick) : 0;
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [start, text, live, reduced]);

  const blocks = splitStreamBlocks(view.shown);
  const tail = blocks.at(-1);
  if (tail === undefined) return null;
  const tailStart = view.shown.length - tail.length;
  // Until all of it is on screen: half-typed syntax waits or is closed for now.
  const closed =
    live || view.shown.length < text.length ? closeMarkdown(tail) : { text: tail, keep: tail.length };
  const fresh = view.pieces.flatMap((p) =>
    p.at > tailStart ? [{ at: p.at - tailStart, alpha: p.alpha }] : [],
  );
  const marked = fresh.length
    ? withFadeMarks(
        closed.text,
        fresh.map((p) => p.at),
        closed.keep,
      )
    : closed.text;
  return (
    <View style={{ gap: GAP }}>
      {blocks.slice(0, -1).map((b, i) => (
        <Markdown key={i} text={b} />
      ))}
      <Markdown
        key={blocks.length - 1}
        text={marked}
        {...(fresh.length ? { fades: fresh.map((p) => p.alpha) } : {})}
      />
    </View>
  );
}

/** A word's alpha `age` ms after it appeared: eased out, in a few steps. */
function step(age: number): number {
  const p = Math.min(1, Math.max(0, age / FADE_MS));
  const eased = 1 - (1 - p) * (1 - p);
  return Math.max(0.12, Math.round(eased * STEPS) / STEPS);
}
