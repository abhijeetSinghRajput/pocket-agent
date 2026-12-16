import type { RevisionView, WorkflowDevice, WorkflowListItem } from '@pocket-agent/core';
import type { WorkflowDraftView } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, apiRequest } from '@/lib/api';
import {
  askState,
  conflictCopy,
  conflictViews,
  groupByDevice,
  headRevision,
  parseDefinitionText,
  triggerText,
  workflowErrorText,
} from '@/lib/workflows';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const device = (n: number, over: Partial<WorkflowDevice> = {}): WorkflowDevice => ({
  deviceId: uuid(n),
  name: `PC ${n}`,
  online: true,
  removed: false,
  lastSeenAt: null,
  lastSyncedAt: null,
  supportsWorkflows: true,
  ...over,
});

const workflow = (n: number, deviceN: number, over: Partial<WorkflowListItem> = {}): WorkflowListItem => ({
  workflowId: uuid(100 + n),
  deviceId: uuid(deviceN),
  name: `W${n}`,
  enabled: true,
  activeRev: 1,
  eligibleRev: null,
  headRev: 1,
  agentId: 'claude-code',
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  updatedAt: null,
  syncedAt: null,
  ...over,
});

const revision = (rev: number): RevisionView => ({
  rev,
  hash: String(rev).repeat(64).slice(0, 64),
  policyHash: 'p'.repeat(64),
  origin: { kind: 'pc' },
  createdAt: null,
  definition: { name: `rev ${rev}` } as RevisionView['definition'],
  state: null,
});

describe('parseDefinitionText', () => {
  it('accepts a JSON object and leaves real validation to the PC', () => {
    const r = parseDefinitionText('{"name": "x"}');
    expect(r).toEqual({ ok: true, definition: { name: 'x' } });
  });
  it('reports bad JSON and non-objects', () => {
    expect(parseDefinitionText('{name').ok).toBe(false);
    expect(parseDefinitionText('[]')).toMatchObject({ ok: false, error: expect.stringContaining('object') });
    expect(parseDefinitionText('null').ok).toBe(false);
  });
});

describe('groupByDevice', () => {
  it('groups workflows per PC and lists PCs that can run workflows but have none', () => {
    const groups = groupByDevice({
      devices: [device(1), device(2), device(3, { supportsWorkflows: false }), device(4, { removed: true })],
      workflows: [workflow(1, 1), workflow(2, 1), workflow(3, 9)],
      openDrafts: 0,
      pendingAsks: 0,
    });
    expect(groups.map((g) => [g.device?.name ?? null, g.workflows.map((w) => w.name)])).toEqual([
      ['PC 1', ['W1', 'W2']],
      [null, ['W3']],
      ['PC 2', []],
    ]);
  });
});

describe('revisions and conflicts', () => {
  const detail = {
    workflow: workflow(1, 1, { activeRev: 1, headRev: 3 }),
    revisions: [3, 2, 1].map(revision),
  };

  it('finds the head revision an edit starts from', () => {
    expect(headRevision(detail)?.rev).toBe(3);
    expect(headRevision({ ...detail, workflow: { ...detail.workflow, headRev: null } })).toBeNull();
  });

  it('builds the three-way view: base, and the revision the PC named (else the head)', () => {
    const draft = { baseRev: 1, result: { currentRev: 2 } } as unknown as WorkflowDraftView;
    expect(conflictViews(draft, detail)).toMatchObject({ base: { rev: 1 }, current: { rev: 2 } });
    const noResult = { baseRev: 1, result: null } as unknown as WorkflowDraftView;
    expect(conflictViews(noResult, detail).current?.rev).toBe(3);
  });
});

describe('errors', () => {
  it('says what a refused request means', () => {
    expect(workflowErrorText(new ApiClientError(409, 'device_offline', 'x'))).toBe('Your PC is offline.');
    expect(workflowErrorText(new ApiClientError(409, 'stale_approval', 'x'))).toMatch(
      /^This revision changed/,
    );
    expect(workflowErrorText(new ApiClientError(504, 'pc_no_answer', 'No answer.'))).toBe('No answer.');
  });

  it('reads the server copy from a 409 on a draft', () => {
    const current = { draftId: uuid(5), version: 4 };
    expect(conflictCopy(new ApiClientError(409, 'version_conflict', 'x', { current }))).toEqual(current);
    expect(conflictCopy(new ApiClientError(409, 'version_conflict', 'x', null))).toBeNull();
    expect(conflictCopy(new Error('x'))).toBeNull();
  });
});

describe('asks and triggers', () => {
  it('treats decided or expired asks as closed', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const ask = { status: 'Pending', decision: null, expiresAt: '2026-01-01T00:05:00Z' };
    expect(askState(ask, now)).toEqual({ open: true, expired: false });
    expect(askState({ ...ask, decision: 'allow' }, now).open).toBe(false);
    expect(askState({ ...ask, expiresAt: '2025-12-31T23:00:00Z' }, now)).toEqual({
      open: false,
      expired: true,
    });
  });

  it('names how a run started', () => {
    expect(triggerText({ kind: 'manual' })).toBe('Run now');
    expect(triggerText({ kind: 'schedule', catchUp: true })).toBe('Scheduled (caught up)');
  });
});

describe('apiRequest for drafts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends If-Match and keeps the 409 body (the server copy)', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://api');
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'version_conflict', message: 'm', current: { draftId: 'd' } }), {
          status: 409,
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const err = await apiRequest('/workflows/drafts/d', null, {
      method: 'PUT',
      headers: { 'If-Match': '3' },
      body: { body: {} },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).body).toMatchObject({ current: { draftId: 'd' } });
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toEqual({ 'content-type': 'application/json', 'If-Match': '3' });
  });
});
