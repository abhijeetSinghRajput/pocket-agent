import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { uuid7 } from '../src/db/uuid7.js';

describe('uuid7', () => {
  it('makes valid, unique ids that sort in the order they were made', () => {
    const before = Date.now();
    const ids = Array.from({ length: 20_000 }, uuid7);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    expect(z.uuidv7().safeParse(ids[0]).success).toBe(true);
    const ms = parseInt(ids[0]!.replace('-', '').slice(0, 12), 16);
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThan(before + 1000);
  });
});
