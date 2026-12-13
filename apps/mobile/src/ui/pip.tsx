import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { Circle, Defs, G, Mask, Path, RadialGradient, Rect, Stop, Svg } from 'react-native-svg';
import {
  Pip as PipModel,
  PIP_LOOPING,
  PIP_VIEW,
  pipFrozenAt,
  pipHoldDuration,
  pipMixHex,
  type PipFace,
  type PipFrame,
  type PipShape,
  type PipState,
} from '@pocket-agent/core';
import { useTheme } from '@/lib/theme';

export type { PipFace, PipShape, PipState } from '@pocket-agent/core';

/** Below this size Pip is drawn flat (no clay light): the gradient turns to mud at a few pixels. */
const FLAT_BELOW = 24;

type Gaze = { nx: number; ny: number } | null;

/**
 * Pip, the Pocket Agent mascot: a soft orange triangle with two cut-out eyes. It shows what the
 * agent is doing (`state`) and how it feels (`face`), and morphs smoothly whenever either changes.
 *
 * Looping states (idle, thinking, working, sleep) hold for as long as they are set; the others play
 * once and settle into `after` (idle by default). Change `playKey` to replay a one-shot state.
 * `live={false}` draws one still frame (for history, lists, anything that shouldn't move).
 * With reduced motion on, Pip is always still.
 */
export function Pip({
  size,
  state = 'idle',
  face = 'neutral',
  gaze,
  after = 'idle',
  playKey = 0,
  live = true,
  shape = 'triangle',
  paper,
}: {
  size: number;
  state?: PipState;
  face?: PipFace;
  /** Look towards a point (-1..1 on each axis); null lets the eyes wander. */
  gaze?: Gaze;
  after?: PipState;
  playKey?: number;
  live?: boolean;
  /** Its body shape; changing it morphs. */
  shape?: PipShape;
  /** Fill its eyes with this colour (white, as on the logo) instead of cutting them out. */
  paper?: string;
}) {
  const reduceMotion = useReducedMotion();
  const moving = live && !reduceMotion;
  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      {moving ? (
        <LivePip
          size={size}
          state={state}
          face={face}
          gaze={gaze}
          after={after}
          playKey={playKey}
          shape={shape}
          paper={paper}
        />
      ) : (
        <StillPip size={size} state={state} face={face} paper={paper} />
      )}
    </View>
  );
}

function StillPip({ size, state, face, paper }: { size: number; state: PipState; face: PipFace; paper?: string }) {
  const frame = useMemo(() => new PipModel(state, face).sample(pipFrozenAt(state)), [state, face]);
  return <PipSvg frame={frame} size={size} paper={paper} />;
}

/** Frames per second: smooth while something is happening, gentle while Pip just breathes. */
const FPS_BUSY = 40;
const FPS_IDLE = 15;

function LivePip({
  size,
  state,
  face,
  gaze,
  after,
  playKey,
  shape,
  paper,
}: {
  size: number;
  state: PipState;
  face: PipFace;
  gaze: Gaze | undefined;
  after: PipState;
  playKey: number;
  shape: PipShape;
  paper: string | undefined;
}) {
  const [model] = useState(() => new PipModel('idle', face));
  const clockRef = useRef({ t: 0.35, busyUntil: 0 });
  const [frame, setFrame] = useState<PipFrame>(() => model.sample(0.35));

  useEffect(() => {
    const clock = clockRef.current;
    model.setFace(face, clock.t);
    clock.busyUntil = clock.t + 0.6;
  }, [model, face]);

  useEffect(() => {
    const clock = clockRef.current;
    model.setShape(shape, clock.t);
    clock.busyUntil = clock.t + 0.6;
  }, [model, shape]);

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
    const timer = setTimeout(() => model.setState(after, clock.t), pipHoldDuration(state) * 1000);
    return () => clearTimeout(timer);
  }, [model, state, after, playKey]);

  useEffect(() => {
    const clock = clockRef.current;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const busy = model.state !== 'idle' || clock.t < clock.busyUntil;
      if (last && now - last < 1000 / (busy ? FPS_BUSY : FPS_IDLE)) return;
      clock.t += last ? Math.min((now - last) / 1000, 0.1) : 0;
      last = now;
      setFrame(model.sample(clock.t));
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [model]);

  return <PipSvg frame={frame} size={size} paper={paper} />;
}

function PipSvg({ frame, size, paper }: { frame: PipFrame; size: number; paper?: string }) {
  const { c } = useTheme();
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const maskId = `pip-mask-${id}`;
  const fillId = `pip-fill-${id}`;
  const W = PIP_VIEW;
  const K = 2 * W;
  const color = c.mascot;
  const flat = size < FLAT_BELOW;
  const fill = flat ? color : `url(#${fillId})`;
  const dot = (d: PipFrame['dots'][number], key: string) =>
    d.d ? (
      <Path
        key={key}
        d={d.d}
        fill={color}
        opacity={d.opacity}
        transform={`translate(${d.x} ${d.y}) rotate(${d.rot ?? 0}) scale(100)`}
      />
    ) : (
      <Circle key={key} cx={d.x} cy={d.y} r={d.r} fill={color} opacity={d.opacity} />
    );
  return (
    <Svg width={size} height={size} viewBox={`${-W} ${-W} ${K} ${K}`}>
      <Defs>
        <Mask id={maskId} maskUnits="userSpaceOnUse" x={-W} y={-W} width={K} height={K}>
          <Path d={frame.bodyPath} fill="#fff" />
          {frame.eyes.map((e, i) => (
            <Path key={i} d={e.d} fill="#000" opacity={e.alpha} transform={e.matrix} />
          ))}
          {frame.notch ? (
            <Circle cx={frame.notch.x} cy={frame.notch.y} r={frame.notch.r} fill="#000" />
          ) : null}
        </Mask>
        {flat ? null : (
          <RadialGradient
            id={fillId}
            cx={-0.32 * W}
            cy={-0.4 * W}
            r={1.55 * W}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0%" stopColor={pipMixHex(color, '#ffffff', 0.62)} />
            <Stop offset="32%" stopColor={pipMixHex(color, '#ffffff', 0.2)} />
            <Stop offset="72%" stopColor={color} />
            <Stop offset="100%" stopColor={pipMixHex(color, '#0a0a0c', 0.4)} />
          </RadialGradient>
        )}
      </Defs>
      {frame.dotsBehind ? frame.dots.map((d, i) => dot(d, `b${i}`)) : null}
      {paper ? <Path d={frame.bodyPath} fill={paper} opacity={frame.bodyAlpha} /> : null}
      <G mask={`url(#${maskId})`} opacity={frame.bodyAlpha}>
        <Rect x={-W} y={-W} width={K} height={K} fill={fill} />
      </G>
      {frame.dotsBehind ? null : frame.dots.map((d, i) => dot(d, `f${i}`))}
      {frame.notif ? (
        <Circle cx={frame.notif.x} cy={frame.notif.y} r={frame.notif.r} fill={c.toolLink} />
      ) : null}
    </Svg>
  );
}
