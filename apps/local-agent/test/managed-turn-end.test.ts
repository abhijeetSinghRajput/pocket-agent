import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedSessions, type QueryFn } from '../src/providers/claude-code/managed.js';
import { SessionRegistry } from '../src/sessions/registry.js';

const asMsg = (m: unknown) => m as SDKMessage;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * Plays what the real Claude Code printed on 26 Dec 2026 (CLI with CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS):
 * a background task finishes, Claude Code starts a turn of its own for it, and the message sent
 * at that moment is answered in the same run, after a second result. "idle" comes once, at the end.
 */
function sdk(stateEvents: boolean) {
  const gate: Array<() => void> = [];
  const release = () => gate.shift()?.();
  const fn: QueryFn = (args) =>
    (async function* (): AsyncGenerator<SDKMessage> {
      const prompts = (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const state = (s: string) =>
        stateEvents ? [asMsg({ type: 'system', subtype: 'session_state_changed', state: s })] : [];
      await prompts.next(); // "start a background task"
      yield* state('running');
      yield asMsg({ type: 'system', subtype: 'init' });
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
      yield asMsg({ type: 'system', subtype: 'init' });
      await prompts.next(); // the user's next message, sent just then
      yield asMsg({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'The task finished.' }] },
      });
      yield asMsg({ type: 'result', subtype: 'success' });
      await new Promise<void>((r) => gate.push(r));
      yield asMsg({ type: 'system', subtype: 'init' });
      yield asMsg({ type: 'assistant', message: { content: [{ type: 'text', text: 'SECOND' }] } });
      yield asMsg({ type: 'result', subtype: 'success' });
      yield* state('idle');
      await new Promise<void>((r) => gate.push(r));
    })() as unknown as Query;
  return { fn, release };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(stateEvents: boolean) {
  const project = mkdtempSync(path.join(os.tmpdir(), 'pa-turn-end-'));
  dirs.push(project);
  const registry = new SessionRegistry(() => undefined);
  const acks: Array<{ id: string; status: string }> = [];
  const fake = sdk(stateEvents);
  const managed = new ManagedSessions(registry, fake.fn, () => undefined, ((id: string, status: string) =>
    acks.push({ id, status })) as never);
  const statuses = (id: string) => acks.filter((a) => a.id === id).map((a) => a.status);
  return { managed, registry, fake, statuses, project };
}

describe('a Claude Code turn ends when Claude Code is idle, not at its first result', () => {
  it('a message answered after a background task turn completes only once that answer is done', async () => {
    const h = setup(true);
    const id = await h.managed.start({
      projectPath: h.project,
      prompt: 'start a background task',
      commandId: 'c1',
    });
    await tick();
    expect(h.statuses('c1')).toContain('Completed');
    const exp = Date.now() + 60_000;
    h.managed.send(id, 'Reply SECOND', { commandId: 'c2', expiresAt: exp });
    h.fake.release(); // the task's own turn runs and ends with a result
    await tick();
    expect(h.statuses('c2')).not.toContain('Completed'); // the answer is still coming
    expect(h.registry.get(id)!.status).toBe('Running');
    h.fake.release(); // the answer, then idle
    await tick();
    expect(h.statuses('c2').filter((s) => s === 'Completed')).toHaveLength(1);
    expect(h.registry.get(id)!.status).toBe('WaitingForInput');
  });

  it('an older Claude Code without state events: each result still ends the turn (as before)', async () => {
    const h = setup(false);
    const id = await h.managed.start({
      projectPath: h.project,
      prompt: 'start a background task',
      commandId: 'c1',
    });
    await tick();
    expect(h.statuses('c1')).toContain('Completed');
    h.managed.send(id, 'Reply SECOND', { commandId: 'c2', expiresAt: Date.now() + 60_000 });
    h.fake.release();
    await tick();
    expect(h.statuses('c2')).toContain('Completed');
  });

  it('asks Claude Code for its state events', async () => {
    let env: Record<string, string | undefined> | undefined;
    const registry = new SessionRegistry(() => undefined);
    const project = mkdtempSync(path.join(os.tmpdir(), 'pa-turn-end-'));
    dirs.push(project);
    const managed = new ManagedSessions(registry, ((args: Parameters<QueryFn>[0]) => {
      env = args.options.env as Record<string, string | undefined>;
      return (async function* () {})() as unknown as Query;
    }) as QueryFn);
    await managed.start({ projectPath: project, prompt: 'hi' });
    await tick();
    expect(env?.['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS']).toBe('1');
  });
});

describe('a chat that ends with messages in it', () => {
  it('the running message is reported as cut short during its turn; a waiting one as never run', async () => {
    const project = mkdtempSync(path.join(os.tmpdir(), 'pa-turn-end-'));
    dirs.push(project);
    const acks: Array<{ id: string; status: string; error?: string }> = [];
    const managed = new ManagedSessions(
      new SessionRegistry(() => undefined),
      ((args: Parameters<QueryFn>[0]) =>
        (async function* (): AsyncGenerator<SDKMessage> {
          await (args.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next();
          yield asMsg({ type: 'system', subtype: 'init' });
          // The turn runs until the chat is stopped.
          await new Promise<void>((r) =>
            args.options.abortController?.signal.addEventListener('abort', () => r()),
          );
        })() as unknown as Query) as QueryFn,
      () => undefined,
      ((id: string, status: string, extra?: { error?: string }) =>
        acks.push({ id, status, ...(extra?.error ? { error: extra.error } : {}) })) as never,
    );
    const id = await managed.start({ projectPath: project, prompt: 'long', commandId: 'run' });
    await tick();
    managed.send(id, 'later', { commandId: 'wait', expiresAt: Date.now() + 60_000 });
    await managed.stop(id);
    await tick(50);
    const failed = (c: string) => acks.find((a) => a.id === c && a.status === 'Failed')?.error;
    expect(failed('run')).toMatch(/^session_\w+_during_turn$/);
    expect(failed('wait')).toMatch(/^session_[a-z]+$/);
  });
});
