import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  checkDefinition,
  decideRevision,
  eligibleRev,
  headRev,
  parseSyncData,
  RunPolicy,
  WorkflowDefinition,
  type RevisionState,
  type WorkflowDefinition as Def,
} from '../src/index.js';

const H = (c: string) => c.repeat(64);
const WF = '11111111-1111-4111-8111-111111111111';

export function sampleDefinition(over: Partial<Def> = {}): Def {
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

describe('workflow schema', () => {
  it('accepts a valid definition', () => {
    expect(WorkflowDefinition.safeParse(sampleDefinition()).success).toBe(true);
    expect(checkDefinition(sampleDefinition())).toEqual([]);
  });

  it('cannot express bypass modes or native agent tools', () => {
    const base = sampleDefinition().policy;
    for (const extra of [
      { bypassPermissions: true },
      { yolo: true },
      { allowAll: true },
      { permissionMode: 'bypassPermissions' },
    ])
      expect(RunPolicy.safeParse({ ...base, ...extra }).success).toBe(false);
    for (const tool of [
      'Bash',
      'Edit',
      'shell',
      'apply_patch',
      'mcp__x__y',
      'functions.exec',
      'pa_x',
      'gmail.search',
    ])
      expect(RunPolicy.safeParse({ ...base, tools: [{ tool, decision: 'allow' }] }).success).toBe(false);
    expect(
      RunPolicy.safeParse({
        ...base,
        tools: [{ tool: 'pa_workspace.write', match: 'src/**', decision: 'ask' }],
      }).success,
    ).toBe(true);
    expect(
      RunPolicy.safeParse({ ...base, tools: [{ tool: 'pa_workspace.read', decision: 'deny' }] }).success,
    ).toBe(false);
  });

  it('flags duplicate ids, backward jumps and tools outside the policy', () => {
    const def = sampleDefinition({
      steps: [
        { kind: 'mcp', id: 'a', integration: 'gmail', tool: 't', args: {} },
        { kind: 'condition', id: 'b', path: 'steps.a.output.n', op: 'gt', value: 0, then: 'a' },
        { kind: 'agent', id: 'a', prompt: 'x', tools: ['pa_notion.search'] },
      ],
    });
    const codes = checkDefinition(def)
      .map((e) => e.code)
      .sort();
    expect(codes).toEqual(['backward_jump', 'duplicate_step', 'tool_not_in_policy']);
  });

  it('canonical JSON sorts keys and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: undefined, c: 'x' }] })).toBe('{"a":[2,{"c":"x"}],"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
});

// ───────────── Eligibility matrix (plan §3.1, S2 acceptance) ─────────────

const at = '2026-12-16T10:00:00.000Z';
const by = { userId: 'u1' };
function state(rev: number, status: RevisionState['status']): RevisionState {
  return { workflowId: WF, rev, status, changedAt: at };
}
const revisions = [1, 2, 3, 4].map((rev) => ({ rev, hash: H(String(rev)), policyHash: H('p') }));

function world() {
  // active = N (1), pending N+1..N+3 (2, 3, 4)
  return {
    states: [state(1, 'active'), state(2, 'pending'), state(3, 'pending'), state(4, 'pending')],
    activeRev: 1 as number | null,
    revisions,
  };
}
function apply(
  w: ReturnType<typeof world>,
  kind: 'approve' | 'reject' | 'discard' | 'restore',
  rev: number,
  extra: { revHash?: string; policyHash?: string } = {},
) {
  const r = decideRevision(w, {
    kind,
    rev,
    revHash: extra.revHash ?? H(String(rev)),
    policyHash: extra.policyHash ?? H('p'),
    by,
    at,
  });
  if (r.ok) {
    w.states = r.states;
    w.activeRev = r.activeRev;
  }
  return r;
}
const statusOf = (w: ReturnType<typeof world>, rev: number) => w.states.find((s) => s.rev === rev)!.status;

describe('revision eligibility (D6)', () => {
  it('walks the approved matrix', () => {
    const w = world();
    expect(eligibleRev(w.states, w.activeRev)).toBe(4);
    expect(apply(w, 'reject', 4).ok).toBe(true);
    expect(eligibleRev(w.states, w.activeRev)).toBe(3);
    expect(apply(w, 'discard', 3).ok).toBe(true);
    expect(eligibleRev(w.states, w.activeRev)).toBe(2);
    expect(apply(w, 'restore', 4).ok).toBe(true);
    expect(eligibleRev(w.states, w.activeRev)).toBe(4);
    expect([statusOf(w, 2), statusOf(w, 3)]).toEqual(['pending', 'discarded']);
    expect(apply(w, 'approve', 4).ok).toBe(true);
    expect(w.activeRev).toBe(4);
    expect([statusOf(w, 1), statusOf(w, 2), statusOf(w, 3), statusOf(w, 4)]).toEqual([
      'previous',
      'superseded',
      'discarded',
      'active',
    ]);
    const approval = w.states.find((s) => s.rev === 4)!.approval!;
    expect(approval).toMatchObject({ revHash: H('4'), policyHash: H('p') });
    expect(eligibleRev(w.states, w.activeRev)).toBeNull();
    // Restoring a revision older than the active one is refused.
    expect(apply(w, 'restore', 3)).toMatchObject({ ok: false, error: 'older_than_active' });
  });

  it('rejecting every pending revision leaves none eligible and keeps the active one', () => {
    const w = world();
    for (const r of [4, 3, 2]) expect(apply(w, 'reject', r).ok).toBe(true);
    expect(eligibleRev(w.states, w.activeRev)).toBeNull();
    expect(w.activeRev).toBe(1);
    expect(statusOf(w, 1)).toBe('active');
  });

  it('refuses stale or mismatched approvals', () => {
    const w = world();
    expect(apply(w, 'approve', 3)).toEqual({ ok: false, error: 'stale_approval', eligibleRev: 4 });
    expect(apply(w, 'approve', 4, { revHash: H('9') })).toMatchObject({ ok: false, error: 'stale_approval' });
    expect(apply(w, 'approve', 4, { policyHash: H('9') })).toMatchObject({
      ok: false,
      error: 'stale_approval',
    });
    expect(apply(w, 'reject', 4).ok).toBe(true);
    expect(apply(w, 'reject', 4)).toMatchObject({ ok: false, error: 'stale_decision' });
    expect(apply(w, 'approve', 4)).toMatchObject({ ok: false, error: 'stale_approval', eligibleRev: 3 });
  });

  it('head is the newest active or pending revision', () => {
    const w = world();
    expect(headRev(w.states)).toBe(4);
    apply(w, 'reject', 4);
    expect(headRev(w.states)).toBe(3);
    expect(headRev([state(1, 'rejected')])).toBeNull();
  });

  it('a first workflow (no active revision) can approve its newest pending revision', () => {
    const w = {
      states: [state(1, 'pending'), state(2, 'pending')],
      activeRev: null as number | null,
      revisions,
    };
    expect(eligibleRev(w.states, null)).toBe(2);
    const r = decideRevision(w, { kind: 'approve', rev: 2, revHash: H('2'), policyHash: H('p'), by, at });
    expect(r.ok && r.states.map((s) => s.status)).toEqual(['superseded', 'active']);
  });
});

describe('sync data', () => {
  it('validates per entity', () => {
    expect(
      parseSyncData({
        seq: 1,
        entity: 'revisionState',
        op: 'upsert',
        key: `${WF}:1`,
        data: state(1, 'pending'),
      }).ok,
    ).toBe(true);
    expect(
      parseSyncData({
        seq: 2,
        entity: 'revisionState',
        op: 'upsert',
        key: `${WF}:1`,
        data: { ...state(1, 'pending'), status: 'bogus' },
      }).ok,
    ).toBe(false);
    expect(parseSyncData({ seq: 3, entity: 'workflow', op: 'tombstone', key: WF }).ok).toBe(true);
  });
});

describe('provider independence', () => {
  it('a workflow may have no AI agent, unless it has AI steps', () => {
    const noAi = sampleDefinition({ agent: null });
    expect(WorkflowDefinition.safeParse(noAi).success).toBe(true);
    expect(checkDefinition(noAi)).toEqual([]);
    const aiStepNoAgent = sampleDefinition({
      agent: null,
      steps: [{ kind: 'agent', id: 'think', prompt: 'x' }],
    });
    expect(checkDefinition(aiStepNoAgent).map((e) => e.code)).toEqual(['agent_required']);
  });
});
