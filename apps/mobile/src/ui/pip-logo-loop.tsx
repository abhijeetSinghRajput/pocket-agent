import { Image as Still } from 'expo-image';
import { useEffect, useId, useState } from 'react';
import { View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import {
  Circle,
  Mask,
  Defs,
  G,
  Image,
  LinearGradient,
  Path,
  RadialGradient,
  Stop,
  Svg,
} from 'react-native-svg';
import {
  Pip as PipModel,
  PIP_TRIANGLE_RADII,
  pipMixHex,
  type PipFace,
  type PipFrame,
  type PipState,
} from '@pocket-agent/core';

/**
 * The app logo, alive (the "Pocket Agent mascot loop", 19.7 s, frame for frame): the white P drifts
 * away, the tile fades, and the logo's own play triangle jumps, turns upright and morphs into Pip.
 * Pip plays through its faces and shapes, then turns back into the play triangle and flies home
 * while the tile and the P return. Brand colours, as in the logo. Just the logo with reduced motion.
 */

const T = 19.7;
/** Extra seconds the full logo (tile, P and triangle) holds before each loop: 1.6 s → 3.1 s. */
const HOLD = 1.5;
const TAU = Math.PI * 2;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const io = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const out = (k: number) => 1 - Math.pow(1 - k, 3);
const back = (k: number) => 1 + 2.4 * Math.pow(k - 1, 3) + 1.4 * Math.pow(k - 1, 2);
const hop = (t: number, a: number, d: number, h: number) => {
  const k = seg(t, a, a + d);
  return k > 0 && k < 1 ? -h * Math.sin(k * Math.PI) : 0;
};

/** The logo's play triangle, turned to point up: 64 radii (logo units) from its centre. */
const PLAY = [
  55.16, 59.71, 65.77, 74.04, 81.15, 79.37, 68.69, 60.12, 53.91, 49.29, 45.81, 43.18, 41.21, 39.78, 38.8,
  38.23, 38.04, 38.21, 38.77, 39.72, 41.14, 43.08, 45.68, 49.12, 53.68, 59.8, 68.09, 74.37, 77.43, 77.81,
  75.61, 70.69, 65.26, 61.16, 58.06, 55.78, 54.17, 53.15, 52.66, 52.69, 53.23, 54.3, 55.98, 58.34, 61.52,
  65.74, 71.32, 76.29, 74.79, 67, 60.62, 55.85, 52.24, 49.51, 47.49, 46.05, 45.12, 44.65, 44.61, 45.01, 45.86,
  47.2, 49.12, 51.71,
];
/** Its centre in the logo (viewBox -2 -6 508 508). */
const CX = 188.8;
const CY = 247;
/** Pip's size against the logo's, as in the video (2.75 / 1.24). */
const GROW = 2.218;
/** The video's logo is 630 px wide: its distances in px times this = ours, per px of logo. */
const PX = 1 / 630;

const COLORS = { top: '#feaf38', mid: '#fd8512', bottom: '#fc710b', body: '#f57618', dot: '#1e9bf0' };

type Ev = [number, 'face', PipFace] | [number, 'state', PipState] | [number, 'gaze', [number, number] | null];
const EVENTS: Ev[] = [
  [2.0, 'face', 'attentive'],
  [3.2, 'gaze', [-1, 0.1]],
  [3.8, 'gaze', [1, -0.2]],
  [4.4, 'gaze', null],
  [4.45, 'face', 'happy'],
  [5.7, 'face', 'curious'],
  [7.0, 'face', 'surprised'],
  [8.2, 'face', 'neutral'],
  [8.2, 'state', 'wink'],
  [9.3, 'state', 'working'],
  [13.7, 'state', 'idle'],
  [13.75, 'face', 'laughing'],
  [15.0, 'face', 'neutral'],
  [15.0, 'state', 'notify'],
  [16.3, 'state', 'idle'],
  [16.35, 'face', 'happy'],
];

/** 0: the play triangle in the logo, 1: Pip. */
// 0.8 s each way: out of the P at the start, back into it at the end.
const popAt = (t: number) => (t < 8 ? seg(t, 1.7, 2.5) : 1 - seg(t, 17.7, 18.5));

function polar(radii: readonly number[], rot: number) {
  const n = radii.length;
  let d = '';
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * TAU + rot;
    const v = radii[i] ?? 0;
    d += `${i ? 'L' : 'M'}${(Math.cos(a) * v).toFixed(2)} ${(Math.sin(a) * v).toFixed(2)}`;
  }
  return `${d}Z`;
}

type Scene = { t: number; frame: PipFrame };

export function LogoLoop({ size = 36 }: { size?: number }) {
  const reduce = useReducedMotion();
  if (reduce)
    return (
      <Still
        source={require('@/assets/images/logo.png')}
        style={{ width: size, height: size, borderRadius: size * 0.28 }}
        accessibilityIgnoresInvertColors
      />
    );
  return <Loop size={size} />;
}

function Loop({ size }: { size: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [scene, setScene] = useState<Scene>(() => ({ t: 0, frame: new PipModel().sample(0) }));

  useEffect(() => {
    let pip = new PipModel('idle', 'neutral');
    let next = 0;
    let start = 0;
    let lastT = -1;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (last && now - last < 33) return;
      last = now;
      if (!start) start = now;
      // The loop is T long, plus HOLD seconds of the still logo (t = 0) before it starts again.
      const t = Math.max(0, (((now - start) / 1000) % (T + HOLD)) - HOLD);
      if (t < lastT) {
        pip = new PipModel('idle', 'neutral');
        next = 0;
      }
      lastT = t;
      while (next < EVENTS.length && EVENTS[next]![0] <= t) {
        const ev = EVENTS[next++]!;
        if (ev[1] === 'face') pip.setFace(ev[2], ev[0]);
        else if (ev[1] === 'state') pip.setState(ev[2], ev[0]);
        else pip.setGaze(ev[2] ? { nx: ev[2][0], ny: ev[2][1] } : null, ev[0]);
      }
      setScene({ t, frame: pip.sample(t) });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const { t, frame: f } = scene;
  const S = size;
  const O = S; // the drawing is 3× the logo, the logo in its middle (room to jump and grow)
  const s = S / 508; // px per logo unit
  const px = S * PX; // px per video px

  // ── tile and white P
  const gone = t < 8 ? io(seg(t, 1.0, 1.9)) : 1 - io(seg(t, 18.0, 19.1));
  const tg = t < 8 ? io(seg(t, 1.35, 2.2)) : 1 - io(seg(t, 17.7, 18.7));
  const breathe = 1 + 0.008 * Math.sin((TAU * t * 4) / T);
  const c0 = O + S / 2;
  const tileScale = breathe * (1 + 0.12 * tg);
  const pScale = 1 - 0.25 * gone;

  // ── the play triangle / Pip
  const p = popAt(t);
  const m = io(p);
  const home = { x: O + (CX + 2) * s, y: O + (CY + 6) * s };
  const mid = { x: c0, y: c0 + 22 * px };
  const x = lerp(home.x, mid.x, m);
  const hops =
    hop(t, 4.5, 0.4, 60) +
    hop(t, 4.9, 0.35, 32) +
    hop(t, 7.0, 0.45, 90) +
    hop(t, 13.8, 0.3, 34) +
    hop(t, 14.1, 0.3, 34) +
    hop(t, 16.35, 0.45, 55);
  const y =
    lerp(home.y, mid.y, m) +
    (-190 * Math.sin(Math.PI * p) + m * 9 * Math.sin((TAU * t * 6) / T) + m * hops) * px;
  const k = lerp(s, s * GROW, back(p));
  let sq = 0;
  if (t < 1.7) sq = 0.14 * Math.sin((seg(t, 1.25, 1.7) * Math.PI) / 2);
  else if (t < 2.0) sq = 0.14 * (1 - seg(t, 1.7, 1.85)) - 0.1 * Math.sin(seg(t, 1.75, 2.0) * Math.PI);
  const land = seg(t, 2.45, 2.95);
  if (land > 0 && land < 1) sq += 0.13 * Math.sin(land * TAU) * (1 - land);
  const isPip = p >= 0.999;
  const morph = io(seg(p, 0.35, 0.95));
  const rot = -(Math.PI / 2) * io(seg(p, 0, 0.6)) + Math.PI / 2;
  const body = isPip
    ? f.bodyPath
    : polar(
        PLAY.map((v, i) => lerp(v, (PIP_TRIANGLE_RADII[i] ?? 1) * 100, morph)),
        rot,
      );
  const clay = io(seg(p, 0.3, 0.9));
  const eyes = io(seg(p, 0.75, 1));
  const alpha = f.bodyAlpha ?? 1;
  const W = 158;

  // ── sparks as it pops out and as it goes back
  const sparks: { x: number; y: number; r: number; o: number }[] = [];
  for (const at of [1.72, 18.5]) {
    const k2 = seg(t, at, at + 0.6);
    if (k2 > 0 && k2 < 1)
      for (let i = 0; i < 10; i += 1) {
        const a = (i / 10) * TAU + 0.3;
        const d = (80 + 230 * out(k2)) * px;
        sparks.push({
          x: home.x + Math.cos(a) * d,
          y: home.y + Math.sin(a) * d,
          r: Math.max(0.6, (9 * (1 - k2) + 2) * px * 1.3),
          o: 1 - k2,
        });
      }
  }

  return (
    <View style={{ width: S, height: S, overflow: 'visible' }}>
      <Svg
        width={3 * S}
        height={3 * S}
        style={{ position: 'absolute', left: -S, top: -S }}
        pointerEvents="none"
      >
        <Defs>
          <LinearGradient id={`${id}f`} x1="0" y1="-75" x2="0" y2="75" gradientUnits="userSpaceOnUse">
            <Stop offset="0" stopColor={COLORS.top} />
            <Stop offset="0.55" stopColor={COLORS.mid} />
            <Stop offset="1" stopColor={COLORS.bottom} />
          </LinearGradient>
          <RadialGradient
            id={`${id}c`}
            cx={-0.32 * W}
            cy={-0.4 * W}
            r={1.55 * W}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0" stopColor={pipMixHex(COLORS.body, '#ffffff', 0.5)} />
            <Stop offset="0.32" stopColor={pipMixHex(COLORS.body, '#ffffff', 0.12)} />
            <Stop offset="0.72" stopColor={COLORS.body} />
            <Stop offset="1" stopColor={pipMixHex(COLORS.body, '#0a0a0c', 0.4)} />
          </RadialGradient>
          {/* The eyes (and the notification's notch) are holes: the background shows through. */}
          <Mask id={`${id}m`} maskUnits="userSpaceOnUse" x={-400} y={-400} width={800} height={800}>
            <Path d={body} fill="#fff" />
            {eyes > 0 &&
              f.eyes.map((e, i) => (
                <Path
                  key={i}
                  d={e.d}
                  fill="#000"
                  opacity={e.alpha * eyes}
                  transform={`matrix(${e.matrix.join(',')})`}
                />
              ))}
            {isPip && f.notch && <Circle cx={f.notch.x} cy={f.notch.y} r={f.notch.r} fill="#000" />}
          </Mask>
        </Defs>

        {tg < 1 && (
          <G
            opacity={1 - tg}
            transform={`translate(${c0} ${c0}) scale(${tileScale}) translate(${-c0} ${-c0})`}
          >
            <Image href={require('@/assets/images/logo-tile.png')} x={O} y={O} width={S} height={S} />
          </G>
        )}
        {gone < 1 && (
          <G
            opacity={1 - gone}
            transform={`translate(${c0 + 150 * px * gone} ${c0 - 20 * px * gone}) rotate(${(0.18 * gone * 180) / Math.PI}) scale(${pScale}) translate(${-c0} ${-c0})`}
          >
            <Image href={require('@/assets/images/logo-p.png')} x={O} y={O} width={S} height={S} />
          </G>
        )}

        <G transform={`translate(${x} ${y}) scale(${k * (1 + sq)} ${k * (1 - sq)})`} opacity={alpha}>
          <G mask={`url(#${id}m)`}>
            {clay < 1 && <Path d={body} fill={`url(#${id}f)`} />}
            {clay > 0 && <Path d={body} fill={`url(#${id}c)`} opacity={clay} />}
          </G>
          {isPip &&
            f.dots.map((d, i) => (
              <Circle key={i} cx={d.x} cy={d.y} r={d.r} fill={COLORS.body} opacity={d.opacity} />
            ))}
          {isPip && f.notif && <Circle cx={f.notif.x} cy={f.notif.y} r={f.notif.r} fill={COLORS.dot} />}
        </G>

        {sparks.map((sp, i) => (
          <Circle key={i} cx={sp.x} cy={sp.y} r={sp.r} fill="rgb(255,190,90)" opacity={sp.o} />
        ))}
      </Svg>
    </View>
  );
}
