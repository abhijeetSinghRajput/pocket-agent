'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { playSound } from '@/components/ui/sound';
import { cn } from '@/lib/utils';

/** How far (share of the width) a drag must go to turn the tab, unless it is a flick. */
const TURN_AT = 0.25;
/** A flick: this fast (px per ms) turns the tab whatever the distance. */
const FLICK = 0.45;
/** Movement before the gesture picks an axis (a finger that goes up or down scrolls instead). */
const SLOP = 10;
const EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';

/** Inside one of these, a sideways drag belongs to it (a code block, a chip row), not to the tabs. */
function scrollsSideways(target: Element, stop: Element): boolean {
  for (let el: Element | null = target; el && el !== stop; el = el.parentElement) {
    if (el.closest('[data-no-swipe], input, textarea, [role="slider"]')) return true;
    const { overflowX } = getComputedStyle(el);
    if ((overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

/**
 * A screen's tab content, as in the app: on a touch screen, swipe sideways to go to the next or
 * previous tab. The content follows the finger (and only gives a little past the first and last
 * tab); a drag past a quarter of the width, or a flick, turns the tab, and the new one slides in
 * from that side. Picking a tab with its control slides the same way. Up and down scroll as usual.
 */
export function SwipeTabs<T extends string>({
  tabs,
  value,
  onChange,
  children,
  className,
}: {
  tabs: readonly T[];
  value: T;
  onChange: (tab: T) => void;
  children: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const index = Math.max(0, tabs.indexOf(value));
  const shown = useRef(index);
  // Set when a swipe turned the tab: the next tab enters from where the finger went.
  const swiped = useRef<number | null>(null);

  // A new tab (picked or swiped to) slides in from the side it lies on.
  useLayoutEffect(() => {
    const el = strip.current;
    const from = shown.current;
    shown.current = index;
    if (!el || from === index) return;
    const dir = swiped.current ?? Math.sign(index - from);
    swiped.current = null;
    el.style.transition = '';
    el.style.transform = '';
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.animate(
      [
        { transform: `translateX(${dir * 28}%)`, opacity: 0 },
        { transform: 'translateX(0)', opacity: 1 },
      ],
      { duration: 320, easing: EASE },
    );
  }, [index]);

  // The drag itself, with pointer events (touch and pen only; a mouse selects text instead).
  const latest = useRef({ index, tabs, onChange });
  useLayoutEffect(() => {
    latest.current = { index, tabs, onChange };
  });
  useLayoutEffect(() => {
    const root = box.current;
    const el = strip.current;
    if (!root || !el) return;
    let drag: {
      id: number;
      x: number;
      y: number;
      axis: 'x' | 'y' | null;
      dx: number;
      samples: { x: number; t: number }[];
    } | null = null;
    let suppressClickUntil = 0;

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || !e.isPrimary || drag) return;
      if (e.target instanceof Element && scrollsSideways(e.target, root)) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null, dx: 0, samples: [] };
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.axis) {
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
        drag.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
        if (drag.axis === 'y') return;
        el.getAnimations().forEach((a) => a.cancel());
        el.style.transition = 'none';
      }
      if (drag.axis !== 'x') return;
      const { index: at, tabs: all } = latest.current;
      // Past the first or last tab there is nothing to go to: the content only gives a little.
      const edge = (dx > 0 && at === 0) || (dx < 0 && at === all.length - 1);
      drag.dx = edge ? dx * 0.25 : dx;
      drag.samples.push({ x: e.clientX, t: e.timeStamp });
      if (drag.samples.length > 5) drag.samples.shift();
      el.style.transform = `translateX(${drag.dx}px)`;
    };
    const onEnd = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      if (d.axis !== 'x') return;
      suppressClickUntil = e.timeStamp + 350;
      const first = d.samples[0];
      const last = d.samples.at(-1);
      const v = first && last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
      const { index: at, tabs: all, onChange: change } = latest.current;
      const width = root.clientWidth || 1;
      const step = d.dx < -width * TURN_AT || v < -FLICK ? 1 : d.dx > width * TURN_AT || v > FLICK ? -1 : 0;
      const to = Math.min(all.length - 1, Math.max(0, at + step));
      if (e.type !== 'pointercancel' && to !== at) {
        swiped.current = step;
        playSound('select');
        change(all[to]!);
        return;
      }
      // Not far enough: back into place.
      el.style.transition = `transform 280ms ${EASE}`;
      el.style.transform = '';
    };
    // A sideways swipe is not a tap on whatever row it started on.
    const onClick = (e: MouseEvent) => {
      if (e.timeStamp < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    root.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    root.addEventListener('click', onClick, true);
    return () => {
      root.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      root.removeEventListener('click', onClick, true);
    };
  }, []);

  return (
    // pan-y: the browser keeps scrolling up and down; sideways moves come to the swipe.
    <div ref={box} className={cn('touch-pan-y overflow-x-clip', className)} data-swipe-tabs="">
      {/* No transform at rest: fixed and sticky parts inside keep working. */}
      <div ref={strip}>{children}</div>
    </div>
  );
}
