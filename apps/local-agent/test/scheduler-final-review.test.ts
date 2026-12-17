import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, type BackendToAgent, type RunPolicy } from '@pocket-agent/protocol';
import type { AgentAdapter } from '../src/scheduler/adapters/types.js';
import { checkDraft } from '../src/scheduler/drafts.js';
import { WorkflowsFeature } from '../src/scheduler/feature.js';
import { WorkflowRunner, type RunContext, type RunnerDeps } from '../src/scheduler/runner.js';
import { callWorkspace, policyIntegrations, type RunEntry } from '../src/scheduler/run-tools.js';
import { WorkflowStore } from '../src/scheduler/store.js';
import { approved, definition } from './fixtures/workflows.js';

/** Fixes from the final review (docs/workflow-scheduler-test-status.md). */

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'pa-final-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function feature(over: Partial<ConstructorParameters<typeof WorkflowsFeature>[0]> = {}) {
  const sent: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const f = new WorkflowsFeature({
    home,
    log: () => undefined,
    send: (fr) => (sent.push(fr as never), true),
    sendReliable: (fr) => sent.push(fr as never),
    pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
    allowedPath: async () => true,
    integrationIds: async () => ['gmail'],
    callTool: async () => ({ ok: true, output: {} }),
    runServers: async () => ({ servers: [], release: () => undefined }),
    adapters: new Map(),
    agentVersion: '3.14.0',
    ...over,
  });
  return { f, sent };
}
const ctx = () => ({
  runId: '11111111-1111-4111-8111-111111111111',
  workflowId: '22222222-2222-4222-8222-222222222222',
});
const answer = (
  f: WorkflowsFeature,
  sent: Array<{ eventType: string; payload: Record<string, unknown> }>,
  decision: 'allow' | 'deny',
) => {
  const ask = sent.filter((s) => s.eventType === 'workflow.ask').at(-1)!;
  return f.handle(
    createEvent('workflow.ask.decision', {
      requestId: ask.payload['requestId'] as string,
      decision,
      decidedBy: 'u1',
    }) as BackendToAgent,
  );
};

describe('final review fixes: run approvals', () => {
  it('a run can ask more than 3 questions one after another (the cap counts only waiting ones)', async () => {
    const { f, sent } = feature();
    for (let i = 0; i < 5; i++) {
      const p = f.askUser(ctx(), { kind: 'step', message: `Q${i}`, timeoutMs: 5_000, title: 'W' });
      await new Promise((r) => setTimeout(r, 5));
      await answer(f, sent, 'allow');
      expect(await p).toBe('allow');
    }
    expect(sent.filter((s) => s.eventType === 'workflow.ask')).toHaveLength(5);
  });

  it('cancel or a timeout of the run stops a waiting question and closes it on the phone', async () => {
    const { f, sent } = feature();
    const ctl = new AbortController();
    const p = f.askUser(ctx(), { kind: 'step', message: 'Q', timeoutMs: 60_000, title: 'W' }, ctl.signal);
    await new Promise((r) => setTimeout(r, 5));
    ctl.abort(new Error('cancelled'));
    expect(await p).toBe('deny');
    expect(sent.at(-1)).toMatchObject({ eventType: 'workflow.ask.closed', payload: { reason: 'cancelled' } });
  });

  it('on connect, tells the cloud which questions still wait; a preview goes with the ask only', async () => {
    const { f, sent } = feature();
    const preview = {
      integration: 'gmail',
      integrationName: 'Gmail',
      tool: 'send_message',
      action: 'send an email',
      sensitive: true,
      kind: 'tool' as const,
      fields: [{ label: 'To', value: 'boss@example.com' }],
    };
    const p = f.askUser(ctx(), {
      kind: 'tool',
      tool: 'pa_gmail.send_message',
      message: 'Allow?',
      timeoutMs: 60_000,
      title: 'W',
      preview,
    });
    await new Promise((r) => setTimeout(r, 5));
    const ask = sent.find((s) => s.eventType === 'workflow.ask')!;
    expect(ask.payload['preview']).toEqual(preview);
    await f.handle(createEvent('workflow.sync.state', { ackedSeq: 0 }) as BackendToAgent);
    expect(sent.at(-1)).toMatchObject({
      eventType: 'workflow.asks.live',
      payload: { requestIds: [ask.payload['requestId']] },
    });
    await answer(f, sent, 'deny');
    expect(await p).toBe('deny');
    await f.handle(createEvent('workflow.sync.state', { ackedSeq: 0 }) as BackendToAgent);
    expect(sent.at(-1)).toMatchObject({ eventType: 'workflow.asks.live', payload: { requestIds: [] } });
    // Nothing on the PC's disk holds the preview's values.
    const { readdir, readFile } = await import('node:fs/promises');
    const files = (await readdir(home, { recursive: true, withFileTypes: true })).filter((d) => d.isFile());
    for (const d of files)
      expect(await readFile(path.join(d.parentPath, d.name), 'utf8')).not.toContain('boss@example.com');
  });

  it('approving records the schedule at once, so a PC that sleeps right after still catches up', async () => {
    const { f } = feature();
    const store = new WorkflowStore(home);
    const c = await store.createRevision({
      definition: definition({ trigger: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' }, catchUp: 'once' }),
      origin: { kind: 'pc' },
    });
    if (!c.ok) throw new Error('create failed');
    const r = c.revision;
    await f.handle(
      createEvent('workflow.request', {
        requestId: crypto.randomUUID(),
        by: { userId: 'u1' },
        request: {
          op: 'approveRevision',
          workflowId: r.workflowId,
          rev: r.rev,
          revHash: r.hash,
          policyHash: r.policyHash,
        },
      }) as BackendToAgent,
    );
    // No scheduler tick has run (the feature was never started): the approval itself saved it.
    const state = JSON.parse(await readFile(path.join(home, 'workflows', 'scheduler-state.json'), 'utf8'));
    const entry = (state.workflows ?? state)[r.workflowId];
    expect(entry).toMatchObject({ rev: r.rev });
    expect(Date.now() - new Date(entry.lastCheckedAt).getTime()).toBeLessThan(10_000);
  });

  it('a server without workflows gets no workflow frames (they would drop the link)', async () => {
    const { f, sent } = feature();
    f.setOnServer(false);
    expect(await f.askUser(ctx(), { kind: 'step', message: 'Q', timeoutMs: 5_000, title: 'W' })).toBe('deny');
    f.notify(ctx(), 'message', 't', 'b');
    expect(sent.filter((s) => s.eventType.startsWith('workflow.'))).toHaveLength(0);
    // A dropped link is not "unsupported": asks still queue for the reconnect.
    f.setOnServer(true);
    f.linkDown();
    void f.askUser(ctx(), { kind: 'step', message: 'Q', timeoutMs: 50, title: 'W' });
    await new Promise((r) => setTimeout(r, 5));
    expect(sent.some((s) => s.eventType === 'workflow.ask')).toBe(true);
  });

  it('approve and reject at the same time are decided one after the other', async () => {
    const { f, sent } = feature();
    const c = await f.store.createRevision({ definition: definition(), origin: { kind: 'pc' } });
    if (!c.ok) throw new Error('create');
    const r = c.revision;
    const req = (op: string) =>
      createEvent('workflow.request', {
        requestId: crypto.randomUUID(),
        by: { userId: 'u1' },
        request: { op, workflowId: r.workflowId, rev: 1, revHash: r.hash, policyHash: r.policyHash },
      }) as BackendToAgent;
    await Promise.all([f.handle(req('approveRevision')), f.handle(req('rejectRevision'))]);
    const answers = sent.filter((s) => s.eventType === 'workflow.response').map((s) => s.payload['ok']);
    expect(answers.sort()).toEqual([false, true]);
    const state = (await f.store.states(r.workflowId))[0]!;
    const meta = await f.store.meta(r.workflowId);
    // Consistent: active and pointed at, or rejected and not active.
    expect(state.status === 'active' ? meta!.activeRev === 1 : meta!.activeRev === null).toBe(true);
  });
});

describe('final review fixes: limits and checks', () => {
  function runner(store: WorkflowStore, adapter?: AgentAdapter) {
    return new WorkflowRunner({
      store,
      pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
      allowedPath: async () => true,
      callTool: async () => ({ ok: true, output: { count: 1 } }),
      askUser: async () => 'allow',
      notify: () => undefined,
      progress: () => undefined,
      adapters: new Map(adapter ? [['claude-code', adapter]] : []),
      runServers: async () => ({ servers: [], release: () => undefined }),
      log: () => undefined,
    } satisfies RunnerDeps);
  }

  it('the daily cap counts every run of the day, even after older runs were pruned', async () => {
    const store = new WorkflowStore(home);
    const wf = await approved(
      store,
      definition({
        memory: { keepLastRuns: 1, passPreviousResult: false },
        limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 2 },
      }),
    );
    const r = runner(store);
    expect((await r.run(wf.workflowId, { kind: 'manual' })).status).toBe('succeeded');
    expect((await r.run(wf.workflowId, { kind: 'manual' })).status).toBe('succeeded');
    expect(await r.run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'daily_cap',
    });
  });

  it('an agent whose version is unknown is re-checked on every run, and blocked if it can not be', async () => {
    let checks = 0;
    const base: AgentAdapter = {
      id: 'claude-code',
      probe: async () => ({ installed: true, signedIn: 'yes', unattendedOk: true }),
      run: () => {
        const ev = { turnEnd: { ok: true as const }, processDiedBeforeTurnEnd: false, finalText: 'ok' };
        return {
          done: Promise.resolve(ev),
          followUp: () => Promise.resolve(ev),
          cancel: () => undefined,
          close: async () => undefined,
        };
      },
    };
    const store = new WorkflowStore(home);
    const def = definition({
      agent: { id: 'claude-code', continuity: 'fresh' },
      steps: [{ kind: 'agent', id: 'think', prompt: 'x' }],
      policy: {
        paths: [home],
        tools: [{ tool: 'pa_workspace.read', decision: 'allow' }],
        commands: [],
        onAskTimeout: 'deny',
        askTimeoutMin: 10,
      },
    });
    const wf = await approved(store, def);
    const checked = runner(store, { ...base, revalidate: async () => (checks++, { ok: true }) });
    await checked.run(wf.workflowId, { kind: 'manual' });
    await checked.run(wf.workflowId, { kind: 'manual' });
    expect(checks).toBe(2);
    expect(await runner(store, base).run(wf.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'isolation_violation',
    });
  });

  it('a draft too large for the cloud copy is rejected with a clear error', async () => {
    const store = new WorkflowStore(home);
    const big = 'x'.repeat(19_000);
    const steps = Array.from({ length: 10 }, (_, i) => ({
      kind: 'agent' as const,
      id: `s${i}`,
      prompt: big,
    }));
    const res = await checkDraft(
      { store, allowedPath: async () => true, integrationIds: async () => ['gmail'] },
      {
        draftId: '33333333-3333-4333-8333-333333333333',
        version: 1,
        claimToken: 't'.repeat(32),
        workflowId: null,
        baseRev: null,
        baseRevHash: null,
        body: {
          definition: definition({
            agent: { id: 'claude-code', continuity: 'fresh' },
            steps,
            policy: { paths: [home], tools: [], commands: [], onAskTimeout: 'deny', askTimeoutMin: 10 },
          }),
        },
      },
    );
    expect(res.outcome).toBe('rejected');
    expect(res.errors!.map((e) => e.code)).toContain('too_large');
  });

  it('search never enters blocked folders or follows links', async () => {
    const root = path.join(home, 'proj');
    await mkdir(path.join(root, '.ssh'), { recursive: true });
    await writeFile(path.join(root, '.ssh', 'id'), 'BEGIN OPENSSH PRIVATE KEY');
    await writeFile(path.join(root, 'notes.md'), 'BEGIN here');
    const outside = path.join(home, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'BEGIN outside');
    await symlink(outside, path.join(root, 'link'), 'junction');
    const policy: RunPolicy = {
      paths: [root],
      tools: [{ tool: 'pa_workspace.search', decision: 'allow' }],
      commands: [],
      onAskTimeout: 'deny',
      askTimeoutMin: 10,
    };
    const c: RunContext = {
      runId: 'r',
      workflowId: 'w',
      workflowName: 'W',
      agentId: null,
      rev: 1,
      policy,
      askTimeoutMs: 1000,
      stepId: 's',
      signal: new AbortController().signal,
      recordCall: () => undefined,
      reportResult: () => ({ ok: true }),
      readSkill: async () => undefined,
    };
    const entry: RunEntry = { ctx: c, agentId: null, integrations: policyIntegrations(policy), title: 'W' };
    const r = await callWorkspace(
      entry,
      {
        allowedPath: async () => true,
        ask: async () => 'deny',
        isBlocked: (p) => p.split(/[\\/]/).some((s) => s.startsWith('.') && s.length > 1),
      },
      'search',
      { path: '.', text: 'BEGIN' },
    );
    const text = JSON.stringify(r);
    expect(text).toContain('notes.md');
    expect(text).not.toContain('OPENSSH');
    expect(text).not.toContain('outside');
  });
});
