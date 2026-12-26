import { describe, expect, it } from 'vitest';
import {
  guardianActionButtons,
  guardianActionError,
  guardianActionOpen,
  guardianActionStatusText,
  guardianActionWords,
} from '../src/guardian-actions.js';

describe('Guardian actions, as the app offers them', () => {
  it('keeps Stop and Stop All apart, and asks before restart, stop and stop all', () => {
    expect(guardianActionWords('stop').confirm?.body).toMatch(/keep running/);
    expect(guardianActionWords('stop-all').confirm?.body).toMatch(/every AI session running on this PC ends/);
    expect(guardianActionWords('stop-all').destructive).toBe(true);
    expect(guardianActionWords('restart').confirm).not.toBeNull();
    for (const type of ['status', 'start', 'repair-supervision', 'diagnostics'] as const)
      expect(guardianActionWords(type).confirm).toBeNull();
  });

  it('offers Start or Stop by what the Guardian wants the runtime to be', () => {
    expect(guardianActionButtons('running').map((a) => a.type)).toEqual([
      'status',
      'restart',
      'stop',
      'stop-all',
      'repair-supervision',
      'diagnostics',
    ]);
    expect(guardianActionButtons('stopped').map((a) => a.type)).toEqual([
      'status',
      'restart',
      'start',
      'stop-all',
      'repair-supervision',
      'diagnostics',
    ]);
    expect(guardianActionButtons(null).map((a) => a.type)).toContain('stop');
  });

  it('reads statuses and refusals in words', () => {
    expect(guardianActionStatusText('delivered')).toBe('Running on the PC');
    expect(guardianActionStatusText('expired')).toBe('Not picked up in time');
    expect(guardianActionOpen({ status: 'pending' })).toBe(true);
    expect(guardianActionOpen({ status: 'done' })).toBe(false);
    expect(guardianActionError('guardian_unreachable', 'x')).toMatch(/not reachable/);
    expect(guardianActionError('something_else', 'Request failed')).toBe('Request failed');
  });
});
