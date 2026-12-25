import { describe, expect, it } from 'vitest';
import { oneProcessPerSession, type DiscoveredSession } from '../src/providers/claude-code/discovery.js';

const p = (pid: number, sessionId: string, extra: Partial<DiscoveredSession> = {}): DiscoveredSession =>
  ({ pid, sessionId, cwd: 'C:\p', ...extra }) as DiscoveredSession;

describe('one process stands for a session', () => {
  it("prefers the editor's named process, else the oldest, and keeps other sessions", () => {
    const out = oneProcessPerSession([
      p(300, 'a', { kind: 'sdk' }),
      p(100, 'a', { kind: 'interactive', name: 'Latest code fetch' }),
      p(200, 'a'),
      p(50, 'b'),
    ]);
    expect(out.map((d) => [d.sessionId, d.pid])).toEqual([
      ['a', 100],
      ['b', 50],
    ]);
    expect(oneProcessPerSession([p(9, 'c'), p(4, 'c')]).map((d) => d.pid)).toEqual([4]);
  });
});
