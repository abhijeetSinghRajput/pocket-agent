import { CLAUDE_CODE_CAPABILITIES } from '@pocket-agent/protocol';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportSdkMessage } from '../src/providers/claude-code/managed.js';
import { SessionRegistry, type SessionEventOut } from '../src/sessions/registry.js';

/** Reply drafts (M10): the reply as it is written goes out live, throttled, and never through the outbox. */
describe('reply drafts', () => {
  let queued: SessionEventOut[];
  let live: SessionEventOut[];
  let registry: SessionRegistry;
  const drafts = () => live.map((e) => (e.payload as { text: string }).text);

  beforeEach(() => {
    vi.useFakeTimers();
    queued = [];
    live = [];
    registry = new SessionRegistry(
      (e) => queued.push(e),
      (e) => live.push(e),
    );
    registry.announce(
      {
        externalSessionId: 's1',
        provider: 'claude-code',
        mode: 'managed',
        projectPath: 'C:/p',
        status: 'Running',
        capabilities: CLAUDE_CODE_CAPABILITIES.managed,
      },
      'managed',
    );
    queued = [];
  });
  afterEach(() => vi.useRealTimers());

  it('sends the newest text a few times a second, live only, with the session id', () => {
    registry.appendDraft('s1', 'Hel');
    registry.appendDraft('s1', 'lo');
    vi.advanceTimersByTime(0);
    expect(drafts()).toEqual(['Hello']);
    registry.appendDraft('s1', ' wor');
    registry.appendDraft('s1', 'ld');
    vi.advanceTimersByTime(100);
    expect(drafts()).toEqual(['Hello']); // throttled
    vi.advanceTimersByTime(60);
    expect(drafts()).toEqual(['Hello', 'Hello world']);
    expect(live[0]).toMatchObject({ eventType: 'agent.output.draft', sessionId: 's1' });
    expect(queued).toEqual([]); // nothing in the outbox
  });

  it('lets the final reply take the draft’s place without a clear', () => {
    registry.appendDraft('s1', 'Done.');
    vi.advanceTimersByTime(0);
    registry.appendDraft('s1', ' More'); // pending when the reply becomes final
    registry.event('s1', 'agent.output', { role: 'assistant', text: 'Done. More' });
    registry.setStatus('s1', 'WaitingForInput');
    vi.advanceTimersByTime(2000);
    expect(drafts()).toEqual(['Done.']);
    expect(queued.map((e) => e.eventType)).toEqual(['agent.output', 'agent.session.updated']);
  });

  it('tells the app to drop a draft when the turn stops without a final reply', () => {
    registry.appendDraft('s1', 'Half a sen');
    vi.advanceTimersByTime(0);
    registry.setStatus('s1', 'WaitingForInput'); // interrupted
    expect(drafts()).toEqual(['Half a sen', '']);
    // Nothing shown: nothing to drop.
    registry.setStatus('s1', 'Running');
    registry.setStatus('s1', 'Failed');
    expect(drafts()).toEqual(['Half a sen', '']);
  });

  it('streams Claude’s text deltas of the main agent only', () => {
    const tools = new Map<string, string>();
    const ev = (event: unknown, parent: string | null = null) =>
      reportSdkMessage(registry, 's1', tools, {
        type: 'stream_event',
        event,
        parent_tool_use_id: parent,
        uuid: 'u',
        session_id: 's1',
      } as unknown as SDKMessage);
    ev({ type: 'message_start', message: {} });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } });
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'it' } }, 'task-1');
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'now' } });
    vi.advanceTimersByTime(0);
    expect(drafts()).toEqual(['Checking now']);
  });

  it('sends nothing without a live sender', () => {
    const r = new SessionRegistry(() => undefined);
    r.appendDraft('s1', 'x');
    vi.advanceTimersByTime(1000);
    expect(live).toEqual([]);
  });
});
