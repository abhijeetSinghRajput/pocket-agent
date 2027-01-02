import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { ClaudeHookHandler } from '../src/providers/claude-code/hooks.js';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { IdleWake } from '../src/providers/claude-code/wake.js';
import { SessionRegistry } from '../src/sessions/registry.js';

const asMsg = (m: unknown) => m as SDKMessage;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * A woken editor session, playing what the real Claude Code printed on 26 Dec 2026 (see
 * managed-turn-end.test.ts): a background task finishes, Claude Code runs a turn of its own, and
 * the message sent at that moment is answered in the same run, after a second result.
 */
function sdk(stateEvents: boolean) {
  const gate: Array<() => void> = [];
  const release = () => gate.shift()?.();
  let env: Record<string, string | undefined> | undefined;
  const fn: QueryFn = (args) => {
    env = args.options.env as Record<string, string | undefined>;
    return Object.assign(
      (async function* (): AsyncGenerator<SDKMessage> {
        const prompts = (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
        const state = (s: string) =>
          stateEvents ? [asMsg({ type: 'system', subtype: 'session_state_changed', state: s })] : [];
        await prompts.next(); // "start a background task"
        yield* state('running');
        yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'STARTED' }] } });
        yield asMsg({ type: 'result', subtype: 'success' });
        yield* state('idle');
        await new Promise<void>((r) => gate.push(r)); // the task finishes
        yield asMsg({
          type: 'system',
          subtype: 'task_notification',
          tool_use_id: 'toolu_bg',
          status: 'completed',
        });
        yield* state('running');
        await prompts.next(); // the user's next message, sent just then
        yield asMsg({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'The task finished.' }] },
        });
        yield asMsg({ type: 'result', subtype: 'success' });
        await new Promise<void>((r) => gate.push(r));
        yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'SECOND' }] } });
        yield asMsg({ type: 'result', subtype: 'success' });
        yield* state('idle');
        await new Promise<void>((r) => gate.push(r));
      })(),
      { setPermissionMode: async () => undefined, setModel: async () => undefined },
    ) as unknown as Query;
  };
  return { fn, release, env: () => env };
}

function setup(stateEvents: boolean) {
  const registry = new SessionRegistry(() => undefined);
  const acks: Array<{ id: string; status: string }> = [];
  const fake = sdk(stateEvents);
  const wake = new IdleWake(registry, fake.fn, ((id: string, status: string) =>
    acks.push({ id, status })) as never);
  const turnEnds: string[] = [];
  wake.onTurnEnd = (id) => void turnEnds.push(id);
  // A VS Code session with hooks, idle.
  new ClaudeHookHandler(registry).handle({
    session_id: 'obs',
    hook_event_name: 'SessionStart',
    cwd: 'C:\\work\\app',
    source: 'startup',
  });
  const statuses = (id: string) => acks.filter((a) => a.id === id).map((a) => a.status);
  const item = (commandId: string, text: string) => ({ commandId, text, expiresAt: Date.now() + 60_000 });
  return { registry, wake, fake, statuses, item, turnEnds };
}

describe('a woken session: a turn ends when Claude Code is idle, not at its first result', () => {
  it('a message answered after a background task turn completes only once that answer is done', async () => {
    const h = setup(true);
    h.wake.run('obs', 'C:\\work\\app', h.item('c1', 'start a background task'));
    await tick();
    expect(h.statuses('c1')).toContain('Completed');
    h.wake.run('obs', 'C:\\work\\app', h.item('c2', 'Reply SECOND'));
    h.fake.release(); // the task's own turn runs and ends with a result
    await tick();
    expect(h.statuses('c2')).toContain('Executing');
    expect(h.statuses('c2')).not.toContain('Completed'); // the answer is still coming
    expect(h.registry.get('obs')!.status).toBe('Running');
    h.fake.release(); // the answer, then idle
    await tick();
    expect(h.statuses('c2').filter((s) => s === 'Completed')).toHaveLength(1);
    expect(h.registry.get('obs')!.status).toBe('WaitingForInput');
    expect(h.turnEnds).toHaveLength(2);
    // The catch-up for the PC has the real answer, not the task's.
    expect(h.wake.catchUp('obs')).toContain('You replied: SECOND');
    h.wake.stopAll();
  });

  it('an older Claude Code without state events: each result still ends the turn (as before)', async () => {
    const h = setup(false);
    h.wake.run('obs', 'C:\\work\\app', h.item('c1', 'start a background task'));
    await tick();
    expect(h.statuses('c1')).toContain('Completed');
    h.wake.run('obs', 'C:\\work\\app', h.item('c2', 'Reply SECOND'));
    h.fake.release();
    await tick();
    expect(h.statuses('c2')).toContain('Completed');
    h.wake.stopAll();
  });

  it('asks Claude Code for its state events', async () => {
    const h = setup(true);
    h.wake.run('obs', 'C:\\work\\app', h.item('c1', 'hi'));
    await tick();
    expect(h.fake.env()?.['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS']).toBe('1');
    expect(h.fake.env()?.['POCKET_AGENT_MANAGED_SESSION']).toBe('1');
    h.wake.stopAll();
  });
});
