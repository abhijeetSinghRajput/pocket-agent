import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decideRevision, type JsonValue, type WorkflowDefinition } from '@pocket-agent/protocol';
import { cronTimesBetween, nextCronTime, parseCron } from '../src/scheduler/cron.js';
import { decideStep, retrySafe } from '../src/scheduler/outcome.js';
import { validateJsonSchema } from '../src/scheduler/json-schema.js';
import { WorkflowRunner, type RunnerDeps } from '../src/scheduler/runner.js';
import { WorkflowStore, type StoreChange } from '../src/scheduler/store.js';
import { WorkflowScheduler } from '../src/scheduler/triggers.js';
import type { AgentAdapter } from '../src/scheduler/adapters/types.js';

export function definition(over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    name: 'Daily inbox check',
    agent: { id: 'claude-code', continuity: 'fresh' },
    trigger: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Kolkata' },
    catchUp: 'skip',
    overlap: 'skip',
    instructions: '',
    skills: [],
    steps: [
      {
        kind: 'mcp',
        id: 'search',
        integration: 'gmail',
        tool: 'search_threads',
        args: { query: 'is:unread' },
      },
      { kind: 'notify', id: 'tell', title: 'Inbox', body: '{{steps.search.output.count}} unread' },
    ],
    policy: {
      paths: [],
      tools: [{ tool: 'pa_gmail.search_threads', decision: 'allow' }],
      commands: [],
      onAskTimeout: 'deny',
      askTimeoutMin: 10,
    },
    retry: { maxAttempts: 0, backoffMin: 5, retryOn: [] },
    limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 24 },
    notify: { onSuccess: false, onFailure: true },
    memory: { keepLastRuns: 20, passPreviousResult: false },
    ...over,
  };
}

/** Creates a revision and approves it (as the PC does after the phone's approveRevision). */
export async function approved(store: WorkflowStore, def: WorkflowDefinition, workflowId?: string) {
  const c = await store.createRevision({
    ...(workflowId ? { workflowId } : {}),
    definition: def,
    origin: { kind: 'pc' },
  });
  if (!c.ok) throw new Error('create failed');
  const r = c.revision;
  const meta = (await store.meta(r.workflowId))!;
  const d = decideRevision(
    {
      states: await store.states(r.workflowId),
      activeRev: meta.activeRev,
      revisions: await store.revisions(r.workflowId),
    },
    {
      kind: 'approve',
      rev: r.rev,
      revHash: r.hash,
      policyHash: r.policyHash,
      by: { userId: 'u1' },
      at: new Date().toISOString(),
    },
  );
  if (!d.ok) throw new Error(`approve failed: ${d.error}`);
  await store.applyDecision(r.workflowId, d.states, d.activeRev);
  return r;
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'pa-wf-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function harness(over: Partial<RunnerDeps> = {}) {
  const store = new WorkflowStore(home);
  const changes: StoreChange[] = [];
  store.onChange = (c) => changes.push(c);
  const notes: Array<{ title: string; body: string }> = [];
  const calls: Array<{ integration: string; tool: string; args: Record<string, JsonValue> }> = [];
  let agentRuns = 0;
  const spyAdapter: AgentAdapter = {
    id: 'claude-code',
    probe: async () => ({ installed: true, signedIn: 'yes', unattendedOk: true }),
    run: () => {
      agentRuns++;
      throw new Error('no agent expected');
    },
  };
  const deps: RunnerDeps = {
    store,
    pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
    allowedPath: async () => true,
    callTool: async (_ctx, integration, tool, args) => {
      calls.push({ integration, tool, args });
      return { ok: true, output: { count: 3, threads: ['a', 'b', 'c'] } };
    },
    askUser: async () => 'allow',
    notify: (_c, title, body) => notes.push({ title, body }),
    progress: () => undefined,
    adapters: new Map([['claude-code', spyAdapter]]),
    runServers: async () => ({ servers: [], release: () => undefined }),
    log: () => undefined,
    ...over,
  };
  const runner = new WorkflowRunner(deps);
  return { store, runner, notes, calls, changes, agentRuns: () => agentRuns };
}

describe('S1: deterministic workflow', () => {
  it('a daily Gmail-search-and-notify workflow runs with no agent process', async () => {
    const h = harness();
    const rev = await approved(h.store, definition());
    const res = await h.runner.run(rev.workflowId, {
      kind: 'schedule',
      scheduledFor: new Date().toISOString(),
      catchUp: false,
    });
    expect(res.status).toBe('succeeded');
    expect(h.agentRuns()).toBe(0);
    expect(h.calls).toEqual([{ integration: 'gmail', tool: 'search_threads', args: { query: 'is:unread' } }]);
    expect(h.notes).toEqual([{ title: 'Inbox', body: '3 unread' }]);
    const run = await h.store.run(res.runId);
    expect(run).toMatchObject({ status: 'succeeded', rev: 1, revHash: rev.hash });
    const kinds = (await h.store.readJournal(res.runId)).map((e) => e.kind);
    expect(kinds).toEqual([
      'run.started',
      'step.started',
      'step.ended',
      'step.started',
      'step.ended',
      'run.ended',
    ]);
    expect((await h.store.snapshot(res.runId))!.revHash).toBe(rev.hash);
  });

  it('editing mid-run leaves the run on its revision', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      callTool: async () => {
        await gate;
        return { ok: true, output: { count: 1 } };
      },
    });
    const rev1 = await approved(h.store, definition());
    const running = h.runner.run(rev1.workflowId, { kind: 'manual' });
    for (let i = 0; i < 200; i++) {
      const ids = await h.store.runIds(rev1.workflowId);
      if (ids[0] && (await h.store.steps(ids[0]))[0]?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    // A new revision is created and approved while the run waits.
    const rev2 = await approved(
      h.store,
      definition({ name: 'Edited', steps: [{ kind: 'notify', id: 'only', title: 'x', body: 'y' }] }),
      rev1.workflowId,
    );
    expect(rev2.rev).toBe(2);
    release();
    const res = await running;
    expect(res.status).toBe('succeeded');
    const run = await h.store.run(res.runId);
    expect(run!.rev).toBe(1);
    expect((await h.store.steps(res.runId)).map((s) => s.stepId)).toEqual(['search', 'tell']);
    expect(h.notes[0]).toEqual({ title: 'Inbox', body: '1 unread' });
    // The next run uses rev 2.
    const next = await h.runner.run(rev1.workflowId, { kind: 'manual' });
    expect((await h.store.run(next.runId))!.rev).toBe(2);
  });

  it('is blocked when scheduled runs are off on the PC, or a folder is not allowed', async () => {
    const off = harness({ pcPolicy: async () => ({ workflowsEnabled: false, remoteApproval: true }) });
    const r1 = await approved(off.store, definition());
    expect(await off.runner.run(r1.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'workflows_disabled',
    });
    expect(off.calls).toHaveLength(0);

    const folder = harness({ allowedPath: async () => false });
    const r2 = await approved(
      folder.store,
      definition({ policy: { ...definition().policy, paths: ['C:\\nope'] } }),
    );
    expect(await folder.runner.run(r2.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'path_not_allowed',
    });
  });

  it('refuses a revision changed on disk after approval and disables the workflow', async () => {
    const h = harness();
    const rev = await approved(h.store, definition());
    const file = path.join(home, 'workflows', rev.workflowId, 'rev', '1.json');
    const json = JSON.parse(await readFile(file, 'utf8'));
    json.definition.steps[0].args.query = 'everything';
    await writeFile(file, JSON.stringify(json));
    expect(await h.runner.run(rev.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'approval_mismatch',
    });
    expect((await h.store.meta(rev.workflowId))!.enabled).toBe(false);
    expect(h.calls).toHaveLength(0);
  });

  it('never runs an unapproved revision', async () => {
    const h = harness();
    const c = await h.store.createRevision({ definition: definition(), origin: { kind: 'pc' } });
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(await h.runner.run(c.revision.workflowId, { kind: 'manual' })).toMatchObject({
      status: 'blocked',
      failureCode: 'not_approved',
    });
  });

  it('revisions are write-once', async () => {
    const h = harness();
    const rev = await approved(h.store, definition());
    const file = path.join(home, 'workflows', rev.workflowId, 'rev', '1.json');
    // A second create makes rev 2; rev 1 is untouched.
    const before = await readFile(file, 'utf8');
    await h.store.createRevision({
      workflowId: rev.workflowId,
      definition: definition({ name: 'B' }),
      origin: { kind: 'pc' },
    });
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('a condition jumps forward and an approval step waits for the user', async () => {
    const asked: string[] = [];
    const h = harness({
      askUser: async (_c, req) => {
        asked.push(req.message);
        return 'deny';
      },
    });
    const rev = await approved(
      h.store,
      definition({
        steps: [
          { kind: 'mcp', id: 'search', integration: 'gmail', tool: 'search_threads', args: {} },
          {
            kind: 'condition',
            id: 'any',
            path: 'steps.search.output.count',
            op: 'gt',
            value: 5,
            then: 'tell',
            else: 'gate',
          },
          { kind: 'notify', id: 'tell', title: 'Many', body: 'x' },
          { kind: 'approval', id: 'gate', message: 'Archive them?' },
        ],
      }),
    );
    const res = await h.runner.run(rev.workflowId, { kind: 'manual' });
    expect(asked).toEqual(['Archive them?']);
    expect(res).toMatchObject({ status: 'failed', failureCode: 'policy_denied' });
    expect(h.notes.filter((n) => n.title === 'Many')).toHaveLength(0);
  });

  it('marks unfinished runs interrupted after a restart', async () => {
    const h = harness({ callTool: () => new Promise(() => undefined) });
    const rev = await approved(h.store, definition());
    void h.runner.run(rev.workflowId, { kind: 'manual' });
    // Wait until the run is really in its first step.
    for (let i = 0; i < 200; i++) {
      const ids = await h.store.runIds(rev.workflowId);
      const steps = ids[0] ? await h.store.steps(ids[0]) : [];
      if (steps[0]?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const fresh = new WorkflowRunner({
      ...harness().runner['deps'],
      store: new WorkflowStore(home),
    } as RunnerDeps);
    expect(await fresh.recoverInterrupted()).toBe(1);
    const ids = await h.store.runIds(rev.workflowId);
    const run = await h.store.run(ids[0]!);
    expect(run).toMatchObject({ status: 'failed', failureCode: 'interrupted' });
    expect((await h.store.steps(ids[0]!))[0]).toMatchObject({ status: 'failed', failureCode: 'interrupted' });
  });

  it('reports every change for sync', async () => {
    const h = harness();
    const rev = await approved(h.store, definition());
    await h.runner.run(rev.workflowId, { kind: 'manual' });
    const entities = new Set(h.changes.map((c) => c.entity));
    for (const e of ['workflow', 'revision', 'revisionState', 'run', 'step', 'log'])
      expect(entities.has(e as StoreChange['entity'])).toBe(true);
  });
});

describe('cron', () => {
  it('parses and finds the next time in a zone', () => {
    expect(() => parseCron('61 * * * *')).toThrow();
    expect(() => parseCron('* * *')).toThrow();
    // 09:00 Asia/Kolkata = 03:30 UTC.
    const next = nextCronTime('0 9 * * *', 'Asia/Kolkata', new Date('2026-12-16T04:00:00Z'));
    expect(next!.toISOString()).toBe('2026-12-17T03:30:00.000Z');
    expect(nextCronTime('*/15 * * * *', 'UTC', new Date('2026-12-16T10:07:30Z'))!.toISOString()).toBe(
      '2026-12-16T10:15:00.000Z',
    );
    // Weekdays only: Friday 2026-12-18 → next Monday.
    expect(nextCronTime('0 8 * * 1-5', 'UTC', new Date('2026-12-18T09:00:00Z'))!.toISOString()).toBe(
      '2026-12-21T08:00:00.000Z',
    );
    expect(
      cronTimesBetween(
        '0 * * * *',
        'UTC',
        new Date('2026-12-16T00:00:00Z'),
        new Date('2026-12-16T03:00:00Z'),
      ),
    ).toHaveLength(3);
  });
});

describe('scheduler triggers', () => {
  function sched(h: ReturnType<typeof harness>, now: { t: Date }) {
    return new WorkflowScheduler({
      home,
      store: h.store,
      runner: h.runner,
      log: () => undefined,
      now: () => now.t,
      enabled: async () => true,
    });
  }

  it('fires a due cron run, skips runs missed while off, and catches up once when asked', async () => {
    const now = { t: new Date('2026-12-16T03:00:00Z') };
    const h = harness({ now: () => now.t });
    const def = definition({ trigger: { kind: 'cron', expr: '30 3 * * *', tz: 'UTC' } });
    const skip = await approved(h.store, def);
    const once = await approved(h.store, { ...def, catchUp: 'once', name: 'once' });
    const s = sched(h, now);
    await s.tick(); // first sight: schedule starts now
    now.t = new Date('2026-12-16T03:30:20Z');
    await s.tick();
    await s.idle();
    expect((await h.store.runIds(skip.workflowId)).length).toBe(1);
    expect((await h.store.runIds(once.workflowId)).length).toBe(1);
    // The PC sleeps through two days.
    now.t = new Date('2026-12-18T05:00:00Z');
    await s.tick();
    await s.idle();
    expect((await h.store.runIds(skip.workflowId)).length).toBe(1);
    expect((await h.store.runIds(once.workflowId)).length).toBe(2);
    const last = await h.store.run((await h.store.runIds(once.workflowId))[1]!);
    expect(last!.trigger).toMatchObject({ kind: 'schedule', catchUp: true });
    expect((await h.store.meta(skip.workflowId))!.nextRunAt).toBe('2026-12-19T03:30:00.000Z');
  });

  it('does not fire when scheduled runs are off', async () => {
    const now = { t: new Date('2026-12-16T03:00:00Z') };
    const h = harness({ now: () => now.t });
    const wf = await approved(h.store, definition({ trigger: { kind: 'interval', everyMin: 5 } }));
    const s = new WorkflowScheduler({
      home,
      store: h.store,
      runner: h.runner,
      log: () => undefined,
      now: () => now.t,
      enabled: async () => false,
    });
    await s.tick();
    now.t = new Date('2026-12-16T03:06:00Z');
    await s.tick();
    await s.idle();
    expect(await h.store.runIds(wf.workflowId)).toHaveLength(0);
  });
});

describe('outcome rules (plan §4)', () => {
  const base = {
    processDiedBeforeTurnEnd: false,
    watchdogFired: false,
    cancelled: false,
    hasOutputSchema: false,
    validResult: false,
    repairUsed: false,
  };
  it('applies the table in order', () => {
    expect(decideStep({ ...base, watchdogFired: true, turnEnd: { ok: true } })).toMatchObject({
      status: 'timed_out',
    });
    expect(decideStep({ ...base, processDiedBeforeTurnEnd: true })).toMatchObject({
      status: 'failed',
      failure: 'agent_crashed',
    });
    expect(
      decideStep({ ...base, turnEnd: { ok: false, detail: 'refusal' }, validResult: true }),
    ).toMatchObject({ failure: 'agent_error' });
    expect(decideStep({ ...base, turnEnd: { ok: true }, hasOutputSchema: true })).toEqual({
      status: 'repair',
    });
    expect(
      decideStep({ ...base, turnEnd: { ok: true }, hasOutputSchema: true, repairUsed: true }),
    ).toMatchObject({ failure: 'no_result' });
    expect(decideStep({ ...base, turnEnd: { ok: true }, hasOutputSchema: true, validResult: true })).toEqual({
      status: 'succeeded',
      output: 'result',
    });
    expect(decideStep({ ...base, turnEnd: { ok: true } })).toEqual({
      status: 'succeeded',
      output: 'final_text',
    });
    // A reported result without a turn end is never success.
    expect(decideStep({ ...base, validResult: true, hasOutputSchema: true })).toMatchObject({
      status: 'failed',
    });
  });
  it('retries only without side effects', () => {
    expect(
      retrySafe([
        { mutating: false, ran: true },
        { mutating: true, ran: false },
      ]),
    ).toBe(true);
    expect(retrySafe([{ mutating: true, ran: true }])).toBe(false);
  });
});

describe('report_result schema check', () => {
  it('validates the common subset', () => {
    const schema = {
      type: 'object',
      required: ['count'],
      additionalProperties: false,
      properties: {
        count: { type: 'integer', minimum: 0 },
        tags: { type: 'array', items: { type: 'string' } },
      },
    };
    expect(validateJsonSchema(schema, { count: 2, tags: ['a'] })).toBeNull();
    expect(validateJsonSchema(schema, { tags: [] })).toMatch(/count is required/);
    expect(validateJsonSchema(schema, { count: -1 })).toMatch(/≥ 0/);
    expect(validateJsonSchema(schema, { count: 1, extra: true })).toMatch(/not allowed/);
    expect(validateJsonSchema(schema, { count: 1, tags: [1] })).toMatch(/tags\[0\]/);
  });
});
