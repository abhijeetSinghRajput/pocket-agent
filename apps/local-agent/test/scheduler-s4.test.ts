import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import {
  claudeAuthDecision,
  claudeWorkflowAdapter,
  isolatedOptions,
  isolationProblems,
} from '../src/scheduler/adapters/claude.js';
import type { AgentAdapter, AgentRunRequest, AgentTurnEvidence } from '../src/scheduler/adapters/types.js';
import { WorkflowRunner, type RunContext, type RunnerDeps } from '../src/scheduler/runner.js';
import { WorkflowStore } from '../src/scheduler/store.js';
import { approved, definition } from './fixtures/workflows.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'pa-s4-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('S4: Claude sign-in (D1)', () => {
  // Owner direction 2026-12-18 (replaces D1): scheduled steps use Claude Code's own existing sign-in, whatever it is.
  it('uses any existing sign-in: subscription, API key, cloud provider or gateway', () => {
    const d = (a: AccountInfo | undefined) => claudeAuthDecision(a);
    expect(d({ apiProvider: 'firstParty', subscriptionType: 'Claude Max', email: 'x' })).toMatchObject({
      allowed: true,
      method: 'subscription',
    });
    expect(d({ apiProvider: 'firstParty', tokenSource: 'claude.ai' })).toMatchObject({ allowed: true });
    expect(d({ apiProvider: 'firstParty' })).toMatchObject({ allowed: false });
    expect(d({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' })).toMatchObject({
      allowed: true,
      method: 'apiKey',
    });
    expect(d({ apiProvider: 'firstParty', apiKeySource: 'apiKeyHelper' })).toMatchObject({ allowed: true });
    expect(d({ apiProvider: 'bedrock' })).toMatchObject({ allowed: true, method: 'bedrock' });
    expect(d({ apiProvider: 'vertex' })).toMatchObject({ allowed: true });
    expect(d({ apiProvider: 'gateway' })).toMatchObject({ allowed: true });
    expect(d(undefined)).toMatchObject({ allowed: false });
  });
});

const req = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  runId: 'r1',
  stepId: 's1',
  projectPath: process.cwd(),
  prompt: 'Do it',
  systemPrompt: 'sys',
  mcpServers: [{ name: 'pa_workflow', command: 'node', args: ['bridge'] }],
  allowedServers: ['pa_workflow'],
  ...over,
});

/** A fake SDK `query()`: emits the given messages for each user turn. */
function fakeQuery(script: {
  account?: AccountInfo;
  init?: { tools: string[]; mcp_servers: Array<{ name: string }> };
  turns: Array<Array<Record<string, unknown>> | 'crash'>;
}) {
  const seen: Array<Record<string, unknown>> = [];
  const query = ((args: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    seen.push(args.options);
    const turns = [...script.turns];
    const gen = (async function* () {
      let first = true;
      for await (const _msg of args.prompt) {
        void _msg;
        if (first && script.init)
          yield { type: 'system', subtype: 'init', session_id: 'sess', ...script.init };
        first = false;
        const t = turns.shift();
        if (!t) return;
        if (t === 'crash') throw new Error('process exited');
        for (const m of t) yield m;
      }
    })();
    return Object.assign(gen, {
      accountInfo: async () => script.account ?? {},
      supportedModels: async () => [{ value: 'claude-opus-5-5' }],
      interrupt: async () => undefined,
    });
  }) as never;
  return { query, seen };
}
const okResult = (text: string) => [
  { type: 'assistant', message: { content: [{ type: 'text', text }] } },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.01,
  },
];

describe('S4: Claude adapter', () => {
  it('starts an isolated session and reports the turn', async () => {
    const f = fakeQuery({
      init: { tools: ['mcp__pa_workflow__report_result'], mcp_servers: [{ name: 'pa_workflow' }] },
      turns: [okResult('done')],
    });
    const a = claudeWorkflowAdapter({ query: f.query, log: () => undefined });
    const h = a.run(req());
    const ev = await h.done;
    await h.close();
    expect(ev).toMatchObject({
      turnEnd: { ok: true },
      finalText: 'done',
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
    });
    const o = f.seen[0]!;
    expect(o).toMatchObject({ settingSources: [], strictMcpConfig: true, tools: [], persistSession: false });
    expect(Object.keys(o['mcpServers'] as object)).toEqual(['pa_workflow']);
    expect((o['env'] as Record<string, string>)['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });

  it('fails with isolation_violation when anything else is visible', async () => {
    const f = fakeQuery({
      init: {
        tools: ['Bash', 'mcp__pa_workflow__report_result'],
        mcp_servers: [{ name: 'pa_workflow' }, { name: 'github' }],
      },
      turns: [okResult('x')],
    });
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(req());
    const ev = await h.done;
    await h.close();
    expect(ev.failure).toMatchObject({ code: 'isolation_violation' });
    expect(
      isolationProblems({ tools: ['Bash'], mcp_servers: [{ name: 'github' }] }, ['pa_workflow']),
    ).toEqual(['Bash', 'server:github']);
  });

  it('a process that dies before the turn ends is a crash, not a success', async () => {
    const f = fakeQuery({ init: { tools: [], mcp_servers: [] }, turns: ['crash'] });
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(req());
    const ev = await h.done;
    await h.close();
    expect(ev).toMatchObject({ processDiedBeforeTurnEnd: true });
    expect(ev.turnEnd).toBeUndefined();
  });

  it('only this run’s Pocket Agent tools pass its own permission check', async () => {
    const o = isolatedOptions(req(), new AbortController(), 'sid');
    expect(await o.canUseTool('mcp__pa_workflow__report_result', {})).toMatchObject({ behavior: 'allow' });
    expect(await o.canUseTool('Bash', {})).toMatchObject({ behavior: 'deny' });
    expect(await o.canUseTool('mcp__github__create_issue', {})).toMatchObject({ behavior: 'deny' });
  });

  it('probe: a subscription sign-in runs scheduled steps (no extra key)', async () => {
    const sub = claudeWorkflowAdapter({
      query: fakeQuery({ account: { apiProvider: 'firstParty', subscriptionType: 'Claude Max' }, turns: [] })
        .query,
      log: () => undefined,
    });
    expect(await sub.probe()).toMatchObject({
      installed: true,
      unattendedOk: true,
      authMethod: 'subscription',
    });
    const key = claudeWorkflowAdapter({
      query: fakeQuery({
        account: { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' },
        turns: [],
      }).query,
      log: () => undefined,
    });
    expect(await key.probe()).toMatchObject({
      unattendedOk: true,
      authMethod: 'apiKey',
      models: ['claude-opus-5-5'],
    });
  });
});

// ───────────── The runner with an agent step (outcome rules end to end) ─────────────

function runnerWith(adapter: AgentAdapter, over: Partial<RunnerDeps> = {}) {
  const store = new WorkflowStore(home);
  let ctx!: RunContext;
  const deps: RunnerDeps = {
    store,
    pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
    allowedPath: async () => true,
    callTool: async () => ({ ok: true, output: {} }),
    askUser: async () => 'allow',
    notify: () => undefined,
    progress: () => undefined,
    adapters: new Map([['claude-code', adapter]]),
    runServers: async (c) => {
      ctx = c;
      return { servers: [], release: () => undefined };
    },
    log: () => undefined,
    ...over,
  };
  return { store, runner: new WorkflowRunner(deps), ctx: () => ctx };
}
const agentDef = (withSchema: boolean) =>
  definition({
    steps: [
      {
        kind: 'agent',
        id: 'work',
        prompt: 'Summarise',
        ...(withSchema
          ? { outputSchema: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } } }
          : {}),
      },
    ],
    policy: {
      paths: [home],
      tools: [{ tool: 'pa_workspace.read', decision: 'allow' }],
      commands: [],
      onAskTimeout: 'deny',
      askTimeoutMin: 10,
    },
    retry: { maxAttempts: 2, backoffMin: 1, retryOn: ['agent_crashed'] },
  });

function scriptedAdapter(
  turns: Array<(ctx: () => RunContext) => AgentTurnEvidence>,
  probe: Partial<Awaited<ReturnType<AgentAdapter['probe']>>> = {},
) {
  let ctxFn: () => RunContext = () => {
    throw new Error('no ctx');
  };
  const runs: number[] = [];
  const a: AgentAdapter = {
    id: 'claude-code',
    probe: async () => ({
      installed: true,
      signedIn: 'yes',
      unattendedOk: true,
      authMethod: 'apiKey',
      ...probe,
    }),
    // Agents without a readable version are re-checked on every run (fail closed without one).
    revalidate: async () => ({ ok: true }),
    run: () => {
      runs.push(1);
      const next = () => Promise.resolve(turns.shift()!(ctxFn));
      return { done: next(), followUp: next, cancel: () => undefined, close: async () => undefined };
    },
  };
  return { a, runs, bind: (f: () => RunContext) => (ctxFn = f) };
}

describe('S4: agent steps in a run', () => {
  it('succeeds only with a turn end and a valid result; one repair turn for a missing result', async () => {
    const s = scriptedAdapter([
      () => ({ turnEnd: { ok: true }, processDiedBeforeTurnEnd: false, finalText: 'forgot' }),
      (ctx) => {
        expect(ctx().reportResult({ n: 'x' })).toMatchObject({ ok: false });
        expect(ctx().reportResult({ n: 3 })).toEqual({ ok: true });
        return { turnEnd: { ok: true }, processDiedBeforeTurnEnd: false, finalText: 'ok' };
      },
    ]);
    const h = runnerWith(s.a);
    s.bind(h.ctx);
    const wf = await approved(h.store, agentDef(true));
    const r = await h.runner.run(wf.workflowId, { kind: 'manual' });
    expect(r.status).toBe('succeeded');
    const steps = await h.store.steps(r.runId);
    expect(steps[0]).toMatchObject({ status: 'succeeded', output: { n: 3 } });
    expect(h.ctx().agentId).toBe('claude-code');
  });

  it('a result without a turn end is not success; no result after the repair is no_result', async () => {
    const s = scriptedAdapter([
      (ctx) => {
        ctx().reportResult({ n: 1 });
        return { processDiedBeforeTurnEnd: true, finalText: '' };
      },
    ]);
    const h = runnerWith(s.a);
    s.bind(h.ctx);
    const wf = await approved(h.store, agentDef(true));
    expect(await h.runner.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'failed',
      failureCode: 'agent_crashed',
      retryable: true,
    });

    const s2 = scriptedAdapter([
      () => ({ turnEnd: { ok: true }, processDiedBeforeTurnEnd: false, finalText: 'a' }),
      () => ({ turnEnd: { ok: true }, processDiedBeforeTurnEnd: false, finalText: 'b' }),
    ]);
    const h2 = runnerWith(s2.a);
    s2.bind(h2.ctx);
    const wf2 = await approved(h2.store, agentDef(true));
    expect(await h2.runner.run(wf2.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'failed',
      failureCode: 'no_result',
    });
  });

  it('a crash after a change is not retried automatically', async () => {
    const s = scriptedAdapter([
      (ctx) => {
        ctx().recordCall({ tool: 'pa_workspace.write', mutating: true, decision: 'allow', ran: true });
        return { processDiedBeforeTurnEnd: true, finalText: '' };
      },
    ]);
    const h = runnerWith(s.a);
    s.bind(h.ctx);
    const wf = await approved(h.store, agentDef(false));
    const r = await h.runner.run(wf.workflowId, { kind: 'manual' });
    expect(r).toMatchObject({ status: 'failed', failureCode: 'agent_crashed', retryable: false });
    const notes = (await h.store.readJournal(r.runId)).filter((e) => e.kind === 'note');
    expect(notes[0]!.data).toMatchObject({ failureCode: 'unsafe_retry' });
  });

  it('a subscription sign-in blocks the run before any agent starts (no fallback to another agent)', async () => {
    const s = scriptedAdapter([], {
      unattendedOk: false,
      reason: 'auth_method_unsupported',
      authMethod: 'subscription',
    });
    const h = runnerWith(s.a);
    const wf = await approved(h.store, agentDef(false));
    expect(await h.runner.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'auth_method_unsupported',
    });
    expect(s.runs).toHaveLength(0);
  });

  it('signed out is auth_expired, a missing model is model_unavailable, an unverified agent is blocked', async () => {
    const out = scriptedAdapter([], { signedIn: 'no' });
    const h = runnerWith(out.a);
    const wf = await approved(h.store, agentDef(false));
    expect(await h.runner.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'auth_expired',
    });

    const m = scriptedAdapter([], { models: ['claude-sonnet-5-5'] });
    const h2 = runnerWith(m.a);
    const wf2 = await approved(h2.store, {
      ...agentDef(false),
      agent: { id: 'claude-code', model: 'claude-opus-5-5', continuity: 'fresh' },
    });
    expect(await h2.runner.run(wf2.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'model_unavailable',
    });

    const { unsupportedAdapter } = await import('../src/scheduler/adapters/types.js');
    const h3 = runnerWith(unsupportedAdapter('claude-code', 'not verified'));
    const wf3 = await approved(h3.store, agentDef(false));
    expect(await h3.runner.run(wf3.workflowId, { kind: 'manual' })).toMatchObject({ status: 'blocked' });
  });
});

describe('S7: opt-in resume', () => {
  it('resumes only when asked, and a failed resume is session_lost (never a silent fresh session)', async () => {
    const fresh = isolatedOptions(req(), new AbortController(), 'sid') as Record<string, unknown>;
    expect(fresh).toMatchObject({ sessionId: 'sid', persistSession: false });
    expect(fresh['resume']).toBeUndefined();
    const res = isolatedOptions(
      req({ resumeSessionId: 'old', persistSession: true }),
      new AbortController(),
      'sid',
    ) as Record<string, unknown>;
    expect(res).toMatchObject({ resume: 'old', persistSession: true });
    expect(res['sessionId']).toBeUndefined();

    const f = fakeQuery({ init: { tools: [], mcp_servers: [] }, turns: [okResult('x')] });
    const h = claudeWorkflowAdapter({ query: f.query, log: () => undefined }).run(
      req({ resumeSessionId: 'old' }),
    );
    const ev = await h.done;
    await h.close();
    expect(ev.failure).toMatchObject({ code: 'session_lost' });
  });

  it('the runner passes the last session of the step on the next run', async () => {
    const seen: Array<string | undefined> = [];
    const a: AgentAdapter = {
      id: 'claude-code',
      probe: async () => ({ installed: true, signedIn: 'yes', unattendedOk: true }),
      revalidate: async () => ({ ok: true }),
      run: (r) => {
        seen.push(r.resumeSessionId);
        const ev = {
          turnEnd: { ok: true as const },
          processDiedBeforeTurnEnd: false,
          finalText: 'ok',
          sessionId: 'sess-1',
        };
        return {
          done: Promise.resolve(ev),
          followUp: () => Promise.resolve(ev),
          cancel: () => undefined,
          close: async () => undefined,
        };
      },
    };
    const h = runnerWith(a);
    const wf = await approved(h.store, {
      ...agentDef(false),
      agent: { id: 'claude-code', continuity: 'resume' },
    });
    await h.runner.run(wf.workflowId, { kind: 'manual' });
    await h.runner.run(wf.workflowId, { kind: 'manual' });
    expect(seen).toEqual([undefined, 'sess-1']);
  });
});

describe('S7: agent version change → isolation re-check', () => {
  function versioned(version: { v: string }, check: { ok: boolean; detail?: string } | null) {
    let revalidations = 0;
    let runs = 0;
    const a: AgentAdapter = {
      id: 'claude-code',
      probe: async () => ({ installed: true, signedIn: 'yes', unattendedOk: true, version: version.v }),
      run: () => {
        runs++;
        const ev = { turnEnd: { ok: true as const }, processDiedBeforeTurnEnd: false, finalText: 'ok' };
        return {
          done: Promise.resolve(ev),
          followUp: () => Promise.resolve(ev),
          cancel: () => undefined,
          close: async () => undefined,
        };
      },
      ...(check
        ? {
            revalidate: async () => {
              revalidations++;
              return check;
            },
          }
        : {}),
    };
    return { a, counts: () => ({ revalidations, runs }) };
  }

  it('re-checks once per new version, notes the change, and keeps running when it passes', async () => {
    const version = { v: '2.1.300' };
    const notes: string[] = [];
    const s = versioned(version, { ok: true });
    const h = runnerWith(s.a, { notify: (_c, title, body) => notes.push(`${title}: ${body}`) });
    const wf = await approved(h.store, agentDef(false));
    expect((await h.runner.run(wf.workflowId, { kind: 'manual' })).status).toBe('succeeded');
    expect((await h.runner.run(wf.workflowId, { kind: 'manual' })).status).toBe('succeeded');
    expect(s.counts().revalidations).toBe(1); // first sight of 2.1.300 only
    expect(notes).toHaveLength(0); // nothing changed yet
    version.v = '2.1.319';
    const r = await h.runner.run(wf.workflowId, { kind: 'manual' });
    expect(r.status).toBe('succeeded');
    expect(s.counts().revalidations).toBe(2);
    expect(notes[0]).toMatch(/2\.1\.300 → 2\.1\.319\. Isolation re-check passed/);
    const note = (await h.store.readJournal(r.runId)).find((e) => e.kind === 'note');
    expect(note!.data).toMatchObject({
      failureCode: 'agent_version_changed',
      from: '2.1.300',
      to: '2.1.319',
      isolation: 'passed',
    });
    expect(await h.store.agentValidation('claude-code')).toMatchObject({
      version: '2.1.319',
      ok: true,
      previous: '2.1.300',
    });
  });

  it('blocks every run of that version when the re-check fails, before the agent starts', async () => {
    const version = { v: '1.0.0' };
    const s = versioned(version, { ok: true });
    const h = runnerWith(s.a);
    const wf = await approved(h.store, agentDef(false));
    await h.runner.run(wf.workflowId, { kind: 'manual' });
    const bad = versioned({ v: '1.1.0' }, { ok: false, detail: 'Visible with isolation on: github' });
    const h2 = new WorkflowRunner({
      ...(h.runner as unknown as { deps: RunnerDeps }).deps,
      adapters: new Map([['claude-code', bad.a]]),
    });
    expect(await h2.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'isolation_violation',
    });
    expect(await h2.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'isolation_violation',
    });
    expect(bad.counts()).toEqual({ revalidations: 1, runs: 0 });
  });

  it('an agent that cannot be re-checked is blocked after a version change (fail closed)', async () => {
    const s = versioned({ v: '3.0.0' }, null);
    const h = runnerWith(s.a);
    const wf = await approved(h.store, agentDef(false));
    expect(await h.runner.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'isolation_violation',
    });
    expect(s.counts().runs).toBe(0);
  });

  it('Claude: the re-check fails when any MCP server shows up under isolation, and the probe reports the version', async () => {
    const mk = (servers: Array<{ name: string }>) =>
      claudeWorkflowAdapter({
        query: (() =>
          Object.assign((async function* () {})(), {
            mcpServerStatus: async () => servers,
            accountInfo: async () => ({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }),
            supportedModels: async () => [],
            initializationResult: async () => ({ claude_code_version: '2.1.319' }),
          })) as never,
        log: () => undefined,
      });
    expect(await mk([]).revalidate!()).toEqual({ ok: true });
    expect(await mk([{ name: 'claude.ai Gmail' }]).revalidate!()).toMatchObject({
      ok: false,
      detail: expect.stringContaining('claude.ai Gmail'),
    });
    expect((await mk([]).probe()).version).toBe('2.1.319');
  });
});
