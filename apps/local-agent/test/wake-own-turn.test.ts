import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { ClaudeHookHandler } from '../src/providers/claude-code/hooks.js';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { IdleWake } from '../src/providers/claude-code/wake.js';
import { SessionRegistry } from '../src/sessions/registry.js';

const asMsg = (m: unknown) => m as SDKMessage;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const cwd = 'C:\\work\\app';

/**
 * 2 Jan 2027, srmup chat: a message from the phone started a background task ("publish, then
 * confirm once it's live"). Its turn ended; three minutes later the task finished and Claude Code
 * ran a turn of its own (tools, a reply, a result, idle) with no message from the phone. The
 * server took that turn's tool events as "working", nothing ever said it ended, and the chat
 * showed "working" for good.
 */
function ownTurnSdk(stateEvents: boolean) {
  const gate: Array<() => void> = [];
  const fn: QueryFn = (args) =>
    Object.assign(
      (async function* (): AsyncGenerator<SDKMessage> {
        const prompts = (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
        const state = (s: string) =>
          stateEvents ? [asMsg({ type: 'system', subtype: 'session_state_changed', state: s })] : [];
        await prompts.next(); // "publish, and confirm once it's live"
        yield* state('running');
        yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'Building now.' }] } });
        yield asMsg({ type: 'result', subtype: 'success' });
        yield* state('idle');
        await new Promise<void>((r) => gate.push(r)); // the task finishes, nobody wrote anything
        yield asMsg({
          type: 'system',
          subtype: 'task_notification',
          tool_use_id: 'toolu_bg',
          status: 'completed',
        });
        yield* state('running');
        yield asMsg({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_check', name: 'Bash', input: { command: 'gh run view' } },
            ],
          },
        });
        yield asMsg({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_check', content: 'ok' }] },
        });
        yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'It is live.' }] } });
        yield asMsg({ type: 'result', subtype: 'success' });
        yield* state('idle');
        // Then the next message, if any.
        const next = await prompts.next();
        if (next.done) return;
        yield* state('running');
        yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
        yield asMsg({ type: 'result', subtype: 'success' });
        yield* state('idle');
        await prompts.next();
      })(),
      { setPermissionMode: async () => undefined, setModel: async () => undefined },
    ) as unknown as Query;
  return { fn, release: () => gate.shift()?.() };
}

function setup(fn: QueryFn, opts: { keepMs?: number; graceMs?: number } = {}) {
  const sent: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const registry = new SessionRegistry((e) => void sent.push(e as never));
  const acks: Array<{ id: string; status: string }> = [];
  const wake = new IdleWake(
    registry,
    fn,
    ((id: string, status: string) => acks.push({ id, status })) as never,
    () => undefined,
    Date.now,
    undefined,
    opts.keepMs,
    opts.graceMs,
  );
  new ClaudeHookHandler(registry).handle({
    session_id: 'obs',
    hook_event_name: 'SessionStart',
    cwd,
    source: 'startup',
  });
  /** Statuses the server was told, in order. */
  const told = () =>
    sent.filter((e) => e.eventType === 'agent.session.updated').map((e) => e.payload['status'] as string);
  const statuses = (id: string) => acks.filter((a) => a.id === id).map((a) => a.status);
  const item = (commandId: string, text: string) => ({ commandId, text, expiresAt: Date.now() + 60_000 });
  return { registry, wake, told, statuses, item };
}

describe('a woken session: a turn Claude Code runs on its own between messages', () => {
  for (const stateEvents of [true, false]) {
    it(`shows it working, then tells the server it is over${stateEvents ? '' : ' (no state events)'}`, async () => {
      const fake = ownTurnSdk(stateEvents);
      const h = setup(fake.fn);
      h.wake.run('obs', cwd, h.item('c1', 'publish, and confirm once it is live'));
      await tick();
      expect(h.statuses('c1')).toContain('Completed');
      expect(h.registry.get('obs')!.status).toBe('WaitingForInput');
      const before = h.told().length;
      fake.release(); // the background task's own turn
      await tick();
      // Working while it ran, and the end said after it (the server had set "working" from its tools).
      expect(h.told().slice(before)).toEqual(['Running', 'WaitingForInput']);
      expect(h.registry.get('obs')!.status).toBe('WaitingForInput');
      // The next message still runs in the same process.
      h.wake.run('obs', cwd, h.item('c2', 'one more change'));
      await tick();
      expect(h.statuses('c2')).toEqual(['Accepted', 'Executing', 'Completed']);
      h.wake.stopAll();
    });
  }
});

/**
 * A process that ends its input but never exits (the 8:23 PM message on 2 Jan was accepted, then
 * never run: it waited for the closed process to be gone).
 */
function neverExitsSdk() {
  let started = 0;
  const aborted: boolean[] = [];
  const fn: QueryFn = (args) => {
    const n = started++;
    const signal = (args.options.abortController as AbortController).signal;
    return Object.assign(
      (async function* (): AsyncGenerator<SDKMessage> {
        const prompts = (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
        for (;;) {
          const next = await prompts.next();
          if (next.done) break;
          yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: `reply ${n}` }] } });
          yield asMsg({ type: 'result', subtype: 'success' });
        }
        // Input closed, but the process hangs on until it is killed.
        await new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => {
            aborted[n] = true;
            reject(new Error('aborted'));
          }),
        );
      })(),
      { setPermissionMode: async () => undefined, setModel: async () => undefined },
    ) as unknown as Query;
  };
  return { fn, started: () => started, aborted };
}

describe('a woken process that is slow to exit after closing', () => {
  it('is stopped after a grace time, and a message sent meanwhile runs in a new process', async () => {
    const fake = neverExitsSdk();
    const h = setup(fake.fn, { keepMs: 30, graceMs: 60 });
    h.wake.run('obs', cwd, h.item('c1', 'first'));
    await tick();
    expect(h.statuses('c1')).toContain('Completed');
    await tick(50); // idle time over: closed, but the process is still there
    expect(h.wake.isRunning('obs')).toBe(true);
    h.wake.run('obs', cwd, h.item('c2', 'sent while it closes'));
    await tick(120);
    expect(fake.aborted[0]).toBe(true);
    expect(fake.started()).toBe(2);
    expect(h.statuses('c2')).toEqual(['Accepted', 'Executing', 'Completed']);
    h.wake.stopAll();
  });

  it('a process that exits normally is never stopped', async () => {
    const fake = ownTurnSdk(true);
    const h = setup(fake.fn, { keepMs: 30, graceMs: 60 });
    h.wake.run('obs', cwd, h.item('c1', 'first'));
    await tick();
    fake.release();
    await tick(150);
    expect(h.wake.isRunning('obs')).toBe(false);
    expect(h.statuses('c1')).toEqual(['Executing', 'Completed']);
  });
});
