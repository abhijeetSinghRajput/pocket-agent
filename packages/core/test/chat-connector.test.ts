import type { AgentEventDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { buildChat, chatMatches } from '../src/chat.js';

const ev = (eventType: string, payload: Record<string, unknown>, ms: number): AgentEventDto => ({
  id: `e${ms}`,
  sessionId: 's',
  eventType,
  payload,
  createdAt: new Date(1_800_000_000_000 + ms).toISOString(),
});

describe('connector requests in a chat', () => {
  const requested = ev(
    'agent.connector.requested',
    {
      requestId: 'r1',
      need: 'Google Calendar',
      reason: 'To read your meetings',
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
    1,
  );

  it('is one card, waiting until answered', () => {
    const items = buildChat([requested], [], { compact: true });
    expect(items).toEqual([
      expect.objectContaining({
        kind: 'connector',
        key: 'e1',
        requestId: 'r1',
        need: 'Google Calendar',
        reason: 'To read your meetings',
        outcome: null,
      }),
    ]);
    expect(chatMatches(items, 'calendar')).toEqual(['e1']);
  });

  it('the answer updates the same card (no row of its own)', () => {
    const items = buildChat(
      [
        requested,
        ev(
          'agent.connector.resolved',
          { requestId: 'r1', outcome: 'connected', integrationId: 'cal_b', live: true },
          2,
        ),
      ],
      [],
      { compact: true },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'connector',
      outcome: 'connected',
      integrationId: 'cal_b',
      live: true,
    });
  });

  it('ignores an answer without its request, and a malformed request', () => {
    const items = buildChat(
      [
        ev('agent.connector.resolved', { requestId: 'zz', outcome: 'declined' }, 1),
        ev('agent.connector.requested', { requestId: 'r2', need: '  ' }, 2),
      ],
      [],
      { compact: true },
    );
    expect(items).toEqual([]);
  });
});
