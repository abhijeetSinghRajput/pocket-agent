/**
 * Pip, the Pocket Agent mascot: pure geometry and timing, no React, no native code.
 *
 * A soft triangle with two cut-out eyes. Everything is polar: a silhouette is 64 radii around its
 * centre, so any two shapes morph by interpolating radii. Eyes sit on an invisible sphere and are
 * projected from a gaze (yaw / pitch / roll), so they turn in 3D when Pip looks around.
 *
 * `Pip.sample(t)` returns SVG path data for one frame (body path, eye paths + matrices, dots).
 */

/* ------------------------------------------------------------------ types */
type Pt = { x: number; y: number };
type Sil = { radii: number[]; rot: number; cx: number; cy: number; sx: number; sy: number };
type Gaze = { yaw: number; pitch: number; roll: number };
type Eye = { w: number; h: number; tilt?: number; open: number };
type Face = { id: PipFace; gaze: Gaze; split: number; eyes: [Eye, Eye] };
type Dot = { x: number; y: number; r: number; opacity: number; d?: string; rot?: number; depth?: number };
type Notif = { x: number; y: number; r: number; notch: number };
type Pose = {
  sil: Sil;
  offX: number;
  offY: number;
  gaze: Gaze;
  split: number;
  eyes: [Eye, Eye];
  eyeAlpha: number;
  bodyAlpha: number;
  dots: Dot[];
  notif: Notif | null;
  dotsBehind: boolean;
};
type StateDef = {
  id: PipState;
  baseBody: boolean;
  baseFace: boolean;
  blinkIn: boolean;
  duration: number;
  minDuration?: number;
  morph: number;
  pose: (t: number) => Pose;
};
type Look = { yaw: number; pitch: number; mix: number; spin: number; wander: number };
type Offset = { x: number; y: number };

export type PipState =
  | 'idle'
  | 'thinking'
  | 'working'
  | 'tool'
  | 'wink'
  | 'wide'
  | 'alert'
  | 'notify'
  | 'exclaim'
  | 'sleep'
  | 'hatch'
  | 'burst';

/** Pip's body shapes; changing it morphs (the mascot is a triangle unless something says otherwise). */
export type PipShape = 'triangle' | 'squircle' | 'hexagon' | 'pebble';

export type PipFace =
  | 'neutral'
  | 'attentive'
  | 'surprised'
  | 'excited'
  | 'happy'
  | 'laughing'
  | 'angry'
  | 'sad'
  | 'scared'
  | 'suspicious'
  | 'confused'
  | 'curious'
  | 'proud'
  | 'shy'
  | 'unimpressed'
  | 'sleepy';

export type PipEye = { d: string; matrix: [number, number, number, number, number, number]; alpha: number };
export type PipFrame = {
  bodyPath: string;
  bodyAlpha: number;
  eyes: PipEye[];
  dots: Dot[];
  dotsBehind: boolean;
  notif: { x: number; y: number; r: number } | null;
  notch: { x: number; y: number; r: number } | null;
};

/* ------------------------------------------------------------------- util */
const TAU = 2 * Math.PI;
const clamp = (t: number, lo = 0, hi = 1) => (t < lo ? lo : t > hi ? hi : t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const r2 = (t: number) => Math.round(100 * t) / 100;
const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const easeOutQuint = (t: number) => 1 - (1 - t) ** 5;
const at = (arr: readonly number[], i: number, fallback = 0) => arr[i] ?? fallback;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    let t = Math.imul((s = (s + 0x6d2b79f5) >>> 0) ^ (s >>> 15), 1 | s);
    return (((t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}
function wave(t: number, period: number, phase = 0) {
  const r = (t / period) * TAU;
  return (
    0.55 * Math.sin(r + phase) +
    0.3 * Math.sin(2 * r + 1.7 * phase + 1.1) +
    0.15 * Math.sin(3 * r + 2.3 * phase + 2.4)
  );
}

/** Pip is drawn at this scale; the SVG viewBox is ±PIP_VIEW around the centre. */
export const PIP_SCALE = 100;
export const PIP_VIEW = 158;

/* --------------------------------------------------------------- geometry */
const N = 64;
const ANG = Array.from({ length: N }, (_, i) => (i / N) * TAU);
const COS = ANG.map(Math.cos);
const SIN = ANG.map(Math.sin);

const PRESETS = {
  egg: [
    0.8369, 0.8424, 0.8497, 0.8585, 0.8674, 0.8775, 0.8878, 0.8983, 0.9089, 0.9185, 0.9288, 0.9374, 0.9445,
    0.9504, 0.9543, 0.9559, 0.9555, 0.9519, 0.9466, 0.9389, 0.9302, 0.9193, 0.9085, 0.8969, 0.8852, 0.8734,
    0.8625, 0.8513, 0.8411, 0.8325, 0.8243, 0.8179, 0.8137, 0.8112, 0.8102, 0.8128, 0.8178, 0.8262, 0.8374,
    0.8518, 0.8702, 0.8922, 0.9169, 0.9446, 0.9741, 1.0023, 1.0267, 1.0433, 1.0481, 1.0393, 1.0216, 0.997,
    0.9697, 0.9418, 0.9169, 0.8949, 0.876, 0.8604, 0.849, 0.8394, 0.8337, 0.8314, 0.8305, 0.8326,
  ],
  hexagon: [
    0.921, 0.9282, 0.9441, 0.9706, 0.9984, 1.0059, 0.9896, 0.9562, 0.929, 0.9124, 0.9047, 0.9058, 0.9157,
    0.9349, 0.9642, 0.9873, 0.9882, 0.9665, 0.9336, 0.9105, 0.8968, 0.8918, 0.8955, 0.908, 0.9293, 0.9611,
    0.982, 0.9812, 0.959, 0.9282, 0.9089, 0.8978, 0.8964, 0.9026, 0.9189, 0.9439, 0.9778, 0.999, 0.9964,
    0.9713, 0.9439, 0.9274, 0.9196, 0.9206, 0.9308, 0.9502, 0.9799, 1.0121, 1.0226, 1.0071, 0.9752, 0.951,
    0.9366, 0.9316, 0.9351, 0.9485, 0.9711, 1.0026, 1.0213, 1.0155, 0.9863, 0.9547, 0.9347, 0.9232,
  ],
} as const;

function radiiFromPolygon(pts: Pt[], ex: number, ey: number): number[] {
  const out: number[] = Array(N).fill(0);
  const l = pts.length;
  for (let n = 0; n < N; n += 1) {
    const o = at(COS, n),
      h = at(SIN, n);
    let best = 0;
    for (let a = 0; a < l; a += 1) {
      const r = pts[a],
        s = pts[(a + 1) % l];
      if (!r || !s) continue;
      const dx = s.x - r.x,
        dy = s.y - r.y;
      const c = o * dy - h * dx;
      if (Math.abs(c) < 1e-9) continue;
      const y = r.x - ex,
        d = r.y - ey;
      const f = (y * dy - d * dx) / c,
        x = (y * h - d * o) / c;
      if (f > best && x >= 0 && x <= 1) best = f;
    }
    out[n] = best;
  }
  return out;
}

function lerpSil(t: Sil, i: Sil, a: number): Sil {
  const radii = Array.from({ length: N }, (_, r) => lerp(at(t.radii, r, 1), at(i.radii, r, 1), a));
  let d = i.rot - t.rot;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return {
    radii,
    rot: t.rot + d * a,
    cx: lerp(t.cx, i.cx, a),
    cy: lerp(t.cy, i.cy, a),
    sx: lerp(t.sx, i.sx, a),
    sy: lerp(t.sy, i.sy, a),
  };
}

function roundedRectPath(w: number, h: number) {
  const a = Math.max(w, 0.01) / 2,
    r = Math.max(h, 0.01) / 2,
    s = Math.min(a, r);
  const t = r2;
  return `M${t(-a)} ${t(-r + s)}A${t(s)} ${t(s)} 0 0 1 ${t(-a + s)} ${t(-r)}L${t(a - s)} ${t(-r)}A${t(s)} ${t(s)} 0 0 1 ${t(a)} ${t(-r + s)}L${t(a)} ${t(r - s)}A${t(s)} ${t(s)} 0 0 1 ${t(a - s)} ${t(r)}L${t(-a + s)} ${t(r)}A${t(s)} ${t(s)} 0 0 1 ${t(-a)} ${t(r - s)}Z`;
}

function circleSil(r: number, extra: Partial<Sil> = {}): Sil {
  return { radii: Array(N).fill(r), rot: 0, cx: 0, cy: 0, sx: 1, sy: 1, ...extra };
}

/** Closed Catmull-Rom curve through the points, as cubic Béziers. */
function smoothPath(pts: Pt[], k = 1 / 6) {
  const a = pts.length;
  const first = pts[0];
  if (a < 3 || !first) return '';
  const t = r2;
  let s = `M${t(first.x)} ${t(first.y)}`;
  for (let r = 0; r < a; r += 1) {
    const l = pts[(r - 1 + a) % a],
      n = pts[r],
      o = pts[(r + 1) % a],
      h = pts[(r + 2) % a];
    if (!l || !n || !o || !h) continue;
    s += `C${t(n.x + (o.x - l.x) * k)} ${t(n.y + (o.y - l.y) * k)} ${t(o.x - (h.x - n.x) * k)} ${t(o.y - (h.y - n.y) * k)} ${t(o.x)} ${t(o.y)}`;
  }
  return `${s}Z`;
}

/** Two circles joined by their tangents (a pill, an exclamation mark, a drop). */
function capsuleOutline(
  x1: number,
  y1: number,
  r1: number,
  x2: number,
  y2: number,
  rr2: number,
  n = 96,
): Pt[] {
  const o = x2 - x1,
    h = y2 - y1;
  const p = Math.hypot(o, h) || 1e-6;
  const u = Math.atan2(h, o);
  const c = Math.acos(Math.max(-1, Math.min(1, (r1 - rr2) / p)));
  const out: Pt[] = [];
  for (let r = 0; r <= n / 2; r += 1) {
    const s = u + c + ((TAU - 2 * c) * r) / (n / 2);
    out.push({ x: x1 + Math.cos(s) * r1, y: y1 + Math.sin(s) * r1 });
  }
  for (let t = 0; t <= n / 2; t += 1) {
    const e = u - c + (2 * c * t) / (n / 2);
    out.push({ x: x2 + Math.cos(e) * rr2, y: y2 + Math.sin(e) * rr2 });
  }
  return out;
}

function polyPath(pts: Pt[]) {
  if (pts.length < 3) return '';
  return `${pts.map((p, r) => `${r === 0 ? 'M' : 'L'}${r2(p.x)} ${r2(p.y)}`).join('')}Z`;
}

function sampleRadii(radii: number[], ang: number) {
  const a = radii.length;
  const r = ((((ang / TAU) % 1) + 1) % 1) * a;
  const s = Math.floor(r);
  return lerp(at(radii, s % a, 1), at(radii, (s + 1) % a, 1), r - s);
}

function roundedPolygonRadii(sides: number, R: number, corner: number, rotDeg = 0) {
  const s0 = (rotDeg * Math.PI) / 180;
  const verts: Pt[] = Array.from({ length: sides }, (_, l) => {
    const n = s0 + (l / sides) * TAU;
    return { x: Math.cos(n) * (R - corner), y: Math.sin(n) * (R - corner) };
  });
  const out: Pt[] = [];
  const seg = 10;
  const dir = (t: Pt, e: Pt) => {
    const i = e.x - t.x,
      a = e.y - t.y,
      m = Math.hypot(i, a) || 1;
    return Math.atan2(-i / m, a / m);
  };
  for (let n = 0; n < sides; n += 1) {
    const o = verts[(n - 1 + sides) % sides],
      h = verts[n],
      p = verts[(n + 1) % sides];
    if (!o || !h || !p) continue;
    const u = dir(o, h);
    let c = dir(h, p) - u;
    while (c > Math.PI) c -= TAU;
    while (c < -Math.PI) c += TAU;
    for (let t = 0; t <= seg; t += 1) {
      const e = u + (c * t) / seg;
      out.push({ x: h.x + Math.cos(e) * corner, y: h.y + Math.sin(e) * corner });
    }
  }
  return radiiFromPolygon(out, 0, 0);
}

function superellipse(p: number) {
  return ANG.map((_, l) => (Math.abs(at(COS, l)) ** p + Math.abs(at(SIN, l)) ** p) ** (-1 / p));
}

function normalize(t: number[], max = 1) {
  const m = Math.max(...t);
  return m <= 0 ? t : t.map((v) => (v * max) / m);
}

function silPoints(t: Sil, scale: number, out: Pt[] = []): Pt[] {
  const a = Math.cos(t.rot),
    l = Math.sin(t.rot);
  for (let n = 0; n < N; n += 1) {
    const o = at(t.radii, n, 1);
    const h = o * at(COS, n),
      p = o * at(SIN, n);
    const u = h * a - p * l,
      c = h * l + p * a;
    const y = out[n] ?? { x: 0, y: 0 };
    y.x = (u * t.sx + t.cx) * scale;
    y.y = (c * t.sy + t.cy) * scale;
    out[n] = y;
  }
  out.length = N;
  return out;
}

/** Pip's body: a triangle with generous rounded corners. */
const TRIANGLE = roundedPolygonRadii(3, 1.12, 0.34, -90);
/** Pip's resting body: 64 radii (Pip units, PIP_SCALE = 100), angle i/64 of a turn from +x, y down. */
export const PIP_TRIANGLE_RADII: readonly number[] = TRIANGLE;
const SQUIRCLE = normalize(superellipse(4.2), 1.15);
const HEXAGON = roundedPolygonRadii(6, 1.04, 0.26, 0);
const PEBBLE = normalize(
  ANG.map((t) => 1 + 0.075 * Math.cos(2 * t + 0.5) + 0.035 * Math.cos(3 * t + 2.1)),
  1.02,
);

/* ---------------------------------------------------------- face geometry */
const EYE_H = 0.412;
const SPLIT = 15.46;
const EYE_W = 0.186;
const BASE_GAZE: Gaze = { yaw: 28.49, pitch: 28.62, roll: -13 };
const eyeOpen = (t: number) => 0.06 + 0.94 * clamp(t);
const deg = (t: number) => (t * Math.PI) / 180;
type V3 = [number, number, number];
function rot2(t: V3, e: V3, i: number): [V3, V3] {
  const a = Math.cos(i),
    r = Math.sin(i);
  return [
    [t[0] * a + e[0] * r, t[1] * a + e[1] * r, t[2] * a + e[2] * r],
    [e[0] * a - t[0] * r, e[1] * a - t[1] * r, e[2] * a - t[2] * r],
  ];
}
type EyePos = { x: number; y: number; a: number; b: number; c: number; d: number; depth: number };
function eyePositions(gaze: Gaze, scale: number, split = SPLIT): [EyePos, EyePos] {
  let s: V3 = [0, 0, 1],
    l: V3 = [1, 0, 0],
    n: V3 = [0, 1, 0];
  [s, l] = rot2(s, l, deg(gaze.yaw));
  [n, s] = rot2(n, s, deg(gaze.pitch));
  [l, n] = rot2(l, n, deg(gaze.roll));
  const o = (t: number): EyePos => {
    const [p, h] = rot2(s, l, deg(split * t));
    return { x: p[0] * scale, y: p[1] * scale, a: h[0], b: h[1], c: n[0], d: n[1], depth: p[2] };
  };
  return [o(-1), o(1)];
}
const BLINKS = (() => {
  const r = rng(24301);
  const t: number[] = [];
  let e = 1.4;
  while (e < 900) {
    t.push(e);
    e += 1.9 + 2.7 * r();
    if (r() < 0.18) {
      t.push(e);
      e += 0.24;
    }
  }
  return t;
})();
function idleMotion(t: number, wander: number, blink: boolean) {
  let lid = 1;
  if (blink) {
    // blinks repeat every 900s of Pip-time
    const tt = t % 900;
    for (const e of BLINKS) {
      if (tt < e) break;
      const i = (tt - e) / 0.18;
      if (i >= 0 && i <= 1) {
        lid = i < 0.45 ? 1 - i / 0.45 : (i - 0.45) / 0.55;
        break;
      }
    }
  }
  return {
    dYaw: (5.5 * wave(t, 11.3, 0.4) + 1.6 * wave(t, 3.7, 2.1)) * wander,
    dPitch: (4.2 * wave(t, 9.1, 1.3) + 1.3 * wave(t, 4.3, 0.7)) * wander,
    dRoll: 2.2 * wave(t, 13.7, 3.2) * wander,
    lid,
    driftX: 0.006 * wave(t, 7.9, 1.9),
    driftY: 0.007 * wave(t, 5.3, 0.3),
    breath: 1 + 0.005 * Math.sin((t / 3.4) * TAU),
  };
}

/* ------------------------------------------------------------ expressions */
const eye = (w: number, h: number, tilt = 0, open = 1): Eye => ({ w, h, tilt, open });
const pair = (w: number, h: number, tilt = 0, open = 1): [Eye, Eye] => [
  eye(w, h, tilt, open),
  eye(w, h, -tilt, open),
];
const FACES: Face[] = [
  { id: 'neutral', gaze: { ...BASE_GAZE }, split: SPLIT, eyes: [eye(EYE_W, EYE_H), eye(EYE_W, EYE_H)] },
  { id: 'attentive', gaze: { yaw: 4, pitch: 5, roll: -4 }, split: 16, eyes: pair(0.21, 0.44) },
  { id: 'surprised', gaze: { yaw: 3, pitch: -3, roll: 0 }, split: 19, eyes: pair(0.45, 0.47) },
  { id: 'excited', gaze: { yaw: 6, pitch: -14, roll: 0 }, split: 19.5, eyes: pair(0.4, 0.56, -10) },
  { id: 'happy', gaze: { yaw: 5, pitch: 9, roll: 0 }, split: 17, eyes: pair(0.27, 0.17, 14) },
  { id: 'laughing', gaze: { yaw: 4, pitch: 14, roll: 0 }, split: 18, eyes: pair(0.34, 0.13, 20) },
  { id: 'angry', gaze: { yaw: 3, pitch: 7, roll: 0 }, split: 17, eyes: pair(0.34, 0.15, 30) },
  { id: 'sad', gaze: { yaw: 3, pitch: -13, roll: 0 }, split: 16, eyes: pair(0.22, 0.4, -28) },
  { id: 'scared', gaze: { yaw: 2, pitch: -20, roll: 0 }, split: 20.5, eyes: pair(0.4, 0.6) },
  {
    id: 'suspicious',
    gaze: { yaw: 12, pitch: 6, roll: -6 },
    split: 16,
    eyes: [eye(0.21, 0.4), eye(0.22, 0.15)],
  },
  {
    id: 'confused',
    gaze: { yaw: -14, pitch: 3, roll: 8 },
    split: 16.5,
    eyes: [eye(0.2, 0.44, -18), eye(0.28, 0.17, 14)],
  },
  {
    id: 'curious',
    gaze: { yaw: 16, pitch: -9, roll: -15 },
    split: 16.5,
    eyes: [eye(0.24, 0.46, -8), eye(0.2, 0.38, -8)],
  },
  { id: 'proud', gaze: { yaw: 5, pitch: 17, roll: 0 }, split: 17, eyes: pair(0.3, 0.15, 18) },
  { id: 'shy', gaze: { yaw: -19, pitch: -14, roll: -7 }, split: 14, eyes: pair(0.17, 0.3) },
  { id: 'unimpressed', gaze: { yaw: -22, pitch: 2, roll: 0 }, split: 16, eyes: pair(0.3, 0.12) },
  { id: 'sleepy', gaze: { yaw: 6, pitch: -9, roll: -3 }, split: 16, eyes: pair(0.2, 0.42, 0, 0.42) },
];
const FACE_MAP = new Map(FACES.map((f) => [f.id, f]));
const faceOf = (id: PipFace): Face => FACE_MAP.get(id) ?? (FACES[0] as Face);

const lerpEye = (t: Eye, e: Eye, a: number): Eye => ({
  w: lerp(t.w, e.w, a),
  h: lerp(t.h, e.h, a),
  tilt: lerp(t.tilt ?? 0, e.tilt ?? 0, a),
  open: lerp(t.open, e.open, a),
});
function lerpFace(t: Face, e: Face, a: number): Face {
  return {
    id: e.id,
    gaze: {
      yaw: lerp(t.gaze.yaw, e.gaze.yaw, a),
      pitch: lerp(t.gaze.pitch, e.gaze.pitch, a),
      roll: lerp(t.gaze.roll, e.gaze.roll, a),
    },
    split: lerp(t.split, e.split, a),
    eyes: [lerpEye(t.eyes[0], e.eyes[0], a), lerpEye(t.eyes[1], e.eyes[1], a)],
  };
}

/* ----------------------------------------------------------------- states */
const pairOpen = (w: number, h: number): [Eye, Eye] => [
  { w, h, open: 1 },
  { w, h, open: 1 },
];
function pose(t: Partial<Pose> = {}): Pose {
  return {
    sil: circleSil(1),
    offX: 0,
    offY: 0,
    gaze: { ...BASE_GAZE },
    split: SPLIT,
    eyes: pairOpen(EYE_W, EYE_H),
    eyeAlpha: 1,
    bodyAlpha: 1,
    dots: [],
    notif: null,
    dotsBehind: false,
    ...t,
  };
}
const presetSil = (radii: readonly number[]): Sil => ({
  radii: [...radii],
  rot: 0,
  cx: 0,
  cy: 0,
  sx: 1,
  sy: 1,
});

// thinking: three dots that pulse in turn
const THINK_R = 0.165,
  THINK_PULSE = 1.25,
  THINK_X = [-0.557, -0.013, 0.532] as const;
/** A smooth bell: each dot grows and shrinks with the same ease (never collapses), then rests. */
function thinkPulse(t: number, i: number) {
  const p = ((((t - 0.5 * i) / 1.5) % 1) + 1) % 1;
  const w = 0.66;
  return p < w ? 0.5 - 0.5 * Math.cos((p / w) * TAU) : 0;
}

// working: the body keeps morphing through shapes while the eyes scan, like reading
const SHAPE_RADII: Record<PipShape, number[]> = {
  triangle: TRIANGLE,
  squircle: SQUIRCLE,
  hexagon: HEXAGON,
  pebble: PEBBLE,
};

const WORK_SEQ = [TRIANGLE, SQUIRCLE, HEXAGON, PEBBLE, TRIANGLE];
const WORK_SEG = 1.1;
const WORK_MORPH = 0.5;
function workingSil(t: number): Sil {
  const total = WORK_SEG * (WORK_SEQ.length - 1);
  const tt = ((t % total) + total) % total;
  const k = Math.min(WORK_SEQ.length - 2, Math.floor(tt / WORK_SEG));
  const local = (tt - k * WORK_SEG) / WORK_SEG;
  const m = easeInOutCubic(clamp(local / WORK_MORPH));
  const a = WORK_SEQ[k] ?? TRIANGLE,
    b = WORK_SEQ[k + 1] ?? TRIANGLE;
  const squash = Math.sin(clamp(local / WORK_MORPH) * Math.PI);
  return {
    radii: a.map((v, n) => lerp(v, at(b, n, v), m)),
    rot: 0,
    cx: 0,
    cy: 0.02 * squash,
    sx: 1 + 0.05 * squash,
    sy: 1 - 0.06 * squash,
  };
}

// alert / exclaim: Pip becomes an exclamation mark
const EXCLAIM = radiiFromPolygon(capsuleOutline(0, -0.505, 0.132, 0, 0.13, 0.075), 0, -0.1875);
const ALERT = radiiFromPolygon(capsuleOutline(0, -0.2535, 0.1345, 0, 0.2535, 0.1345), 0, 0);
const ALERT_TAIL = polyPath(capsuleOutline(0, 0, 0.118, 0, 0.172, 0.012));

// notify: a badge pops on Pip's shoulder
const NOTIF_ANGLE = -42,
  NOTIF_DIST = 1.003,
  NOTIF_GAP = 0.054,
  NOTIF_POP = 1.14,
  NOTIF_R = 0.15;

// burst: Pip pops into a few dots and re-forms
const burstRand = rng(48879);
const BURST = Array.from({ length: 5 }, (_, i) => ({
  birth: 0.2 * i,
  angle: burstRand() * TAU,
  rho: 0.58 + 0.18 * burstRand(),
}));
function burstDots(t: number): Dot[] {
  const out: Dot[] = [];
  for (const r of BURST) {
    const s = t - r.birth;
    if (s < 0 || s > 0.62) continue;
    const l = r.rho * 0.75 ** (10 * s);
    const n = r.angle + (100 * s * Math.PI) / 180;
    out.push({
      x: Math.cos(n) * l,
      y: Math.sin(n) * l,
      r: 0.04 + 0.028 * clamp(s / 0.55),
      depth: clamp(1 - l / 0.8),
      opacity: clamp(s / 0.06) * clamp((0.62 - s) / 0.08),
    });
  }
  return out;
}

const STATES: StateDef[] = [
  {
    id: 'idle',
    baseBody: true,
    baseFace: true,
    blinkIn: false,
    duration: 2.4,
    morph: 0.45,
    pose: () => pose(),
  },
  {
    id: 'thinking',
    baseBody: false,
    baseFace: false,
    blinkIn: true,
    duration: 2.6,
    morph: 0.4,
    pose: (t) => {
      const i = thinkPulse(t, 1);
      const s = 0.3 + 0.7 * easeOutCubic(clamp(t / 0.3));
      return pose({
        sil: circleSil(THINK_R * (1 + (THINK_PULSE - 1) * i), { cx: THINK_X[1] }),
        eyeAlpha: 0,
        dots: ([0, 2] as const).map((k) => {
          const a = thinkPulse(t, k);
          return {
            x: THINK_X[k] * s,
            y: 0,
            r: THINK_R * (1 + (THINK_PULSE - 1) * a),
            opacity: 0.55 + 0.45 * a,
          };
        }),
      });
    },
  },
  {
    id: 'working',
    baseBody: false,
    baseFace: false,
    blinkIn: true,
    duration: 4.4,
    minDuration: 4.4,
    morph: 0.5,
    pose: (t) =>
      pose({
        sil: workingSil(t),
        gaze: { yaw: 14 * Math.sin(t * 1.7), pitch: 12 + 4 * Math.sin(t * 0.9), roll: -4 },
        split: 15.5,
        eyes: pairOpen(0.2, 0.36),
      }),
  },
  {
    id: 'tool',
    baseBody: false,
    baseFace: false,
    blinkIn: true,
    duration: 1.6,
    morph: 0.4,
    pose: () =>
      pose({
        sil: presetSil(PRESETS.hexagon),
        gaze: { yaw: 23.11, pitch: 24.42, roll: -13.3 },
        split: 13.37,
        eyes: pairOpen(0.177, 0.411),
      }),
  },
  {
    id: 'wink',
    baseBody: true,
    baseFace: false,
    blinkIn: true,
    duration: 1.6,
    morph: 0.3,
    pose: () =>
      pose({
        gaze: { yaw: -5.37, pitch: 4.55, roll: 6.7 },
        split: 16.25,
        eyes: [
          { w: 0.236, h: 0.464, open: 1 },
          { w: 0.447, h: 0.089, open: 1 },
        ],
      }),
  },
  {
    id: 'wide',
    baseBody: true,
    baseFace: false,
    blinkIn: true,
    duration: 1.8,
    morph: 0.55,
    pose: () =>
      pose({ gaze: { yaw: 6.92, pitch: -21.96, roll: 11.6 }, split: 18.43, eyes: pairOpen(0.356, 0.875) }),
  },
  {
    id: 'alert',
    duration: 2.4,
    minDuration: 2,
    morph: 0.45,
    baseFace: false,
    baseBody: false,
    blinkIn: false,
    pose: (t) => {
      const e = clamp(t / 1.5);
      const i = 0.82 * easeInOutCubic(e) - 0.087;
      const r = t > 1.6 ? clamp((t - 1.6) / 0.4) : 0;
      const s = i * (1 - r) + 0.1 * r;
      const n = 0.005 * Math.sin(2.5 * t * TAU);
      const p = (17.7 * Math.PI) / 180;
      return pose({
        sil: { radii: [...ALERT], rot: p, cx: s, cy: -0.325 - n, sx: 1, sy: 1 },
        eyeAlpha: 0,
        dots: [
          {
            x: s - 0.58 * Math.sin(p),
            y: -0.325 + 0.58 * Math.cos(p) + 2.8 * n,
            r: 0.118,
            d: ALERT_TAIL,
            rot: (180 * p) / Math.PI,
            opacity: 1,
          },
        ],
      });
    },
  },
  {
    id: 'notify',
    baseBody: true,
    baseFace: false,
    blinkIn: true,
    duration: 2.2,
    morph: 0.5,
    pose: (t) => {
      const i = clamp(t / 0.45);
      const r = 1 + (NOTIF_POP - 1) * Math.sin(i * Math.PI) * (1 - 0.35 * i);
      const n = NOTIF_R * (i < 1 ? r : 1);
      const o = (NOTIF_ANGLE * Math.PI) / 180;
      return pose({
        gaze: { yaw: -21.94, pitch: -5.82, roll: -12.2 },
        split: 18.89,
        eyes: pairOpen(0.505, 0.498),
        notif: { x: Math.cos(o) * NOTIF_DIST, y: Math.sin(o) * NOTIF_DIST, r: n, notch: n + NOTIF_GAP },
      });
    },
  },
  {
    id: 'exclaim',
    baseBody: false,
    baseFace: false,
    blinkIn: false,
    duration: 2,
    morph: 0.45,
    pose: () =>
      pose({
        sil: { radii: [...EXCLAIM], rot: 0, cx: 0, cy: -0.1875, sx: 1, sy: 1 },
        eyeAlpha: 0,
        dots: [{ x: -0.012, y: 0.526, r: 0.113, opacity: 1 }],
      }),
  },
  {
    id: 'sleep',
    baseBody: false,
    baseFace: false,
    blinkIn: false,
    duration: 2.4,
    morph: 0.5,
    pose: (t) =>
      pose({ sil: circleSil(0.1585, { cy: 0.11 + 0.19 * Math.sin(t * (TAU / 0.6)) }), eyeAlpha: 0 }),
  },
  {
    id: 'hatch',
    baseBody: false,
    baseFace: false,
    blinkIn: true,
    duration: 1.8,
    morph: 0.4,
    pose: () =>
      pose({
        sil: presetSil(PRESETS.egg),
        gaze: { yaw: 19.97, pitch: 26.01, roll: -17.1 },
        split: 11.07,
        eyes: pairOpen(0.164, 0.385),
      }),
  },
  {
    id: 'burst',
    duration: 2.6,
    minDuration: 2.4,
    morph: 0.4,
    baseFace: false,
    baseBody: false,
    blinkIn: false,
    pose: (t) => {
      const i = 1 - 0.834 * easeOutQuint(clamp(t / 0.7));
      const s = easeOutQuint(clamp((t - 1.7) / 0.7));
      return pose({
        sil: circleSil(i + (1 - i) * s),
        eyeAlpha: clamp((t - 1.85) / 0.4),
        dots: burstDots(t),
        dotsBehind: true,
      });
    },
  },
];
const STATE_MAP = new Map(STATES.map((s) => [s.id, s]));
const stateOf = (id: PipState): StateDef => STATE_MAP.get(id) ?? (STATES[0] as StateDef);

/** States that loop for as long as they are set (the rest play once and settle back to idle). */
export const PIP_LOOPING: ReadonlySet<PipState> = new Set(['idle', 'thinking', 'working', 'sleep']);
const MAX_MORPH = Math.max(...STATES.map((s) => s.morph));
/** How long a one-shot state should be held before going back to idle, in seconds. */
export function pipHoldDuration(id: PipState) {
  const s = stateOf(id);
  return Math.max(MAX_MORPH, s.minDuration ?? s.duration);
}
/** The frame each state is frozen at for a still (static) Pip. */
const FROZEN_AT: Record<PipState, number> = {
  idle: 1,
  thinking: 1.1,
  working: 0.8,
  tool: 0.8,
  wink: 0.8,
  wide: 0.8,
  alert: 0.75,
  notify: 0.9,
  exclaim: 0.8,
  sleep: 0.45,
  hatch: 0.8,
  burst: 0.45,
};
export const pipFrozenAt = (id: PipState) => FROZEN_AT[id];

/* ----------------------------------------- face offset: keep eyes inside */
function footprints(face: { gaze: Gaze; split: number; eyes: [Eye, Eye] }, sil: Sil, radii: number[]) {
  const out: {
    x: number;
    y: number;
    ax: number;
    ay: number;
    r: number;
    m: [number, number, number, number];
  }[] = [];
  const pos = eyePositions(face.gaze, 100, face.split);
  for (let a = 0; a < 2; a += 1) {
    const n = pos[a];
    const o = face.eyes[a];
    if (!n || !o || n.depth <= 0.02) continue;
    const h = ((o.tilt ?? 0) * Math.PI) / 180;
    const p = Math.cos(h),
      u = Math.sin(h);
    const c = n.a * p + n.c * u,
      y = n.b * p + n.d * u,
      d = -n.a * u + n.c * p,
      f = -n.b * u + n.d * p;
    const x = Math.max(100 * o.w, 0.01) / 2,
      M = Math.max(100 * o.h, 0.01) / 2;
    const m = Math.min(x, M),
      g = M > x,
      b = g ? M - m : x - m;
    const w = sampleRadii(radii, Math.atan2(n.y, n.x) - sil.rot);
    out.push({ x: n.x * w, y: n.y * w, ax: (g ? d : c) * b, ay: (g ? f : y) * b, r: m, m: [c, y, d, f] });
  }
  return out;
}
type Prints = ReturnType<typeof footprints>;
const PAD = 100 * Math.hypot(0.006, 0.007);
function margin(contour: Pt[], prints: Prints, ox: number, oy: number) {
  let best = Infinity;
  for (const n of prints) {
    const ex = n.x + ox,
      ey = n.y + oy;
    const x1 = ex - n.ax,
      y1 = ey - n.ay,
      x2 = ex + n.ax,
      y2 = ey + n.ay;
    const s = x2 - x1,
      l = y2 - y1,
      nn = s * s + l * l;
    let o = Infinity,
      hx = 0,
      hy = 0;
    for (const a of contour) {
      let t = nn > 0 ? ((a.x - x1) * s + (a.y - y1) * l) / nn : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const rx = x1 + t * s - a.x,
        ry = y1 + t * l - a.y,
        cc = rx * rx + ry * ry;
      if (cc < o) {
        o = cc;
        hx = rx;
        hy = ry;
      }
    }
    const d = Math.sqrt(o);
    const pu = d > 1e-9 ? hx / d : 0,
      pv = d > 1e-9 ? hy / d : 0;
    const [u, c, y, dd] = n.m;
    const f = n.r * Math.hypot(u * pu + c * pv, y * pu + dd * pv) + PAD;
    if (d - f < best) best = d - f;
  }
  return best;
}
type Sample = { prints: Prints; reference: Prints; contour: Pt[]; calContour: Pt[] };
function solveOffset(samples: Sample[]): Offset {
  const first = samples[0];
  if (!first) return { x: 0, y: 0 };
  const e = (x: number, y: number) =>
    samples.reduce((a, r) => Math.min(a, margin(r.contour, r.prints, x, y)), Infinity);
  let i = samples.reduce((a, s) => Math.min(a, margin(s.calContour, s.reference, 0, 0)), Infinity);
  let a = 0,
    r = 0;
  for (const t of first.prints) {
    a -= t.x / first.prints.length;
    r -= t.y / first.prints.length;
  }
  const l = Math.max(35, 1.25 * Math.hypot(a, r));
  i = Math.min(i, e(a, r));
  const n = e(0, 0);
  if (n >= i && n >= 0) return { x: 0, y: 0 };
  const o = Math.max(i, 0);
  let p = 0,
    u = 0,
    c = Infinity,
    y = 0,
    d = 0,
    f = n;
  for (let t = 0; t < 12; t += 1) {
    const ang = (t / 12) * TAU,
      ca = Math.cos(ang),
      sa = Math.sin(ang);
    if (e(ca * l, sa * l) < o) {
      for (const k of [0.3, 0.6, 1]) {
        const v = e(ca * l * k, sa * l * k);
        if (v > f) {
          f = v;
          y = ca * l * k;
          d = sa * l * k;
        }
      }
      continue;
    }
    let lo = 0,
      hi = l;
    for (let q = 0; q < 8; q += 1) {
      const mid = (lo + hi) / 2;
      if (e(ca * mid, sa * mid) >= o) hi = mid;
      else lo = mid;
    }
    if (hi < c) {
      c = hi;
      p = ca * hi;
      u = sa * hi;
    }
  }
  const x = c === Infinity ? y : p,
    M = c === Infinity ? d : u;
  return { x: +(x / 100).toFixed(6), y: +(M / 100).toFixed(6) };
}
const ZERO: Offset = { x: 0, y: 0 };
const offsetCache = new Map<string, Offset>();
/** Pip's body is fixed (the triangle), so offsets are cached per state + face, computed lazily. */
function faceOffset(stateId: PipState, faceId: PipFace | null): Offset {
  const st = stateOf(stateId);
  if (!st.baseBody) return ZERO;
  const key = `${stateId}|${st.baseFace ? (faceId ?? '') : ''}`;
  const hit = offsetCache.get(key);
  if (hit) return hit;
  const face = st.baseFace && faceId ? faceOf(faceId) : null;
  const sig = (p: Pose) =>
    JSON.stringify([p.gaze, p.split, p.eyes, p.sil.rot, p.sil.cx, p.sil.cy, p.sil.sx, p.sil.sy]);
  const times = sig(st.pose(0)) === sig(st.pose(st.duration)) ? [0] : [0, st.duration / 2, st.duration];
  const samples: Sample[] = [];
  for (const tt of times) {
    const a = st.pose(tt);
    const contour = silPoints({ ...a.sil, radii: TRIANGLE }, 100);
    const calContour = silPoints(a.sil, 100);
    const p = face
      ? { gaze: face.gaze, split: face.split, eyes: face.eyes }
      : { gaze: a.gaze, split: a.split, eyes: a.eyes };
    for (const dy of [-7.1, 7.1])
      for (const dp of [-5.5, 5.5]) {
        const v = { ...p, gaze: { yaw: p.gaze.yaw + dy, pitch: p.gaze.pitch + dp, roll: p.gaze.roll } };
        samples.push({
          prints: footprints(v, a.sil, TRIANGLE),
          reference: footprints(v, a.sil, a.sil.radii),
          contour: contour.map((q) => ({ ...q })),
          calContour: calContour.map((q) => ({ ...q })),
        });
      }
  }
  const out = solveOffset(samples);
  offsetCache.set(key, out);
  return out;
}

/* -------------------------------------------------------------------- Pip */
const NO_LOOK: Look = { yaw: 0, pitch: 0, mix: 0, spin: 0, wander: 1 };
const FACE_MORPH = 0.45;

function blendPose(t: Pose, e: Pose, i: number): Pose {
  const a = 1 - i;
  return {
    sil: lerpSil(t.sil, e.sil, i),
    offX: lerp(t.offX, e.offX, i),
    offY: lerp(t.offY, e.offY, i),
    gaze: {
      yaw: lerp(t.gaze.yaw, e.gaze.yaw, i),
      pitch: lerp(t.gaze.pitch, e.gaze.pitch, i),
      roll: lerp(t.gaze.roll, e.gaze.roll, i),
    },
    split: lerp(t.split, e.split, i),
    eyes: [lerpEye(t.eyes[0], e.eyes[0], i), lerpEye(t.eyes[1], e.eyes[1], i)],
    eyeAlpha: lerp(t.eyeAlpha, e.eyeAlpha, i),
    bodyAlpha: lerp(t.bodyAlpha, e.bodyAlpha, i),
    dots: [
      ...t.dots.map((d) => ({ ...d, opacity: d.opacity * a })),
      ...e.dots.map((d) => ({ ...d, opacity: d.opacity * i })),
    ],
    notif: i < 0.5 ? t.notif : e.notif,
    dotsBehind: i < 0.5 ? t.dotsBehind : e.dotsBehind,
  };
}

/**
 * One Pip. Holds its current state, face and gaze, and morphs smoothly whenever any of them change.
 * Time is in seconds and only needs to increase; drive it from a frame loop.
 */
export class Pip {
  private cur: PipState;
  private prev: PipState | null = null;
  private frozenStart: Pose | null = null;
  private tCur = 0;
  private tPrev = 0;
  private blinkAt = -10;
  private pts: Pt[] = [];
  private face: Face;
  private facePrev: Face | null = null;
  private faceStart = -10;
  private look: Look = NO_LOOK;
  private lookPrev: Look = NO_LOOK;
  private lookAt = -10;
  private lookMorph = 0.24;
  private shape: number[] = TRIANGLE;
  private shapePrev: number[] | null = null;
  private shapeStart = -10;
  /** The body's radii at the time being drawn (the shape, mid-morph or not). */
  private radiiNow: number[] = TRIANGLE;

  constructor(state: PipState = 'idle', face: PipFace = 'neutral') {
    this.cur = state;
    this.face = faceOf(face);
  }

  get state() {
    return this.cur;
  }

  setFace(id: PipFace, at: number) {
    if (id === this.face.id) return;
    this.facePrev = this.faceAt(at);
    this.face = faceOf(id);
    this.faceStart = at;
  }

  /** Morph the body into another shape (its resting shape; states that pose their own body still do). */
  setShape(id: PipShape, at: number) {
    const next = SHAPE_RADII[id];
    if (next === this.shape) return;
    this.shapePrev = this.shapeAt(at);
    this.shape = next;
    this.shapeStart = at;
  }

  private shapeAt(t: number): number[] {
    const a = this.shapePrev;
    if (!a) return this.shape;
    const r = (t - this.shapeStart) / FACE_MORPH;
    if (r >= 1) return this.shape;
    const k = easeOutQuint(clamp(r));
    return this.shape.map((v, i) => lerp(a[i] ?? v, v, k));
  }

  /** Look towards nx, ny in -1..1 (null: let the eyes wander on their own). */
  setGaze(target: { nx: number; ny: number } | null, at: number, morph = 0.35) {
    this.lookPrev = this.lookAtTime(at);
    this.look = target
      ? {
          yaw: 16 * clamp(target.nx, -1, 1),
          pitch: -13 * clamp(target.ny, -1, 1),
          mix: 1,
          spin: 0,
          wander: 0,
        }
      : NO_LOOK;
    this.lookAt = at;
    this.lookMorph = morph;
  }

  setState(id: PipState, at: number) {
    if (id === this.cur) return;
    const { morph } = stateOf(this.cur);
    const mid = this.prev !== null && at - this.tCur < morph;
    this.frozenStart = mid ? this.composed(at) : null;
    this.prev = this.cur;
    this.tPrev = this.tCur;
    this.cur = id;
    this.tCur = at;
    if (stateOf(id).blinkIn) this.blinkAt = at;
  }

  private faceAt(t: number): Face {
    const e = this.face,
      a = this.facePrev;
    if (!a) return e;
    const r = (t - this.faceStart) / FACE_MORPH;
    return r >= 1 ? e : lerpFace(a, e, easeOutQuint(clamp(r)));
  }

  private lookAtTime(t: number): Look {
    const r = (t - this.lookAt) / this.lookMorph;
    if (r >= 1) return this.look;
    const e = this.lookPrev,
      i = this.look,
      a = easeOutQuint(clamp(r));
    return {
      yaw: lerp(e.yaw, i.yaw, a),
      pitch: lerp(e.pitch, i.pitch, a),
      mix: lerp(e.mix, i.mix, a),
      spin: lerp(e.spin, i.spin, a),
      wander: lerp(e.wander, i.wander, a),
    };
  }

  private posed(st: StateDef, t: number, face: Face): Pose {
    let r = st.pose(t);
    if (st.baseBody) r = { ...r, sil: { ...r.sil, radii: this.radiiNow } };
    if (st.baseFace) r = { ...r, gaze: face.gaze, split: face.split, eyes: face.eyes };
    return r;
  }

  private offsetAtTime(t: number, stateId: PipState): Offset {
    const a = faceOffset(stateId, this.facePrev?.id ?? null);
    const b = faceOffset(stateId, this.face.id);
    const s = (t - this.faceStart) / FACE_MORPH;
    if (a === b || s >= 1) return b;
    const l = easeOutQuint(clamp(s));
    return { x: lerp(a.x, b.x, l), y: lerp(a.y, b.y, l) };
  }

  private origin(t: number, face: Face): Pose | null {
    if (this.frozenStart) return this.frozenStart;
    if (!this.prev) return null;
    return this.posed(stateOf(this.prev), Math.max(0, t - this.tPrev), face);
  }

  private composed(t: number): Pose {
    this.radiiNow = this.shapeAt(t);
    const st = stateOf(this.cur);
    const face = this.faceAt(t);
    const r = this.posed(st, Math.max(0, t - this.tCur), face);
    const s = t - this.tCur;
    if (s >= st.morph) return r;
    const o = this.origin(t, face);
    return o ? blendPose(o, r, easeOutQuint(clamp(s / st.morph))) : r;
  }

  /** One frame of Pip at time t (seconds), at PIP_SCALE units. */
  sample(t: number): PipFrame {
    this.radiiNow = this.shapeAt(t);
    const scale = PIP_SCALE;
    const st = stateOf(this.cur);
    const face = this.faceAt(t);
    let o = this.posed(st, Math.max(0, t - this.tCur), face);
    let h = this.offsetAtTime(t, this.cur);
    const p = t - this.tCur;
    const u = p < st.morph ? this.origin(t, face) : null;
    if (u) {
      const e = easeOutQuint(clamp(p / st.morph));
      o = blendPose(u, o, e);
      if (this.prev) {
        const a = this.offsetAtTime(t, this.prev);
        h = { x: lerp(a.x, h.x, e), y: lerp(a.y, h.y, e) };
      }
    }
    const eyesOn = o.eyeAlpha > 0.01;
    const look = this.lookAtTime(t);
    const f = idleMotion(t, eyesOn ? look.wander : 0, eyesOn);
    const gaze: Gaze = {
      yaw: lerp(o.gaze.yaw, look.yaw, look.mix) + f.dYaw - look.spin,
      pitch: lerp(o.gaze.pitch, look.pitch, look.mix) + f.dPitch,
      roll: o.gaze.roll + f.dRoll,
    };
    const g = clamp((t - this.blinkAt) / 0.2);
    const lid = Math.min(f.lid, g < 1 ? Math.abs(2 * g - 1) : 1);
    const O = o.offX + f.driftX,
      A = o.offY + f.driftY;
    const sil: Sil = { ...o.sil, cx: o.sil.cx + O, cy: o.sil.cy + A, sy: o.sil.sy * f.breath };
    const bodyPath = smoothPath(silPoints(sil, scale, this.pts));
    const R = (x: number, y: number) => sampleRadii(o.sil.radii, Math.atan2(y, x) - o.sil.rot);
    const eyes: PipEye[] = [];
    if (eyesOn) {
      const pos = eyePositions(gaze, scale, o.split);
      for (let e = 0; e < 2; e += 1) {
        const s = pos[e];
        const l = o.eyes[e];
        if (!s || !l || s.depth <= 0.02) continue;
        const n = R(s.x, s.y);
        const pa = ((l.tilt ?? 0) * Math.PI) / 180;
        const cu = Math.cos(pa),
          sn = Math.sin(pa);
        const a1 = s.a * cu + s.c * sn,
          b1 = s.b * cu + s.d * sn,
          c1 = -s.a * sn + s.c * cu,
          d1 = -s.b * sn + s.d * cu;
        const m = eyeOpen(Math.min(lid, l.open));
        eyes.push({
          d: roundedRectPath(l.w * scale, l.h * scale),
          matrix: [
            r2(a1),
            r2(b1 * m),
            r2(c1),
            r2(d1 * m),
            r2(s.x * n + (O + h.x) * scale),
            r2(s.y * n + (A + h.y) * scale),
          ],
          alpha: o.eyeAlpha * clamp(s.depth / 0.12),
        });
      }
    }
    const dots = o.dots
      .filter((d) => d.opacity > 0.01 && d.r > 5e-4)
      .map((d) => ({ ...d, x: (d.x + O) * scale, y: (d.y + A) * scale, r: d.r * scale }));
    const v = o.notif ? R(o.notif.x, o.notif.y) : 1;
    const nx = o.notif ? (o.notif.x * v + O) * scale : 0;
    const ny = o.notif ? (o.notif.y * v + A) * scale : 0;
    return {
      bodyPath,
      bodyAlpha: o.bodyAlpha,
      eyes,
      dots,
      dotsBehind: o.dotsBehind,
      notif: o.notif ? { x: nx, y: ny, r: o.notif.r * scale } : null,
      notch: o.notif ? { x: nx, y: ny, r: o.notif.notch * scale } : null,
    };
  }
}

/** Mix two #rrggbb colours. */
export function pipMixHex(a: string, b: string, t: number) {
  const p = (h: string) => {
    const e = Number.parseInt(h.slice(1), 16);
    return [(e >> 16) & 255, (e >> 8) & 255, 255 & e] as const;
  };
  const r = p(a),
    s = p(b);
  return `#${r
    .map((v, i) =>
      Math.round(v + (at(s, i) - v) * t)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}
