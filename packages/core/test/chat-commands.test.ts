import type { CommandDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { isQueued, reconcileChatCommands, sameText, type ChatItem } from '../src/chat.js';
import { neverRan } from '../src/commands.js';

const at = (s: number) => new Date(Date.UTC(2026, 11, 14, 16, 6, s)).toISOString();
const command = (status: CommandDto['status'], text = 'Explain the shells chip'): CommandDto => ({
  id: '00000000-0000-4000-8000-0000000000c1',
  deviceId: '00000000-0000-4000-8000-0000000000d1',
  sessionId: '00000000-0000-4000-8000-0000000000e1',
  commandType: 'instruction',
  text,
  projectPath: null,
  model: null,
  permissionMode: null,
  effort: null,
  attachments: [],
  provider: null,
  status,
  error: null,
  createdAt: at(0),
  deliveredAt: null,
  completedAt: null,
  expiresAt: at(59),
});
const echo = (text = 'Explain the shells chip'): Extract<ChatItem, { kind: 'user' }> => ({
  kind: 'user',
  key: 'event-1',
  at: at(2),
  text,
});

describe('reconcileChatCommands', () => {
  it('treats a message the PC echoed as running, whatever status reached the list', () => {
    for (const status of ['Pending', 'Delivered', 'Accepted'] as const) {
      const user = echo();
      reconcileChatCommands([user], [command(status)]);
      expect(user.command?.status).toBe('Executing');
      // Not "Sending…", not held at the bottom with the messages Claude hasn't taken.
      expect(isQueued(user)).toBe(false);
    }
  });

  it('keeps the status of a message the PC finished or failed', () => {
    for (const status of ['Executing', 'Completed', 'Failed'] as const) {
      const user = echo();
      reconcileChatCommands([user], [command(status)]);
      expect(user.command?.status).toBe(status);
    }
  });

  it('keeps a message without an echo waiting', () => {
    const items = reconcileChatCommands([], [command('Delivered')]);
    expect(items).toHaveLength(1);
    expect(isQueued(items[0]!)).toBe(true);
  });

  it('a message the PC refused before it ran does not take the echo of its resend', () => {
    // 08:38: refused (the PC was still busy); 08:56: the same words sent again, run, and echoed.
    const refused = { ...command('Failed'), error: 'session_running' };
    const resent = {
      ...command('Completed'),
      id: '00000000-0000-4000-8000-0000000000c2',
      createdAt: at(18 * 60),
    };
    const user = { ...echo(), key: 'event-2', at: at(18 * 60 + 1) };
    const extra = reconcileChatCommands([user], [refused, resent]);
    expect(user.key).toBe(`cmd-${resent.id}`);
    expect(user.command?.status).toBe('Completed');
    // The refused one stays where it was sent, with its error.
    expect(extra).toHaveLength(1);
    expect(extra[0]).toMatchObject({ kind: 'user', at: at(0), command: { error: 'session_running' } });
  });

  it('a message that failed while running takes an echo only after the messages that ran', () => {
    const failed = { ...command('Failed'), error: 'agent_error' };
    const resent = {
      ...command('Completed'),
      id: '00000000-0000-4000-8000-0000000000c2',
      createdAt: at(18 * 60),
    };
    const user = { ...echo(), key: 'event-2', at: at(18 * 60 + 1) };
    const extra = reconcileChatCommands([user], [failed, resent]);
    expect(user.key).toBe(`cmd-${resent.id}`);
    expect(extra.map((i) => i.at)).toEqual([at(0)]);
    // With its own echo it still finds it.
    const own = echo();
    expect(reconcileChatCommands([own], [failed])).toHaveLength(0);
    expect(own.command?.error).toBe('agent_error');
  });

  it('an echo that names its command belongs to it, whatever its words or the commands before it', () => {
    const refused = { ...command('Failed'), error: 'session_running' };
    const resent = {
      ...command('Completed'),
      id: '00000000-0000-4000-8000-0000000000c2',
      createdAt: at(18 * 60),
    };
    // The PC's echo names the resend (PC agents from 3.16.2), with the words as the PC kept them.
    const user = { ...echo('Explain the sh…'), key: 'event-2', at: at(18 * 60 + 1), commandId: resent.id };
    const extra = reconcileChatCommands([user], [refused, resent]);
    expect(user.key).toBe(`cmd-${resent.id}`);
    expect(user.command?.status).toBe('Completed');
    expect(extra.map((i) => i.at)).toEqual([at(0)]);
    // A named echo is never taken by another command's words.
    const other = { ...echo(), key: 'event-3', at: at(2), commandId: '00000000-0000-4000-8000-0000000000c9' };
    expect(reconcileChatCommands([other], [command('Completed')])).toHaveLength(1);
    expect(other.command).toBeUndefined();
  });

  it('offers to send again only a message the PC never started on', () => {
    for (const error of [
      'session_running',
      'session_not_found',
      'provider_not_available',
      'model_not_available',
      'attachment_download_failed',
      'device_offline',
    ])
      expect(neverRan({ status: 'Failed', error })).toBe(true);
    expect(neverRan({ status: 'Expired', error: null })).toBe(true);
    // These may have run: running them again could do the work twice.
    for (const error of [
      'interrupted_by_restart',
      'outcome_unknown_after_restart',
      'session_ended_during_turn',
      'agent_error',
      null,
    ])
      expect(neverRan({ status: 'Failed', error }, '3.16.2')).toBe(false);
    expect(neverRan({ status: 'Completed', error: null })).toBe(false);
    // The chat ended: PCs before 3.16.2 said so for the running message too, so only a 3.16.2 PC's plain code is safe.
    for (const error of ['session_ended', 'session_stopped', 'session_completed', 'session_error']) {
      expect(neverRan({ status: 'Failed', error })).toBe(false);
      expect(neverRan({ status: 'Failed', error }, '3.16.1')).toBe(false);
      expect(neverRan({ status: 'Failed', error }, '3.16.2')).toBe(true);
    }
  });

  it('matches an echo the PC cut short', () => {
    expect(sameText('Explain the sh…', 'Explain the shells chip')).toBe(true);
    expect(sameText('Something else', 'Explain the shells chip')).toBe(false);
  });
});

describe('a sent message keeps waiting under the key of its bubble', () => {
  it('counts as queued under its out- key as under its cmd- key, but not as the echo', () => {
    const command = { id: 'c1', status: 'Accepted', createdAt: '2026-12-24T16:06:10.000Z' } as never;
    const base = { kind: 'user', at: '2026-12-24T16:06:10.000Z', text: 'Delete all', command } as const;
    expect(isQueued({ ...base, key: 'cmd-c1' })).toBe(true);
    expect(isQueued({ ...base, key: 'out-k1' })).toBe(true);
    expect(isQueued({ ...base, key: '7a0b6a2e-0d3b-4a5f-9a9d-1e2f3a4b5c6d' })).toBe(false);
  });
});
