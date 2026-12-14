import { describe, expect, it } from 'vitest';
import { AgentToBackend, createEvent } from '../src/index.js';

describe('agent.connector.resolved: `when` is optional (PCs 3.12.x send only `live`)', () => {
  const resolved = (payload: object) =>
    AgentToBackend.safeParse(
      createEvent('agent.connector.resolved', payload, { deviceId: 'd', sessionId: 's' }),
    );

  it('a 3.12 PC’s event (no `when`) still parses', () => {
    expect(
      resolved({ requestId: 'r', outcome: 'connected', integrationId: 'cal_b', live: false }).success,
    ).toBe(true);
  });
  it('a 3.13 PC’s event carries `when`; anything else is refused', () => {
    expect(
      resolved({
        requestId: 'r',
        outcome: 'connected',
        integrationId: 'cal_b',
        live: false,
        when: 'next-message',
      }).success,
    ).toBe(true);
    expect(resolved({ requestId: 'r', outcome: 'connected', when: 'later' }).success).toBe(false);
  });
});
