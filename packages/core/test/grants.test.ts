import type { AgentEventDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { grantTimeLeft, grantWhat, liveChatGrants } from '../src/grants.js';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const grant = (over: Record<string, unknown> = {}) => ({
  id: '0193a000-0000-7000-8000-000000000001',
  integration: 'gmail',
  name: 'Gmail',
  group: 'organise',
  used: 3,
  expiresAt: '2026-12-07T12:42:00Z',
  ...over,
});
const ev = (eventType: string, createdAt: string, payload: Record<string, unknown> = {}): AgentEventDto => ({
  id: `${eventType}-${createdAt}`,
  sessionId: 's',
  eventType,
  payload,
  createdAt,
});

describe('liveChatGrants', () => {
  it('uses the newest list and drops expired approvals', () => {
    const events = [
      ev('agent.grants.updated', '2026-12-07T11:50:00Z', { grants: [grant()] }),
      ev('agent.output', '2026-12-07T11:55:00Z'),
      ev('agent.grants.updated', '2026-12-07T11:58:00Z', {
        grants: [
          grant(),
          grant({ id: '0193a000-0000-7000-8000-000000000002', expiresAt: '2026-12-07T11:59:00Z' }),
        ],
      }),
    ];
    expect(liveChatGrants(events, NOW).map((g) => g.id)).toEqual(['0193a000-0000-7000-8000-000000000001']);
  });

  it('an empty newest list, an ended chat or a malformed list mean none', () => {
    expect(
      liveChatGrants(
        [
          ev('agent.grants.updated', '2026-12-07T11:50:00Z', { grants: [grant()] }),
          ev('agent.grants.updated', '2026-12-07T11:51:00Z', { grants: [] }),
        ],
        NOW,
      ),
    ).toEqual([]);
    expect(
      liveChatGrants(
        [
          ev('agent.grants.updated', '2026-12-07T11:50:00Z', { grants: [grant()] }),
          ev('agent.session.ended', '2026-12-07T11:51:00Z'),
        ],
        NOW,
      ),
    ).toEqual([]);
    expect(
      liveChatGrants([ev('agent.grants.updated', '2026-12-07T11:50:00Z', { grants: 'x' })], NOW),
    ).toEqual([]);
  });

  it('describes what an approval covers and how long it lasts', () => {
    expect(grantWhat({ group: 'trash', remaining: 7 })).toBe('Trash and spam: 7 left');
    expect(grantWhat({ group: 'tool:create_issue' })).toBe('create issue');
    expect(grantTimeLeft({ expiresAt: '2026-12-07T12:41:30Z' }, NOW)).toBe('42 min left');
  });
});
