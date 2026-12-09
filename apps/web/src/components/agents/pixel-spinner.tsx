'use client';

import { PIXEL_SPINNERS, rippleStrength, tileOpacity, type ExecutionPhase } from '@pocket-agent/core';
import { useEffect, useRef } from 'react';

export function PixelSpinner({ phase, size = 18 }: { phase: ExecutionPhase; size?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext('2d');
    if (!node || !ctx) return;
    const { color, duration, frames, shades } = PIXEL_SPINNERS[phase];
    const fill = phase === 'thinking' ? getComputedStyle(node).color : color;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const cell = node.width / 5;
    const draw = (progress: number) => {
      ctx.clearRect(0, 0, node.width, node.height);
      ctx.fillStyle = fill;
      for (let index = 0; index < 25; index++) {
        const x = index % 5;
        const y = Math.floor(index / 5);
        const height = frames ? 1 : rippleStrength(progress, Math.hypot(x - 2, y - 2));
        const tile = frames ? cell : (cell - 1) * (0.38 + 0.62 * height);
        ctx.globalAlpha = frames ? tileOpacity(frames, shades, progress, index) : 0.45 + 0.55 * height;
        ctx.fillRect(x * cell + (cell - tile) / 2, y * cell + (cell - tile) / 2, tile, tile);
      }
    };
    let frame = 0;
    let start = performance.now();
    const tick = (now: number) => {
      draw(((now - start) % duration) / duration);
      frame = requestAnimationFrame(tick);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      draw(0);
      if (!media.matches) {
        start = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    schedule();
    media.addEventListener('change', schedule);
    return () => {
      cancelAnimationFrame(frame);
      media.removeEventListener('change', schedule);
    };
  }, [phase, size]);
  return (
    <canvas
      ref={canvas}
      width={size * 2}
      height={size * 2}
      style={{ width: size, height: size }}
      className="shrink-0 text-primary"
      aria-hidden
    />
  );
}
