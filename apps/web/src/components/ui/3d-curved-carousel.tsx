'use client';

import * as React from 'react';
import './3d-curved-carousel.css';

// A carousel of phones standing on the inside of a cylinder: the middle one faces you, and the further
// a phone is from the centre, the more it turns in and the bigger it gets. The phones are real elements,
// so what is on them can move; only the middle one is told to play.
// Drag, flick, arrow keys or the buttons; it settles on a spring and loops.

export type PhoneSlide = {
  title: string;
  /** Small line above the title. */
  kicker?: string;
  /** One short line under the title. */
  caption?: string;
  /** What the picture shows, for screen readers. */
  alt?: string;
  /** What is on the phone, 360 × 763. */
  Screen: React.ComponentType<{ active: boolean }>;
};

/** The starting places for a loop of `total` phones: the same objects every render, so React never resets them. */
const HOME: Record<number, React.CSSProperties[]> = {};
const homes = (total: number) =>
  Array.from({ length: total }, (_, i) => place(wrap(i + total / 2, total) - total / 2));

/** The cylinder, in the phone's own px: its radius, and the angle between two phones. */
const RADIUS = 2000;
const STEP = (360 * 1.15) / RADIUS;
/** Phones further out than this are off any screen. */
const REACH = 5;

// #region motion
/** Wraps any index into 0..n-1. */
export function wrap(i: number, n: number): number {
  return n > 0 ? ((i % n) + n) % n : 0;
}

/** Where a flick comes to rest: the nearest whole slide past the release, at most `max` away. */
export function restFor(pos: number, velocity: number, max = 3): number {
  const throwTo = pos + Math.max(-max, Math.min(max, velocity * 0.18));
  return Math.round(throwTo);
}

/** One step of a critically damped spring (slides, slides/s, seconds). */
export function springStep(
  pos: number,
  vel: number,
  target: number,
  dt: number,
  omega = 11,
): [number, number] {
  const a = (target - pos) * omega * omega - vel * 2 * omega;
  const v = vel + a * dt;
  return [pos + v * dt, v];
}

/** "01" style counter. */
export const pad2 = (n: number) => (n < 10 ? '0' + n : String(n));

/** Where the phone `d` places from the centre stands. */
function place(d: number): React.CSSProperties {
  const a = d * STEP;
  const x = (RADIUS * Math.sin(a)).toFixed(2);
  const z = (RADIUS * (1 - Math.cos(a))).toFixed(2);
  return {
    transform: `translate3d(${x}px, 0, ${z}px) rotateY(${(-a * 180) / Math.PI}deg)`,
    visibility: Math.abs(d) > REACH ? 'hidden' : 'visible',
  };
}
// #endregion

function Chars({ text, base }: { text: string; base: number }) {
  return (
    <>
      {text.split(' ').map((word, w, all) => (
        <React.Fragment key={w}>
          <span style={{ display: 'inline-block', whiteSpace: 'nowrap' }}>
            {word.split('').map((ch, i) => (
              <span
                key={i}
                className="clc-ch"
                style={{ transitionDelay: base + (all.slice(0, w).join(' ').length + i) * 24 + 'ms' }}
              >
                {ch}
              </span>
            ))}
          </span>
          {w < all.length - 1 ? ' ' : null}
        </React.Fragment>
      ))}
    </>
  );
}

/** The caption block. Mounted fresh per slide, then flipped on next frame so the letters rise. */
function Copy({ slide, shown }: { slide: PhoneSlide; shown: boolean }) {
  const [on, setOn] = React.useState(false);
  React.useEffect(() => {
    if (!shown) return;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setOn(true)));
    return () => cancelAnimationFrame(id);
  }, [shown]);
  return (
    <div className={'clc-copy' + (on ? ' clc-in' : '')} aria-live="polite">
      {slide.kicker ? <span className="clc-kicker">{slide.kicker}</span> : null}
      <h3 className="clc-title">
        <span className="clc-sr">{slide.title}</span>
        <span className="clc-line" aria-hidden="true">
          <Chars text={slide.title} base={60} />
        </span>
      </h3>
      {slide.caption ? <span className="clc-cap">{slide.caption}</span> : null}
      {slide.alt ? <span className="clc-sr">{slide.alt}</span> : null}
    </div>
  );
}

export default function CurvedPhoneCarousel({
  slides,
  label,
  className,
}: {
  slides: readonly PhoneSlide[];
  /** Name of the carousel for screen readers. */
  label: string;
  className?: string;
}) {
  const n = slides.length;
  // Enough phones to fill a wide screen: the loop repeats when there are few slides.
  const copies = Math.max(1, Math.ceil((REACH * 2 + 1) / n));
  const total = n * copies;
  const rootRef = React.useRef<HTMLDivElement>(null);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const cards = React.useRef<(HTMLDivElement | null)[]>([]);
  const [slot, setSlot] = React.useState(0);
  const [seen, setSeen] = React.useState(false);
  const [inView, setInView] = React.useState(false);
  const api = React.useRef<{ go: (dir: number) => void }>({ go: () => {} });
  const index = wrap(slot, n);

  React.useEffect(() => {
    const root = rootRef.current;
    const stage = stageRef.current;
    if (!root || !stage) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let pos = 0;
    let vel = 0;
    let target = 0;
    let current = 0;
    let raf = 0;
    let last = 0;
    let drag: { x: number; pos: number; step: number; lastX: number; lastT: number } | null = null;

    const frame = (now: number) => {
      raf = 0;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      last = now;
      if (!drag) {
        if (reduced.matches) [pos, vel] = [target, 0];
        else [pos, vel] = springStep(pos, vel, target, dt);
      }
      const settled = !drag && Math.abs(target - pos) < 0.0005 && Math.abs(vel) < 0.001;
      if (settled) pos = target;
      cards.current.forEach((el, i) => {
        if (el) Object.assign(el.style, place(wrap(i - pos + total / 2, total) - total / 2));
      });
      const at = wrap(Math.round(pos), total);
      if (at !== current) {
        current = at;
        setSlot(at);
      }
      if (settled || drag) last = settled ? 0 : last;
      if (!settled && !drag) raf = requestAnimationFrame(frame);
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    api.current.go = (dir) => {
      target = Math.round(target) + dir;
      kick();
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      // One place, as wide as the middle phone and its gap are on the screen.
      const step = (cards.current[current]?.getBoundingClientRect().width ?? 240) * 1.15;
      drag = { x: e.clientX, pos, step, lastX: e.clientX, lastT: e.timeStamp };
      vel = 0;
      stage.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      if (!drag) return;
      const dt = Math.max(1, e.timeStamp - drag.lastT) / 1000;
      vel = vel * 0.6 - ((e.clientX - drag.lastX) / drag.step / dt) * 0.4;
      drag.lastX = e.clientX;
      drag.lastT = e.timeStamp;
      pos = drag.pos - (e.clientX - drag.x) / drag.step;
      kick();
    };
    const onUp = (e: PointerEvent) => {
      if (!drag) return;
      // Held still before letting go: no flick.
      if (e.timeStamp - drag.lastT > 80) vel = 0;
      drag = null;
      last = 0;
      target = restFor(pos, vel);
      kick();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      api.current.go(e.key === 'ArrowRight' ? 1 : -1);
      e.preventDefault();
    };
    stage.addEventListener('pointerdown', onDown);
    stage.addEventListener('pointermove', onMove);
    stage.addEventListener('pointerup', onUp);
    stage.addEventListener('pointercancel', onUp);
    root.addEventListener('keydown', onKey);
    const io = new IntersectionObserver(
      ([e]) => {
        setInView(e?.isIntersecting ?? false);
        if (e?.isIntersecting) setSeen(true);
      },
      { threshold: 0.3 },
    );
    io.observe(root);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      stage.removeEventListener('pointerdown', onDown);
      stage.removeEventListener('pointermove', onMove);
      stage.removeEventListener('pointerup', onUp);
      stage.removeEventListener('pointercancel', onUp);
      root.removeEventListener('keydown', onKey);
    };
  }, [total]);

  const slide = slides[index];
  if (!slide) return null;
  return (
    <div
      ref={rootRef}
      className={'clc-root' + (className ? ' ' + className : '')}
      tabIndex={0}
      role="region"
      aria-roledescription="carousel"
      aria-label={label}
    >
      <div ref={stageRef} className="clc-stage" aria-hidden="true">
        <div className="clc-scene">
          {Array.from({ length: total }, (_, i) => {
            const { Screen } = slides[i % n]!;
            return (
              <div
                key={i}
                ref={(el) => {
                  cards.current[i] = el;
                }}
                className="clc-phone"
                data-current={i === slot || undefined}
                // Where it stands before the first frame; the frame loop moves it from there.
                style={HOME[total]?.[i] ?? (HOME[total] ??= homes(total))[i]}
              >
                <Screen active={inView && i === slot} />
              </div>
            );
          })}
        </div>
      </div>
      <Copy key={index} slide={slide} shown={seen} />
      <div className="clc-ctl">
        <span className="clc-count">
          {pad2(index + 1)} <i>/ {pad2(n)}</i>
        </span>
        <span className="clc-bar" aria-hidden="true">
          <span style={{ transform: 'scaleX(' + (index + 1) / n + ')' }} />
        </span>
        <div className="clc-btns">
          <button
            type="button"
            className="clc-btn"
            aria-label="Previous slide"
            onClick={() => api.current.go(-1)}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M15 5l-7 7 7 7" />
            </svg>
          </button>
          <button type="button" className="clc-btn" aria-label="Next slide" onClick={() => api.current.go(1)}>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
