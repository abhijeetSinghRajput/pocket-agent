import { describe, expect, it } from 'vitest';
import { backoffMs } from '../src/realtime/bus.js';

describe('bus retry backoff', () => {
  it('grows exponentially, with jitter, and never passes its cap', () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const ceiling = Math.min(30_000, 500 * 2 ** Math.min(attempt, 16));
      for (let i = 0; i < 20; i++) {
        const d = backoffMs(attempt, 500, 30_000);
        expect(d).toBeGreaterThanOrEqual(ceiling / 2 - 1);
        expect(d).toBeLessThanOrEqual(ceiling + 1);
      }
    }
    expect(backoffMs(100, 500, 30_000)).toBeLessThanOrEqual(30_000);
  });
});
