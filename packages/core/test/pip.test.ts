import { describe, expect, it } from 'vitest';
import { Pip, PIP_LOOPING, pipFrozenAt, pipHoldDuration, type PipState } from '../src/pip.js';

const radiiOf = (path: string) => (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);

describe('Pip', () => {
  it('draws a body and two eyes at rest', () => {
    const frame = new Pip().sample(1);
    expect(frame.bodyPath.startsWith('M')).toBe(true);
    expect(frame.bodyPath.endsWith('Z')).toBe(true);
    expect(frame.eyes).toHaveLength(2);
    expect(frame.dots).toHaveLength(0);
  });

  it('is deterministic: the same state and time give the same frame', () => {
    const a = new Pip('idle', 'curious');
    const b = new Pip('idle', 'curious');
    expect(a.sample(2.5)).toEqual(b.sample(2.5));
  });

  it('melts into three dots while thinking, with no eyes', () => {
    const pip = new Pip();
    pip.setState('thinking', 0);
    const frame = pip.sample(2);
    expect(frame.eyes).toHaveLength(0);
    expect(frame.dots).toHaveLength(2); // the body is the middle dot
  });

  it('thinking dots grow and shrink smoothly (never collapse in one frame)', () => {
    const pip = new Pip();
    pip.setState('thinking', 0);
    let prev = pip.sample(1).dots.map((d) => d.r);
    let worst = 0;
    for (let t = 1 + 1 / 60; t < 6; t += 1 / 60) {
      const now = pip.sample(t).dots.map((d) => d.r);
      now.forEach((r, i) => (worst = Math.max(worst, Math.abs(r - (prev[i] ?? r)))));
      prev = now;
    }
    // A dot is ~16–21 units across; at 60fps no step should be more than a fraction of a unit.
    expect(worst).toBeLessThan(0.5);
  });

  it('keeps morphing its body while working', () => {
    const pip = new Pip();
    pip.setState('working', 0);
    expect(radiiOf(pip.sample(1.0).bodyPath)).not.toEqual(radiiOf(pip.sample(1.8).bodyPath));
    expect(pip.sample(1.0).eyes).toHaveLength(2);
  });

  it('becomes an exclamation mark when it needs you', () => {
    const pip = new Pip();
    pip.setState('alert', 0);
    const frame = pip.sample(1);
    expect(frame.eyes).toHaveLength(0);
    expect(frame.dots[0]?.d).toBeTruthy(); // the tail of the "!"
  });

  it('wears a notification badge with a notch cut around it', () => {
    const pip = new Pip();
    pip.setState('notify', 0);
    const frame = pip.sample(1);
    expect(frame.notif).not.toBeNull();
    expect(frame.notch!.r).toBeGreaterThan(frame.notif!.r);
  });

  it('only idle, thinking, working and sleep loop; one-shots have a hold time', () => {
    const all: PipState[] = [
      'idle',
      'thinking',
      'working',
      'tool',
      'wink',
      'wide',
      'alert',
      'notify',
      'exclaim',
      'sleep',
      'hatch',
      'burst',
    ];
    expect(all.filter((s) => PIP_LOOPING.has(s))).toEqual(['idle', 'thinking', 'working', 'sleep']);
    for (const s of all) {
      expect(pipHoldDuration(s)).toBeGreaterThan(0);
      expect(pipFrozenAt(s)).toBeGreaterThan(0);
    }
  });

  it('morphs between faces instead of switching in one frame', () => {
    const pip = new Pip('idle', 'neutral');
    const before = pip.sample(1).eyes[0]!.matrix;
    pip.setFace('happy', 1);
    const mid = pip.sample(1.05).eyes[0]!.matrix;
    const after = pip.sample(3).eyes[0]!.matrix;
    expect(mid).not.toEqual(before);
    expect(mid).not.toEqual(after);
  });

  it('morphs its body into another shape and settles there', () => {
    const pip = new Pip();
    const triangle = pip.sample(1).bodyPath;
    pip.setShape('hexagon', 1);
    const mid = pip.sample(1.1).bodyPath;
    const hexagon = pip.sample(2).bodyPath;
    expect(mid).not.toBe(triangle);
    expect(mid).not.toBe(hexagon);
    pip.setShape('triangle', 2);
    expect(radiiOf(pip.sample(3).bodyPath)).toHaveLength(radiiOf(triangle).length);
    expect(pip.sample(3).eyes).toHaveLength(2);
  });
});
