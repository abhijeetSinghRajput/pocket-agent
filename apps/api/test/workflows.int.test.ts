import { createHash, randomUUID } from 'node:crypto';
import {
  BackendToAgent,
  canonicalJson,
  createEvent,
  type RevisionState,
  type SyncItem,
  type WorkflowDefinition,
  type WorkflowRevision,
} from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearClosedAskPreviews, expireAsks, pruneWorkflowHistory } from '../src/workflows/jobs.js';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

let app: TestApp;
const users: string[] = [];
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(async () => {
  if (!app) return;
  for (const id of users) await deleteUser(app.ctx, id);
  await app.close();
});

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

function definition(name = 'Daily inbox check'): WorkflowDefinition {
  return {
    name,
    agent: { id: 'claude-code', continuity: 'fresh' },
    trigger: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Kolkata' },
    catchUp: 'skip',
    overlap: 'skip',
    instructions: '',
    skills: [],
    steps: [{ kind: 'notify', id: 'tell', title: 'Hi', body: 'x' }],
    policy: { paths: [], tools: [], commands: [], onAskTimeout: 'deny', askTimeoutMin: 10 },
    retry: { maxAttempts: 0, backoffMin: 5, retryOn: [] },
    limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 24 },
    notify: { onSuccess: false, onFailure: true },
    memory: { keepLastRuns: 20, passPreviousResult: false },
  };
}
function revision(workflowId: string, rev: number, def = definition()): WorkflowRevision {
  const origin = { kind: 'pc' as const };
  return {
    workflowId,
    rev,
    origin,
    definition: def,
    hash: sha(canonicalJson({ workflowId, rev, origin, definition: def })),
    policyHash: sha(canonicalJson(def.policy)),
    createdAt: new Date().toISOString(),
  };
}

/** A fake PC: numbered sync items, like the Local Agent's outbox. */
async function setup(agentVersion = '3.14.0') {
  const u = await createUserWithSession(app.ctx);
  users.push(u.user.id);
  const device = await pairDevice(app, u.cookie);
  let agent = await connectAgent(app, device);
  const hello = async () => {
    await agent.send(createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'pc' }));
  };
  await hello();
  let seq = 0;
  const sync = async (items: Array<Omit<SyncItem, 'seq'>>, opts: { fromSeq?: number } = {}) => {
    const numbered = items.map((i) => ({ ...i, seq: ++seq }));
    agent.sendRaw(
      createEvent('workflow.sync', { fromSeq: opts.fromSeq ?? numbered[0]!.seq, items: numbered }),
    );
    return BackendToAgent.parse(
      await agent.next(
        (m) => m['eventType'] === 'workflow.sync.ack' || m['eventType'] === 'workflow.sync.resync',
      ),
    );
  };
  return {
    user: u,
    device,
    headers: browser(u.cookie),
    get agent() {
      return agent;
    },
    sync,
    setSeq: (n: number) => (seq = n),
    reconnect: async () => {
      agent = await connectAgent(app, device);
      await hello();
      return agent;
    },
    disconnect: async () => {
      agent.ws.close();
      await agent.closed;
      await waitFor(
        async () =>
          (await app.ctx.prisma.device.findUnique({ where: { id: device.deviceId } }))!.status === 'Offline',
      );
    },
  };
}

function wfItems(workflowId: string, rev: WorkflowRevision, state: Partial<RevisionState> = {}) {
  const now = new Date().toISOString();
  return [
    { entity: 'revision', op: 'upsert', key: `${workflowId}:${rev.rev}`, data: rev },
    {
      entity: 'revisionState',
      op: 'upsert',
      key: `${workflowId}:${rev.rev}`,
      data: { workflowId, rev: rev.rev, status: 'pending', changedAt: now, ...state },
    },
    {
      entity: 'workflow',
      op: 'upsert',
      key: workflowId,
      data: {
        workflowId,
        name: rev.definition.name,
        enabled: true,
        activeRev: state.status === 'active' ? rev.rev : null,
        eligibleRev: state.status === 'active' ? null : rev.rev,
        headRev: rev.rev,
        agentId: 'claude-code',
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: null,
        updatedAt: now,
      },
    },
  ] as Array<Omit<SyncItem, 'seq'>>;
}

describe('S2: cloud copy', () => {
  it('applies synced workflows, runs, steps and logs, and serves them with the PC offline', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    const ack = await t.sync(wfItems(wf, rev));
    expect(ack).toMatchObject({ eventType: 'workflow.sync.ack', payload: { seq: 3 } });
    const runId = randomUUID();
    const started = new Date().toISOString();
    const ack2 = await t.sync([
      {
        entity: 'run',
        op: 'upsert',
        key: runId,
        data: {
          runId,
          workflowId: wf,
          rev: 1,
          revHash: rev.hash,
          trigger: { kind: 'manual' },
          status: 'succeeded',
          failureCode: 'policy_denied',
          failureDetail: 'Some actions were not allowed or not approved: pa_notion.notion-update-page.',
          startedAt: started,
          endedAt: started,
        },
      },
      {
        entity: 'step',
        op: 'upsert',
        key: `${runId}:tell:1`,
        data: {
          runId,
          stepId: 'tell',
          attempt: 1,
          kind: 'notify',
          status: 'succeeded',
          startedAt: started,
          endedAt: started,
          output: { title: 'Hi' },
        },
      },
      {
        entity: 'log',
        op: 'upsert',
        key: `${runId}:0`,
        data: { runId, seq: 0, at: started, kind: 'run.started', data: { rev: 1 } },
      },
    ]);
    expect(ack2.payload).toMatchObject({ seq: 6 });
    expect('rejected' in ack2.payload && ack2.payload.rejected).toBeFalsy();

    await t.disconnect();
    const list = await app.app.inject({ method: 'GET', url: '/workflows', headers: t.headers });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.devices[0]).toMatchObject({ online: false, supportsWorkflows: true });
    expect(body.devices[0].lastSyncedAt).toBeTruthy();
    expect(body.workflows).toHaveLength(1);
    // A run that finished with refused actions shows as an issue on the workflow.
    expect(body.workflows[0].lastRunIssue).toMatch(/notion-update-page/);
    const detail = (
      await app.app.inject({ method: 'GET', url: `/workflows/${wf}`, headers: t.headers })
    ).json();
    expect(detail.revisions[0]).toMatchObject({ rev: 1, hash: rev.hash, state: { status: 'pending' } });
    expect(detail.workflow.lastRunIssue).toMatch(/notion-update-page/);
    const runs = (
      await app.app.inject({ method: 'GET', url: `/workflows/${wf}/runs`, headers: t.headers })
    ).json();
    expect(runs.runs[0]).toMatchObject({ runId, status: 'succeeded' });
    const run = (
      await app.app.inject({ method: 'GET', url: `/workflows/runs/${runId}`, headers: t.headers })
    ).json();
    expect(run.steps[0]).toMatchObject({ stepId: 'tell', output: { title: 'Hi' } });
    expect(run.logs[0]).toMatchObject({ kind: 'run.started' });
    expect(run.device.online).toBe(false);
  });

  it('refuses changed revisions, foreign workflows and bad hashes, and asks for a resync after a gap', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev));
    const forged = { ...revision(wf, 1, definition('Changed')) };
    const r1 = await t.sync([{ entity: 'revision', op: 'upsert', key: `${wf}:1`, data: forged }]);
    expect(r1.payload).toMatchObject({ rejected: [{ error: 'revisions are immutable' }] });
    const badHash = { ...revision(wf, 2), hash: 'f'.repeat(64) };
    const r2 = await t.sync([{ entity: 'revision', op: 'upsert', key: `${wf}:2`, data: badHash }]);
    expect(r2.payload).toMatchObject({ rejected: [{ error: 'revision hash mismatch' }] });
    // Another PC can't write to this workflow.
    const other = await setup();
    const r3 = await other.sync([
      { entity: 'revision', op: 'upsert', key: `${wf}:3`, data: revision(wf, 3) },
    ]);
    expect(r3.payload).toMatchObject({ rejected: [{ error: 'workflow belongs to another device' }] });
    // A gap: the cloud asks for a full resync and forgets its position.
    t.setSeq(50);
    const gap = await t.sync([{ entity: 'workflow', op: 'tombstone', key: randomUUID() }]);
    expect(gap.eventType).toBe('workflow.sync.resync');
    expect(
      (await app.ctx.prisma.device.findUnique({ where: { id: t.device.deviceId } }))!.workflowSyncSeq,
    ).toBe(0);
  });

  it('a resync rebuilds an empty cloud copy', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev, { status: 'active' }));
    await app.ctx.prisma.workflow.deleteMany({ where: { deviceId: t.device.deviceId } });
    await app.ctx.prisma.device.update({ where: { id: t.device.deviceId }, data: { workflowSyncSeq: 0 } });
    t.setSeq(0);
    const ack = await t.sync(wfItems(wf, rev, { status: 'active' }));
    expect(ack.payload).toMatchObject({ seq: 3 });
    const w = await app.ctx.prisma.workflow.findUnique({ where: { id: wf } });
    expect(w).toMatchObject({ activeRev: 1, name: 'Daily inbox check' });
  });

  it('no client route writes the tables the PC owns', async () => {
    const t = await setup();
    const wf = randomUUID();
    await t.sync(wfItems(wf, revision(wf, 1)));
    const id = wf;
    for (const [method, url] of [
      ['POST', '/workflows'],
      ['PUT', `/workflows/${id}`],
      ['PATCH', `/workflows/${id}`],
      ['DELETE', `/workflows/${id}`],
      ['POST', `/workflows/${id}/revisions`],
      ['PUT', `/workflows/${id}/revisions/1`],
      ['POST', `/workflows/${id}/runs`],
      ['DELETE', `/workflows/runs/${randomUUID()}`],
    ] as const) {
      const r = await app.app.inject({ method, url, headers: t.headers, payload: { name: 'hacked' } });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await app.ctx.prisma.workflow.findUnique({ where: { id } }))!.name).toBe('Daily inbox check');
  });

  it('deletes cloud history past retention and keeps definitions', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev));
    const old = randomUUID();
    const fresh = randomUUID();
    const longAgo = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const now = new Date().toISOString();
    await t.sync([
      {
        entity: 'run',
        op: 'upsert',
        key: old,
        data: {
          runId: old,
          workflowId: wf,
          rev: 1,
          revHash: rev.hash,
          trigger: { kind: 'manual' },
          status: 'succeeded',
          startedAt: longAgo,
        },
      },
      {
        entity: 'run',
        op: 'upsert',
        key: fresh,
        data: {
          runId: fresh,
          workflowId: wf,
          rev: 1,
          revHash: rev.hash,
          trigger: { kind: 'manual' },
          status: 'succeeded',
          startedAt: now,
        },
      },
    ]);
    await pruneWorkflowHistory(app.ctx);
    expect(await app.ctx.prisma.workflowRun.findUnique({ where: { id: old } })).toBeNull();
    expect(await app.ctx.prisma.workflowRun.findUnique({ where: { id: fresh } })).not.toBeNull();
    expect(await app.ctx.prisma.workflowRevision.count({ where: { workflowId: wf } })).toBe(1);
  });
});

describe('provider independence', () => {
  it('syncs and lists a workflow with no AI agent', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1, { ...definition('No AI'), agent: null });
    const items = wfItems(wf, rev).map((i) =>
      i.entity === 'workflow' ? { ...i, data: { ...(i.data as object), agentId: null } } : i,
    );
    const ack = await t.sync(items);
    expect('rejected' in ack.payload && ack.payload.rejected).toBeFalsy();
    const list = (await app.app.inject({ method: 'GET', url: '/workflows', headers: t.headers })).json();
    expect(list.workflows[0]).toMatchObject({ name: 'No AI', agentId: null });
  });
});

describe('S2: drafts (D4)', () => {
  const draftBody = (name: string) => ({ definition: definition(name) });

  it('offline edits become pending drafts; the PC claims them on reconnect and its result is kept', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev, { status: 'active' }));
    await t.disconnect();

    const id = randomUUID();
    const created = await app.app.inject({
      method: 'POST',
      url: '/workflows/drafts',
      headers: t.headers,
      payload: {
        draftId: id,
        deviceId: t.device.deviceId,
        workflowId: wf,
        baseRev: 1,
        baseRevHash: rev.hash,
        body: draftBody('Edited offline'),
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().draft).toMatchObject({ status: 'pending', version: 1 });
    // The active workflow is untouched.
    expect((await app.ctx.prisma.workflow.findUnique({ where: { id: wf } }))!).toMatchObject({
      activeRev: 1,
      name: 'Daily inbox check',
    });

    const agent = await t.reconnect();
    const state = BackendToAgent.parse(await agent.next((m) => m['eventType'] === 'workflow.sync.state'));
    expect(state.payload).toMatchObject({ ackedSeq: 3 });
    const pending = BackendToAgent.parse(
      await agent.next((m) => m['eventType'] === 'workflow.drafts.pending'),
    );
    expect(pending.payload).toMatchObject({
      items: [{ draftId: id, version: 1, workflowId: wf, baseRev: 1 }],
    });

    agent.sendRaw(createEvent('workflow.draft.claim', { draftId: id, version: 1 }));
    const content = BackendToAgent.parse(
      await agent.next((m) => m['eventType'] === 'workflow.draft.content'),
    );
    if (content.eventType !== 'workflow.draft.content' || !('claimToken' in content.payload))
      throw new Error('no claim');
    const claimToken = content.payload.claimToken;
    // While the PC checks it, edits are refused.
    const busy = await app.app.inject({
      method: 'PUT',
      url: `/workflows/drafts/${id}`,
      headers: { ...t.headers, 'if-match': '1' },
      payload: { body: draftBody('x') },
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe('being_checked');

    // A forged token is refused; the real result is kept.
    const rev2 = revision(wf, 2, definition('Edited offline'));
    const bad = await t.sync([
      {
        entity: 'draftResult',
        op: 'upsert',
        key: id,
        data: {
          draftId: id,
          version: 1,
          claimToken: 'x'.repeat(32),
          outcome: 'accepted',
          workflowId: wf,
          rev: 2,
          revHash: rev2.hash,
        },
      },
    ]);
    expect(bad.payload).toMatchObject({ rejected: [{ error: 'stale draft result' }] });
    const ok = await t.sync([
      ...wfItems(wf, rev2),
      {
        entity: 'draftResult',
        op: 'upsert',
        key: id,
        data: {
          draftId: id,
          version: 1,
          claimToken,
          outcome: 'accepted',
          workflowId: wf,
          rev: 2,
          revHash: rev2.hash,
        },
      },
    ]);
    expect('rejected' in ok.payload && ok.payload.rejected).toBeFalsy();
    const draft = (
      await app.app.inject({ method: 'GET', url: `/workflows/drafts?workflowId=${wf}`, headers: t.headers })
    ).json().drafts[0];
    expect(draft).toMatchObject({ status: 'accepted', result: { outcome: 'accepted', rev: 2 } });
    expect(draft.result.claimToken).toBeUndefined();
    // Still not active: rev 2 waits for approval.
    expect((await app.ctx.prisma.workflow.findUnique({ where: { id: wf } }))!).toMatchObject({
      activeRev: null,
      eligibleRev: 2,
    });
  });

  it('keeps rejected and conflicting drafts with their errors, and never overwrites a concurrent edit', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev, { status: 'active' }));
    const mk = async (name: string) => {
      const id = randomUUID();
      const r = await app.app.inject({
        method: 'POST',
        url: '/workflows/drafts',
        headers: t.headers,
        payload: {
          draftId: id,
          deviceId: t.device.deviceId,
          workflowId: wf,
          baseRev: 1,
          baseRevHash: rev.hash,
          body: draftBody(name),
        },
      });
      expect(r.statusCode).toBe(201);
      return id;
    };
    const a = await mk('A');
    const b = await mk('B');
    // Two edits of draft B with the same version: the second is refused with the current copy.
    const put1 = await app.app.inject({
      method: 'PUT',
      url: `/workflows/drafts/${b}`,
      headers: { ...t.headers, 'if-match': '1' },
      payload: { body: draftBody('B1') },
    });
    expect(put1.statusCode).toBe(200);
    const put2 = await app.app.inject({
      method: 'PUT',
      url: `/workflows/drafts/${b}`,
      headers: { ...t.headers, 'if-match': '1' },
      payload: { body: draftBody('B2') },
    });
    expect(put2.statusCode).toBe(409);
    expect(put2.json()).toMatchObject({ error: 'version_conflict', current: { version: 2 } });
    const noMatch = await app.app.inject({
      method: 'PUT',
      url: `/workflows/drafts/${b}`,
      headers: t.headers,
      payload: { body: draftBody('B3') },
    });
    expect(noMatch.statusCode).toBe(428);

    const claim = async (id: string, version: number) => {
      t.agent.sendRaw(createEvent('workflow.draft.claim', { draftId: id, version }));
      const c = BackendToAgent.parse(
        await t.agent.next(
          (m) =>
            m['eventType'] === 'workflow.draft.content' &&
            (m['payload'] as { draftId: string }).draftId === id,
        ),
      );
      if (c.eventType !== 'workflow.draft.content' || !('claimToken' in c.payload))
        throw new Error('claim failed');
      return c.payload.claimToken;
    };
    const ta = await claim(a, 1);
    const rev2 = revision(wf, 2, definition('A'));
    await t.sync([
      ...wfItems(wf, rev2),
      {
        entity: 'draftResult',
        op: 'upsert',
        key: a,
        data: {
          draftId: a,
          version: 1,
          claimToken: ta,
          outcome: 'accepted',
          workflowId: wf,
          rev: 2,
          revHash: rev2.hash,
        },
      },
    ]);
    const tb = await claim(b, 2);
    await t.sync([
      {
        entity: 'draftResult',
        op: 'upsert',
        key: b,
        data: {
          draftId: b,
          version: 2,
          claimToken: tb,
          outcome: 'conflict',
          currentRev: 2,
          currentRevHash: rev2.hash,
        },
      },
    ]);
    const c = await mk('C');
    const tc = await claim(c, 1);
    await t.sync([
      {
        entity: 'draftResult',
        op: 'upsert',
        key: c,
        data: {
          draftId: c,
          version: 1,
          claimToken: tc,
          outcome: 'rejected',
          errors: [{ path: 'policy.paths.0', code: 'path_not_allowed', message: 'Not allowed on this PC.' }],
        },
      },
    ]);

    const drafts = (
      await app.app.inject({ method: 'GET', url: `/workflows/drafts?workflowId=${wf}`, headers: t.headers })
    ).json().drafts as Array<{ draftId: string; status: string; result: { errors?: unknown[] } | null }>;
    const by = (id: string) => drafts.find((d) => d.draftId === id)!;
    expect(by(a).status).toBe('accepted');
    expect(by(b).status).toBe('conflict');
    expect(by(c)).toMatchObject({ status: 'rejected', result: { errors: [{ code: 'path_not_allowed' }] } });

    // Rebase B onto rev 2: a new pending draft; B stays, superseded and linked.
    const nb = randomUUID();
    const reb = await app.app.inject({
      method: 'POST',
      url: `/workflows/drafts/${b}/rebase`,
      headers: t.headers,
      payload: { newDraftId: nb, onRev: 2, onRevHash: rev2.hash },
    });
    expect(reb.statusCode).toBe(201);
    const after = await app.ctx.prisma.workflowDraft.findUnique({ where: { id: b } });
    expect(after).toMatchObject({ status: 'superseded', supersededBy: nb });
    // Rejected C is edited (back to pending), then discarded explicitly.
    const fix = await app.app.inject({
      method: 'PUT',
      url: `/workflows/drafts/${c}`,
      headers: { ...t.headers, 'if-match': '1' },
      payload: { body: draftBody('C fixed') },
    });
    expect(fix.json().draft).toMatchObject({ status: 'pending', result: null });
    const gone = await app.app.inject({
      method: 'POST',
      url: `/workflows/drafts/${c}/discard`,
      headers: t.headers,
    });
    expect(gone.json().draft.status).toBe('withdrawn');
  });

  it('orphans open drafts of a workflow deleted on the PC, and releases expired claims', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev, { status: 'active' }));
    const id = randomUUID();
    await app.app.inject({
      method: 'POST',
      url: '/workflows/drafts',
      headers: t.headers,
      payload: {
        draftId: id,
        deviceId: t.device.deviceId,
        workflowId: wf,
        baseRev: 1,
        baseRevHash: rev.hash,
        body: draftBody('x'),
      },
    });
    await t.sync([{ entity: 'workflow', op: 'tombstone', key: wf }]);
    expect((await app.ctx.prisma.workflowDraft.findUnique({ where: { id } }))!.status).toBe('orphaned');

    const n = randomUUID();
    await app.app.inject({
      method: 'POST',
      url: '/workflows/drafts',
      headers: t.headers,
      payload: { draftId: n, deviceId: t.device.deviceId, body: draftBody('new one') },
    });
    t.agent.sendRaw(createEvent('workflow.draft.claim', { draftId: n, version: 1 }));
    await t.agent.next((m) => m['eventType'] === 'workflow.draft.content');
    await app.ctx.prisma.workflowDraft.update({
      where: { id: n },
      data: { leaseUntil: new Date(Date.now() - 1000) },
    });
    const { releaseExpiredClaims } = await import('../src/workflows/service.js');
    await releaseExpiredClaims({
      ...app.ctx,
      bus: { publish: async () => undefined, close: async () => undefined },
    } as never);
    expect((await app.ctx.prisma.workflowDraft.findUnique({ where: { id: n } }))!).toMatchObject({
      status: 'pending',
      claimToken: null,
    });
  });
});

describe('final review fixes (API)', () => {
  it('a rebase never retires a draft the PC is checking, and never reuses a draft id', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev, { status: 'active' }));
    const id = randomUUID();
    await app.app.inject({
      method: 'POST',
      url: '/workflows/drafts',
      headers: t.headers,
      payload: {
        draftId: id,
        deviceId: t.device.deviceId,
        workflowId: wf,
        baseRev: 1,
        baseRevHash: rev.hash,
        body: { definition: definition('x') },
      },
    });
    t.agent.sendRaw(createEvent('workflow.draft.claim', { draftId: id, version: 1 }));
    await t.agent.next((m) => m['eventType'] === 'workflow.draft.content');
    const r = await app.app.inject({
      method: 'POST',
      url: `/workflows/drafts/${id}/rebase`,
      headers: t.headers,
      payload: { newDraftId: randomUUID(), onRev: 1, onRevHash: rev.hash },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('being_checked');
    expect((await app.ctx.prisma.workflowDraft.findUnique({ where: { id } }))!.status).toBe('claimed');
    const other = randomUUID();
    await app.app.inject({
      method: 'POST',
      url: '/workflows/drafts',
      headers: t.headers,
      payload: {
        draftId: other,
        deviceId: t.device.deviceId,
        workflowId: wf,
        baseRev: 1,
        baseRevHash: rev.hash,
        body: { definition: definition('y') },
      },
    });
    const taken = await app.app.inject({
      method: 'POST',
      url: `/workflows/drafts/${other}/rebase`,
      headers: t.headers,
      payload: { newDraftId: id, onRev: 1, onRevHash: rev.hash },
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe('draft_id_taken');
    expect((await app.ctx.prisma.workflowDraft.findUnique({ where: { id: other } }))!.status).toBe('pending');
  });

  it('the same sync batch sent twice at once is applied once, without errors', async () => {
    const t = await setup();
    const wf = randomUUID();
    const items = wfItems(wf, revision(wf, 1)).map((item, i) => ({ ...item, seq: i + 1 }));
    const frame = () => createEvent('workflow.sync', { fromSeq: 1, items });
    t.agent.sendRaw(frame());
    t.agent.sendRaw(frame());
    const a = BackendToAgent.parse(await t.agent.next((m) => m['eventType'] === 'workflow.sync.ack'));
    const b = BackendToAgent.parse(await t.agent.next((m) => m['eventType'] === 'workflow.sync.ack'));
    for (const ack of [a, b]) {
      expect(ack.payload).toMatchObject({ seq: 3 });
      expect('rejected' in ack.payload && ack.payload.rejected).toBeFalsy();
    }
    expect(await app.ctx.prisma.workflowRevision.count({ where: { workflowId: wf } })).toBe(1);
  });
});

describe('S2: requests and run approvals', () => {
  it('relays requests only while the PC is online', async () => {
    const t = await setup();
    const wf = randomUUID();
    const rev = revision(wf, 1);
    await t.sync(wfItems(wf, rev));
    const pending = app.app.inject({
      method: 'POST',
      url: `/workflows/${wf}/request`,
      headers: t.headers,
      payload: { op: 'approveRevision', rev: 1, revHash: rev.hash, policyHash: rev.policyHash },
    });
    const req = BackendToAgent.parse(await t.agent.next((m) => m['eventType'] === 'workflow.request'));
    if (req.eventType !== 'workflow.request') throw new Error('no request');
    expect(req.payload.request).toMatchObject({ op: 'approveRevision', rev: 1 });
    t.agent.sendRaw(
      createEvent('workflow.response', {
        requestId: req.payload.requestId,
        ok: false,
        error: 'stale_approval',
        eligibleRev: 2,
      }),
    );
    const r = await pending;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'stale_approval', eligibleRev: 2 });

    await t.disconnect();
    const off = await app.app.inject({
      method: 'POST',
      url: `/workflows/${wf}/request`,
      headers: t.headers,
      payload: { op: 'runNow' },
    });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toBe('device_offline');
  });

  it('stores a run approval, needs the PC online to decide, and applies the PC ack', async () => {
    const t = await setup();
    const wf = randomUUID();
    await t.sync(wfItems(wf, revision(wf, 1)));
    const requestId = randomUUID();
    await t.agent.send(
      createEvent('workflow.ask', {
        requestId,
        runId: randomUUID(),
        workflowId: wf,
        workflowName: 'Daily inbox check',
        kind: 'tool',
        tool: 'pa_gmail.trash_message',
        message: 'Allow pa_gmail.trash_message?',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    const asks = (await app.app.inject({ method: 'GET', url: '/workflows/asks', headers: t.headers })).json()
      .asks;
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ tool: 'pa_gmail.trash_message', status: 'Pending' });
    expect(
      await app.ctx.prisma.notification.count({
        where: { userId: t.user.user.id, type: 'permission_required' },
      }),
    ).toBe(1);
    const decide = await app.app.inject({
      method: 'POST',
      url: `/workflows/asks/${asks[0].askId}/decide`,
      headers: t.headers,
      payload: { decision: 'allow' },
    });
    expect(decide.statusCode).toBe(200);
    const d = BackendToAgent.parse(await t.agent.next((m) => m['eventType'] === 'workflow.ask.decision'));
    expect(d.payload).toMatchObject({ requestId, decision: 'allow' });
    const again = await app.app.inject({
      method: 'POST',
      url: `/workflows/asks/${asks[0].askId}/decide`,
      headers: t.headers,
      payload: { decision: 'deny' },
    });
    expect(again.statusCode).toBe(409);
    await t.agent.send(createEvent('workflow.ask.ack', { requestId, result: 'applied' }));
    expect((await app.ctx.prisma.workflowAsk.findUnique({ where: { id: asks[0].askId } }))!.status).toBe(
      'Approved',
    );
  });

  it('notifies from a run and refuses decisions while the PC is offline', async () => {
    const t = await setup();
    const wf = randomUUID();
    await t.sync(wfItems(wf, revision(wf, 1)));
    await t.agent.send(
      createEvent('workflow.notify', {
        runId: randomUUID(),
        workflowId: wf,
        kind: 'failed',
        title: 'Daily inbox check: failed',
        body: 'Reason: timeout',
      }),
    );
    expect(
      await app.ctx.prisma.notification.count({ where: { userId: t.user.user.id, type: 'workflow_failed' } }),
    ).toBe(1);
    const requestId = randomUUID();
    await t.agent.send(
      createEvent('workflow.ask', {
        requestId,
        runId: randomUUID(),
        workflowId: wf,
        workflowName: 'x',
        kind: 'step',
        message: 'Go?',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    await t.disconnect();
    const ask = await app.ctx.prisma.workflowAsk.findFirstOrThrow({ where: { requestId } });
    const r = await app.app.inject({
      method: 'POST',
      url: `/workflows/asks/${ask.id}/decide`,
      headers: t.headers,
      payload: { decision: 'allow' },
    });
    expect(r.statusCode).toBe(409);
    expect((await app.ctx.prisma.workflowAsk.findUnique({ where: { id: ask.id } }))!.decision).toBeNull();
  });

  it('keeps a sensitive tool preview only while the approval is pending (owner decision 2026-12-17)', async () => {
    const t = await setup();
    const wf = randomUUID();
    await t.sync(wfItems(wf, revision(wf, 1)));
    const preview = {
      integration: 'gmail',
      integrationName: 'Gmail',
      tool: 'send_message',
      action: 'send an email',
      sensitive: true,
      kind: 'tool' as const,
      fields: [
        { label: 'To', value: 'boss@example.com' },
        { label: 'Subject', value: 'Quarterly numbers secret' },
        { label: 'Body', value: 'The numbers are attached here.' },
      ],
    };
    const ask = async (expiresInMs = 600_000) => {
      const requestId = randomUUID();
      await t.agent.send(
        createEvent('workflow.ask', {
          requestId,
          runId: randomUUID(),
          workflowId: wf,
          workflowName: 'Mailer',
          kind: 'tool',
          tool: 'pa_gmail.send_message',
          message: 'Allow pa_gmail.send_message?',
          preview,
          expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
        }),
      );
      await expect
        .poll(() => app.ctx.prisma.workflowAsk.count({ where: { requestId } }), { timeout: 5000 })
        .toBe(1);
      return app.ctx.prisma.workflowAsk.findFirstOrThrow({ where: { requestId } });
    };
    const list = async (status = 'Pending') =>
      (
        await app.app.inject({ method: 'GET', url: `/workflows/asks?status=${status}`, headers: t.headers })
      ).json().asks as Array<{ askId: string; preview: unknown }>;
    const stored = async (id: string) =>
      (await app.ctx.prisma.workflowAsk.findUniqueOrThrow({ where: { id } })).preview;

    // 1. Pending: shown, and stored on the approval only.
    const a1 = await ask();
    expect((await list()).find((x) => x.askId === a1.id)?.preview).toEqual(preview);
    // Never in the notification or push text.
    const notes = await app.ctx.prisma.notification.findMany({ where: { userId: t.user.user.id } });
    expect(JSON.stringify(notes)).not.toContain('boss@example.com');
    expect(JSON.stringify(notes)).not.toContain('Quarterly');

    // 2. Decided: gone at once, before the PC even confirms.
    const d = await app.app.inject({
      method: 'POST',
      url: `/workflows/asks/${a1.id}/decide`,
      headers: t.headers,
      payload: { decision: 'deny' },
    });
    expect(d.statusCode).toBe(200);
    expect(await stored(a1.id)).toBeNull();
    expect((await list('all')).find((x) => x.askId === a1.id)?.preview).toBeNull();
    const audits = await app.ctx.prisma.auditLog.findMany({ where: { userId: t.user.user.id } });
    expect(JSON.stringify(audits)).not.toContain('boss@example.com');

    // 3. Closed by the PC (run cancelled): gone.
    const a2 = await ask();
    await t.agent.send(createEvent('workflow.ask.closed', { requestId: a2.requestId, reason: 'cancelled' }));
    await expect.poll(() => stored(a2.id), { timeout: 5000 }).toBeNull();

    // 4. Expired: not served once past its expiry, then removed by the expiry job.
    const a3 = await ask(400);
    await new Promise((r) => setTimeout(r, 600));
    expect((await list('all')).find((x) => x.askId === a3.id)?.preview).toBeNull();
    const quietBus = { publish: async () => undefined, on: () => undefined, close: async () => undefined };
    await expireAsks({ ...app.ctx, bus: quietBus });
    expect(await stored(a3.id)).toBeNull();

    // 5. The sweep: any closed approval that still holds one (a path that missed it).
    const a4 = await ask();
    await app.ctx.prisma.workflowAsk.update({ where: { id: a4.id }, data: { status: 'Cancelled' } });
    expect(await stored(a4.id)).not.toBeNull();
    expect(await clearClosedAskPreviews(app.ctx)).toBeGreaterThanOrEqual(1);
    expect(await stored(a4.id)).toBeNull();

    // 6. After a PC restart: approvals it no longer waits on are cancelled, previews deleted.
    const live = await ask();
    const dead = await ask();
    t.agent.sendRaw(createEvent('workflow.asks.live', { requestIds: [live.requestId] }));
    await expect
      .poll(
        async () => (await app.ctx.prisma.workflowAsk.findUniqueOrThrow({ where: { id: dead.id } })).status,
        {
          timeout: 5000,
        },
      )
      .toBe('Cancelled');
    expect(await stored(dead.id)).toBeNull();
    expect(await stored(live.id)).not.toBeNull();

    // 7. Replayed after it expired: no preview stored, no notification.
    const before = await app.ctx.prisma.notification.count({ where: { userId: t.user.user.id } });
    const lateId = randomUUID();
    await t.agent.send(
      createEvent('workflow.ask', {
        requestId: lateId,
        runId: randomUUID(),
        workflowId: wf,
        workflowName: 'Mailer',
        kind: 'tool',
        tool: 'pa_gmail.send_message',
        message: 'Allow pa_gmail.send_message?',
        preview,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    await expect
      .poll(() => app.ctx.prisma.workflowAsk.count({ where: { requestId: lateId } }), { timeout: 5000 })
      .toBe(1);
    const late = await app.ctx.prisma.workflowAsk.findFirstOrThrow({ where: { requestId: lateId } });
    expect(late.status).toBe('Expired');
    expect(late.preview).toBeNull();
    expect(await app.ctx.prisma.notification.count({ where: { userId: t.user.user.id } })).toBe(before);

    // Never in the run history copy.
    const logs = await app.ctx.prisma.workflowRunLog.findMany({ where: { run: { workflowId: wf } } });
    expect(JSON.stringify(logs)).not.toContain('boss@example.com');
  });

  it('PCs older than the scheduler never get workflow frames', async () => {
    const t = await setup('3.13.4');
    await t.agent.next((m) => m['eventType'] === 'config.update').catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.agent.inbox.some((m) => String(m['eventType']).startsWith('workflow.'))).toBe(false);
  });
});
