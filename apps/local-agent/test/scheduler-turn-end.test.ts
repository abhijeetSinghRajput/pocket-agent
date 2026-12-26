import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { claudeWorkflowAdapter, isolatedOptions } from '../src/scheduler/adapters/claude.js';
import type { AgentRunRequest, AgentTurnEvidence } from '../src/scheduler/adapters/types.js';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const req = (): AgentRunRequest => ({
  runId: 'r1',
  stepId: 's1',
  projectPath: process.cwd(),
  prompt: 'Do it',
  systemPrompt: 'sys',
  mcpServers: [{ name: 'pa_workflow', command: 'node', args: ['bridge'] }],
  allowedServers: ['pa_workflow'],
});

const result = (subtype: string, input: number, output: number, cost: number) => ({
  type: 'result',
  subtype,
  is_error: subtype !== 'success',
  usage: { input_tokens: input, output_tokens: output },
  total_cost_usd: cost,
});

/**
 * A workflow step whose run holds two results (as the real Claude Code did on 26 Dec 2026): the
 * step's turn starts a background task and gets a result; the task finishes, Claude Code runs a
 * turn of its own, and the step's answer comes after a second result. "idle" comes once, at the end.
 */
function fakeQuery(stateEvents: boolean, lastSubtype = 'success') {
  const gate: Array<() => void> = [];
  const release = () => gate.shift()?.();
  const seen: Array<Record<string, unknown>> = [];
  const query = ((args: { prompt: AsyncIterable<SDKUserMessage>; options: Record<string, unknown> }) => {
    seen.push(args.options);
    const state = (s: string) =>
      stateEvents ? [{ type: 'system', subtype: 'session_state_changed', state: s }] : [];
    const gen = (async function* () {
      const prompts = args.prompt[Symbol.asyncIterator]();
      await prompts.next();
      yield* state('running');
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess',
        tools: ['mcp__pa_workflow__report_result'],
        mcp_servers: [{ name: 'pa_workflow' }],
      };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Started a task.' }] } };
      yield result('success', 10, 5, 0.01);
      await new Promise<void>((r) => gate.push(r)); // the task finishes: Claude Code's own turn
      yield { type: 'system', subtype: 'task_notification', tool_use_id: 'toolu_bg', status: 'completed' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'The answer.' }] } };
      yield result(lastSubtype, 7, 3, 0.03);
      yield* state('idle');
      await prompts.next(); // the run is closed
    })();
    return Object.assign(gen, { interrupt: async () => undefined });
  }) as never;
  return { query, seen, release };
}

describe('a workflow run ends when Claude Code is idle, not at its first result', () => {
  it('the step is done only after the answer that follows a background-task result', async () => {
    const f = fakeQuery(true);
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(req());
    let ev: AgentTurnEvidence | undefined;
    void h.done.then((e) => (ev = e));
    await tick();
    expect(ev).toBeUndefined(); // the first result is not the end of the run
    f.release();
    await tick();
    await h.close();
    expect(ev).toMatchObject({
      turnEnd: { ok: true },
      processDiedBeforeTurnEnd: false,
      finalText: 'Started a task.\nThe answer.',
      // Tokens add up over the run's results; the cost is Claude Code's running total.
      usage: { inputTokens: 17, outputTokens: 8, costUsd: 0.03 },
    });
  });

  it("the run's last result decides how it ended", async () => {
    const f = fakeQuery(true, 'error_during_execution');
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(req());
    await tick();
    f.release();
    const ev = await h.done;
    await h.close();
    expect(ev.turnEnd).toEqual({ ok: false, detail: 'error_during_execution' });
  });

  it('an older Claude Code without state events: each result still ends the turn (as before)', async () => {
    const f = fakeQuery(false);
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(req());
    const ev = await h.done;
    f.release();
    await h.close();
    expect(ev).toMatchObject({
      turnEnd: { ok: true },
      finalText: 'Started a task.',
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
    });
  });

  it('asks Claude Code for its state events', () => {
    const o = isolatedOptions(req(), new AbortController(), 'sid');
    expect(o.env['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS']).toBe('1');
    expect(o.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });
});
