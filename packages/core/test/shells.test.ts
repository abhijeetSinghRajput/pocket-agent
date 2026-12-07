import { describe, expect, it } from 'vitest';
import { cleanTerminal, elapsed } from '../src/shells.js';

describe('cleanTerminal', () => {
  it('removes colours, cursor moves and titles', () => {
    expect(cleanTerminal('\x1b[32mok\x1b[0m done')).toBe('ok done');
    expect(cleanTerminal('\x1b]0;my title\x07hello')).toBe('hello');
    expect(cleanTerminal('a\x1b[2Kb\x1b[1Ac')).toBe('abc');
  });

  it('keeps Windows line ends as plain lines', () => {
    expect(cleanTerminal('one\r\ntwo\r\n')).toBe('one\ntwo\n');
  });

  it('shows the last state of a line redrawn with \\r (progress bars)', () => {
    expect(cleanTerminal('progress 10%\rprogress 50%\rprogress 100%\nnext')).toBe('progress 100%\nnext');
    expect(cleanTerminal('done\r')).toBe('done');
  });
});

describe('elapsed', () => {
  it('reads like a timer', () => {
    expect(elapsed(0)).toBe('0:00');
    expect(elapsed(42_000)).toBe('0:42');
    expect(elapsed(12 * 60_000 + 3000)).toBe('12:03');
    expect(elapsed(3600_000 + 32 * 60_000 + 10_000)).toBe('1:32:10');
    expect(elapsed(-5)).toBe('0:00');
  });
});
