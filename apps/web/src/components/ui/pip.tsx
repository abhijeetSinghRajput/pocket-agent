'use client';

import {
  Pip as PipModel,
  PIP_LOOPING,
  PIP_VIEW,
  pipFrozenAt,
  pipHoldDuration,
  type PipFace,
  type PipFrame,
  type PipState,
} from '@pocket-agent/core';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { cn } from '@/lib/utils';

export type { PipFace, PipState } from '@pocket-agent/core';

/** Below this size Pip is drawn flat (no clay light): the gradient turns to mud at a few pixels. */
const FLAT_BELOW = 24;

type Gaze = { nx: number; ny: number } | null;

const REDUCED = '(prefers-reduced-motion: reduce)';
function useReducedMotion() {
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(REDUCED);
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    },
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );
}

/**
 * Pip, the Pocket Agent mascot: a soft orange triangle with two cut-out eyes. It shows what the
 * agent is doing (`state`) and how it feels (`face`), and morphs smoothly whenever either changes.
 * The same mascot as the mobile app (apps/mobile/src/ui/pip.tsx), from the same engine in core.
 *
 * Looping states (idle, thinking, working, sleep) hold for as long as they are set; the others play
 * once and settle into `after` (idle by default). Change `playKey` to replay a one-shot state.
 * `live={false}` draws one still frame (history, lists). With reduced motion on, Pip is still.
 */
export function Pip({
  size,
  state = 'idle',
  face = 'neutral',
  gaze,
  after = 'idle',
  playKey = 0,
  live = true,
  className,
}: {
  size: number;
  state?: PipState;
  face?: PipFace;
  /** Look towards a point (-1..1 on each axis); null lets the eyes wander. */
  gaze?: Gaze;
  after?: PipState;
  playKey?: number;
  live?: boolean;
  className?: string;
}) {
  const reduceMotion = useReducedMotion();
  return (
    <span
      aria-hidden
      className={cn('inline-block shrink-0', className)}
      style={{ width: size, height: size }}
    >
      {live && !reduceMotion ? (
        <LivePip size={size} state={state} face={face} gaze={gaze} after={after} playKey={playKey} />
      ) : (
        <StillPip size={size} state={state} face={face} />
      )}
    </span>
  );
}

function StillPip({ size, state, face }: { size: number; state: PipState; face: PipFace }) {
  const frame = useMemo(() => new PipModel(state, face).sample(pipFrozenAt(state)), [state, face]);
  return <PipSvg frame={frame} size={size} />;
}

/** Frames per second: smooth while something is happening, gentle while Pip just breathes. */
const FPS_BUSY = 60;
const FPS_IDLE = 20;

function LivePip({
  size,
  state,
  face,
  gaze,
  after,
  playKey,
}: {
  size: number;
  state: PipState;
  face: PipFace;
  gaze: Gaze | undefined;
  after: PipState;
  playKey: number;
}) {
  const [model] = useState(() => new PipModel('idle', face));
  const clockRef = useRef({ t: 0.35, busyUntil: 0 });
  const [frame, setFrame] = useState<PipFrame>(() => model.sample(0.35));

  useEffect(() => {
    const clock = clockRef.current;
    model.setFace(face, clock.t);
    clock.busyUntil = clock.t + 0.6;
  }, [model, face]);

  const gx = gaze ? gaze.nx : null;
  const gy = gaze ? gaze.ny : null;
  useEffect(() => {
    if (gaze === undefined) return;
    const clock = clockRef.current;
    model.setGaze(gx === null || gy === null ? null : { nx: gx, ny: gy }, clock.t);
    clock.busyUntil = clock.t + 0.5;
    // `gaze` itself is a new object every render; its numbers are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, gx, gy]);

  // Play the state; a one-shot settles into `after` once it has run.
  useEffect(() => {
    const clock = clockRef.current;
    model.setState(state, clock.t);
    clock.busyUntil = clock.t + 0.7;
    if (PIP_LOOPING.has(state)) return;
    const timer = window.setTimeout(() => model.setState(after, clock.t), pipHoldDuration(state) * 1000);
    return () => window.clearTimeout(timer);
  }, [model, state, after, playKey]);

  useEffect(() => {
    const clock = clockRef.current;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const busy = model.state !== 'idle' || clock.t < clock.busyUntil;
      if (last && now - last < 1000 / (busy ? FPS_BUSY : FPS_IDLE) - 2) return;
      clock.t += last ? Math.min((now - last) / 1000, 0.1) : 0;
      last = now;
      setFrame(model.sample(clock.t));
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [model]);

  return <PipSvg frame={frame} size={size} />;
}

function PipSvg({ frame, size }: { frame: PipFrame; size: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const maskId = `pip-mask-${id}`;
  const fillId = `pip-fill-${id}`;
  const W = PIP_VIEW;
  const K = 2 * W;
  const flat = size < FLAT_BELOW;
  const fill = flat ? 'var(--mascot)' : `url(#${fillId})`;
  const dot = (d: PipFrame['dots'][number], key: string) =>
    d.d ? (
      <path
        key={key}
        d={d.d}
        fill="var(--mascot)"
        opacity={d.opacity}
        transform={`translate(${d.x} ${d.y}) rotate(${d.rot ?? 0}) scale(100)`}
      />
    ) : (
      <circle key={key} cx={d.x} cy={d.y} r={d.r} fill="var(--mascot)" opacity={d.opacity} />
    );
  return (
    <svg width={size} height={size} viewBox={`${-W} ${-W} ${K} ${K}`} className="block overflow-visible">
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x={-W} y={-W} width={K} height={K}>
          <path d={frame.bodyPath} fill="#fff" />
          {frame.eyes.map((e, i) => (
            <path key={i} d={e.d} fill="#000" opacity={e.alpha} transform={`matrix(${e.matrix.join(',')})`} />
          ))}
          {frame.notch ? (
            <circle cx={frame.notch.x} cy={frame.notch.y} r={frame.notch.r} fill="#000" />
          ) : null}
        </mask>
        {flat ? null : (
          <radialGradient
            id={fillId}
            cx={-0.32 * W}
            cy={-0.4 * W}
            r={1.55 * W}
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="color-mix(in srgb, var(--mascot) 38%, white)" />
            <stop offset="32%" stopColor="color-mix(in srgb, var(--mascot) 80%, white)" />
            <stop offset="72%" stopColor="var(--mascot)" />
            <stop offset="100%" stopColor="color-mix(in srgb, var(--mascot) 60%, #0a0a0c)" />
          </radialGradient>
        )}
      </defs>
      {frame.dotsBehind ? frame.dots.map((d, i) => dot(d, `b${i}`)) : null}
      <g mask={`url(#${maskId})`} opacity={frame.bodyAlpha}>
        <rect x={-W} y={-W} width={K} height={K} fill={fill} />
      </g>
      {frame.dotsBehind ? null : frame.dots.map((d, i) => dot(d, `f${i}`))}
      {frame.notif ? (
        <circle cx={frame.notif.x} cy={frame.notif.y} r={frame.notif.r} className="fill-sky-500" />
      ) : null}
    </svg>
  );
}
