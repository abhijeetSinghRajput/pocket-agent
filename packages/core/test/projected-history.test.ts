import type { AgentEventDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { projectedChatItems, type ProjectedHistory } from '../src/projected-history.js';

const sid = '00000000-0000-4000-8000-000000000000';
const ev = (id: string, eventType: string, payload: Record<string, unknown>, s: number): AgentEventDto => ({
  id,
  sessionId: sid,
  eventType,
  payload,
  createdAt: new Date(Date.UTC(2026, 11, 9, 10, 0, s)).toISOString(),
});
const page = (events: AgentEventDto[]): ProjectedHistory => ({
  status: 'ready',
  revision: 'r',
  messages: [],
  turns: [],
  timeline: events.map((event) => ({ kind: 'event' as const, id: event.id, event })),
  context: [],
  nextCursor: null,
  oldestCursor: null,
});

const requested = ev(
  '00000000-0000-4000-8000-000000000001',
  'agent.permission.requested',
  { requestId: 'r1', toolName: 'Bash', input: '{"command":"ls"}', awaitingRemote: true },
  1,
);
const resolved = ev(
  '00000000-0000-4000-8000-000000000002',
  'agent.permission.resolved',
  { requestId: 'r1', outcome: 'remote', decision: 'allow' },
  2,
);

describe('projectedChatItems', () => {
  it('shows the answer on the permission card only, not as a second pill', () => {
    const items = projectedChatItems(sid, page([requested, resolved]), []);
    expect(items.map((i) => i.kind)).toEqual(['permission']);
    expect(items[0]).toMatchObject({ decision: 'allow' });
  });

  it('keeps the answer as a notice when its request is not on the page', () => {
    const items = projectedChatItems(sid, page([resolved]), []);
    expect(items).toMatchObject([{ kind: 'notice', text: 'Allowed' }]);
  });
});
