import { describe, expect, it } from 'vitest';
import { AgentOutput, MAX_FRAME_BYTES, MAX_MESSAGE_TEXT, MAX_TEXT_FIELD, createEvent } from '../src/index.js';

describe('agent.output text', () => {
  it('carries a long reply whole, far past the 8 KB tool-field cap', () => {
    const text = 'अ'.repeat(MAX_MESSAGE_TEXT);
    const event = createEvent('agent.output', { role: 'assistant', text }, { sessionId: 's1', deviceId: 'd1' });
    expect(MAX_MESSAGE_TEXT).toBeGreaterThan(MAX_TEXT_FIELD);
    expect(AgentOutput.safeParse(event).success).toBe(true);
    // Even three-byte characters at the cap fit in one frame.
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThan(MAX_FRAME_BYTES);
  });

  it('still refuses text past the cap', () => {
    const event = createEvent(
      'agent.output',
      { role: 'assistant', text: 'a'.repeat(MAX_MESSAGE_TEXT + 1) },
      { sessionId: 's1', deviceId: 'd1' },
    );
    expect(AgentOutput.safeParse(event).success).toBe(false);
  });
});
