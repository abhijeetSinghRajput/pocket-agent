import type { ApprovalDto, CommandDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { addApproval, applyCommandChange, withNewerCommandChanges } from '../src/live-cache.js';

const cmd = (id: string, status: CommandDto['status']): CommandDto => ({
  id,
  deviceId: 'd',
  sessionId: 's',
  commandType: 'instruction',
  text: 'hi',
  projectPath: null,
  attachments: [],
  status,
  error: null,
  createdAt: '2026-12-20T00:00:00.000Z',
  deliveredAt: null,
  completedAt: null,
  expiresAt: '2026-12-20T01:00:00.000Z',
});

describe('commands from live events', () => {
  it('applies a status change in place, keeping the text', () => {
    const r = applyCommandChange([cmd('a', 'Pending'), cmd('b', 'Pending')], {
      commandId: 'a',
      status: 'Completed',
      error: null,
      deliveredAt: '2026-12-20T00:00:01.000Z',
      completedAt: '2026-12-20T00:00:02.000Z',
    });
    expect(r.applied).toBe(true);
    expect(r.list![0]).toMatchObject({
      status: 'Completed',
      text: 'hi',
      completedAt: '2026-12-20T00:00:02.000Z',
    });
    expect(r.list![1]!.status).toBe('Pending');
  });

  it('asks for a fetch when the command is unknown or the server sent no details', () => {
    expect(
      applyCommandChange([cmd('a', 'Pending')], { commandId: 'x', status: 'Delivered', deliveredAt: null })
        .applied,
    ).toBe(false);
    expect(applyCommandChange([cmd('a', 'Pending')], { commandId: 'a', status: 'Delivered' }).applied).toBe(
      false,
    );
    expect(
      applyCommandChange(undefined, { commandId: 'a', status: 'Delivered', deliveredAt: null }).applied,
    ).toBe(false);
  });

  it('never moves a command back (a late event, or a fetch that started earlier)', () => {
    const late = applyCommandChange([cmd('a', 'Completed')], {
      commandId: 'a',
      status: 'Delivered',
      deliveredAt: null,
    });
    expect(late.applied).toBe(true);
    expect(late.list![0]!.status).toBe('Completed');
    const heard = new Map([
      ['a', { commandId: 'a', status: 'Failed' as const, error: 'x', deliveredAt: null, completedAt: null }],
    ]);
    expect(withNewerCommandChanges([cmd('a', 'Delivered')], heard)[0]).toMatchObject({
      status: 'Failed',
      error: 'x',
    });
    expect(withNewerCommandChanges([cmd('a', 'Completed')], heard)[0]!.status).toBe('Completed');
  });
});

describe('approvals from live events', () => {
  const ap = (id: string, createdAt: string) => ({ id, createdAt }) as ApprovalDto;
  it('adds a new one newest-first, once', () => {
    const list = [ap('old', '2026-12-20T00:00:00.000Z')];
    const added = addApproval(list, ap('new', '2026-12-20T00:01:00.000Z'))!;
    expect(added.map((a) => a.id)).toEqual(['new', 'old']);
    expect(addApproval(added, ap('new', '2026-12-20T00:01:00.000Z'))).toBe(added);
    expect(addApproval(undefined, ap('x', '2026-12-20T00:00:00.000Z'))).toBeUndefined();
  });
});
