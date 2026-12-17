import { describe, expect, it } from 'vitest';
import {
  blankDefinition,
  definitionChanges,
  freshness,
  NEEDS_PC_ONLINE,
  rejectedLineageWarning,
  revisionActions,
  runStatusText,
  type RevisionView,
  type WorkflowListItem,
} from '../src/workflows.js';

const now = new Date('2026-12-16T10:00:00Z').getTime();
const wf = (over: Partial<WorkflowListItem> = {}): WorkflowListItem => ({
  workflowId: 'w',
  deviceId: 'd',
  name: 'W',
  enabled: true,
  activeRev: 1,
  eligibleRev: 3,
  headRev: 3,
  agentId: 'claude-code',
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: null,
  updatedAt: null,
  syncedAt: null,
  ...over,
});
const rev = (n: number, status: NonNullable<RevisionView['state']>['status']): RevisionView => ({
  rev: n,
  hash: 'h'.repeat(64),
  policyHash: 'p'.repeat(64),
  origin: { kind: 'pc' },
  createdAt: null,
  definition: blankDefinition(),
  state: { status, changedAt: null, changedBy: null, reason: null, supersededByRev: null, approval: null },
});

describe('workflow screens', () => {
  it('always says whether the PC is online and when it last synced', () => {
    const d = {
      deviceId: 'd',
      name: 'PC',
      removed: false,
      supportsWorkflows: true,
      lastSeenAt: '2026-12-16T09:02:00Z',
      lastSyncedAt: '2026-12-16T09:01:00Z',
    };
    expect(freshness({ ...d, online: true }, now)).toMatchObject({ pc: 'PC online', online: true });
    const off = freshness({ ...d, online: false }, now);
    expect(off.pc).toMatch(/^PC offline since /);
    expect(off.synced).toMatch(/^Last synced /);
    expect(freshness({ ...d, online: false, lastSyncedAt: null }, now).synced).toBe('Never synced');
  });

  it('never shows a run as running now while the PC is offline', () => {
    expect(runStatusText('running', true)).toBe('Running');
    expect(runStatusText('running', false)).toBe('Running when last synced');
    expect(runStatusText('succeeded', false)).toBe('Succeeded');
  });

  it('offers approve/reject/discard only on the eligible revision, restore on newer rejected ones, nothing offline', () => {
    const w = wf();
    expect(revisionActions(rev(3, 'pending'), w, true)).toMatchObject({
      approve: true,
      reject: true,
      discard: true,
      restore: false,
    });
    expect(revisionActions(rev(2, 'pending'), w, true)).toMatchObject({ approve: false, reject: false });
    expect(revisionActions(rev(2, 'rejected'), w, true)).toMatchObject({ restore: true });
    expect(revisionActions(rev(1, 'previous'), w, true)).toMatchObject({ restore: false, approve: false });
    expect(revisionActions(rev(3, 'pending'), w, false)).toMatchObject({
      approve: false,
      disabledReason: NEEDS_PC_ONLINE,
    });
  });

  it('warns when the eligible revision may include rejected changes', () => {
    const w = wf({ activeRev: 1, eligibleRev: 3 });
    expect(rejectedLineageWarning([rev(1, 'active'), rev(2, 'rejected'), rev(3, 'pending')], w)).toMatch(
      /revision 2/,
    );
    expect(rejectedLineageWarning([rev(1, 'active'), rev(2, 'superseded'), rev(3, 'pending')], w)).toBeNull();
  });

  it('lists changed fields against the active revision', () => {
    const a = blankDefinition();
    const b = { ...a, name: 'Renamed' };
    expect(definitionChanges(a, b).map((c) => c.field)).toEqual(['name']);
  });
});

describe('draft badge', () => {
  it('follows what happened to the revision an accepted draft became', async () => {
    const { draftStatusText } = await import('../src/workflows.js');
    const accepted = {
      status: 'accepted' as const,
      result: { draftId: 'd', version: 1, outcome: 'accepted' as const, rev: 2 },
    };
    expect(draftStatusText(accepted, [rev(2, 'pending')])).toBe('Accepted: approve the new revision');
    expect(draftStatusText(accepted, [rev(2, 'active')])).toBe('Accepted: revision 2 approved and active');
    expect(draftStatusText(accepted, [rev(2, 'previous')])).toBe(
      'Accepted: revision 2 approved, since replaced',
    );
    expect(draftStatusText(accepted, [rev(2, 'rejected')])).toBe('Accepted: revision 2 rejected');
    expect(draftStatusText({ status: 'pending', result: null })).toBe('Pending: waiting for your PC');
  });
});

describe('sensitive tools on the approval screen', () => {
  it('says refused unless previews are explicitly on, and deny always wins', async () => {
    const { sensitiveToolsText } = await import('../src/workflows.js');
    const base = { paths: [], tools: [], commands: [], onAskTimeout: 'deny' as const, askTimeoutMin: 10 };
    expect(sensitiveToolsText(base).title).toBe('Sensitive tools: refused');
    expect(sensitiveToolsText({ ...base, sensitiveTools: 'ask' }).title).toBe('Sensitive tools: refused');
    expect(sensitiveToolsText({ ...base, sensitivePreview: 'on' }).title).toBe(
      'Sensitive tools: asked, with a preview',
    );
    expect(sensitiveToolsText({ ...base, sensitivePreview: 'on', sensitiveTools: 'deny' }).title).toBe(
      'Sensitive tools: refused',
    );
  });
});
