import { describe, expect, it } from 'vitest';
import { commandError } from '../src/commands.js';

describe('restart outcomes (PC agents from 3.16.0)', () => {
  it('explains a turn cut off by a restart, instead of showing the raw code', () => {
    const text = commandError({ status: 'Failed', error: 'interrupted_by_restart' });
    expect(text).toMatch(/Pocket Agent restarted/);
    expect(text).toMatch(/not run again/);
    expect(text).not.toContain('interrupted_by_restart');
  });

  it('explains a command whose outcome a restart made unknown', () => {
    expect(commandError({ status: 'Failed', error: 'outcome_unknown_after_restart' })).toMatch(/unknown/);
  });
});
