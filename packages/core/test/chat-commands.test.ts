import type { CommandDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { isQueued, reconcileChatCommands, sameText, type ChatItem } from '../src/chat.js';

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

  it('matches an echo the PC cut short', () => {
    expect(sameText('Explain the sh…', 'Explain the shells chip')).toBe(true);
    expect(sameText('Something else', 'Explain the shells chip')).toBe(false);
  });
});
