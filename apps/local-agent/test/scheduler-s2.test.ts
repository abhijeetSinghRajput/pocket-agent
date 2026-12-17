import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, type BackendToAgent, type SyncItem } from '@pocket-agent/protocol';
import { checkDraft, type DraftClaim } from '../src/scheduler/drafts.js';
import { WorkflowsFeature } from '../src/scheduler/feature.js';
import { WorkflowStore } from '../src/scheduler/store.js';
import { fitItem, SyncOutbox } from '../src/scheduler/sync.js';
import { approved, definition } from './fixtures/workflows.js';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'pa-wf2-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The cloud's apply rules (apps/api/src/workflows/sync.ts), in memory: contiguous seqs, upserts by key. */
class FakeCloud {
  acked = 0;
  rows = new Map<string, unknown>();
  apply(items: SyncItem[]): { seq: number } | 'resync' {
    const sorted = [...items].sort((a, b) => a.seq - b.seq);
    if (sorted.length && sorted[0]!.seq > this.acked + 1) {
      this.acked = 0;
      return 'resync';
    }
    for (const i of sorted) {
      if (i.seq <= this.acked) continue;
      if (i.seq !== this.acked + 1) break;
      const key = `${i.entity}:${i.key}`;
      if (i.op === 'tombstone') {
        this.rows.delete(key);
        if (i.entity === 'workflow')
          for (const k of [...this.rows.keys()]) if (k.includes(i.key)) this.rows.delete(k);
      } else if (i.entity !== 'draftResult') this.rows.set(key, i.data);
      this.acked = i.seq;
    }
    return { seq: this.acked };
  }
}

async function pcView(store: WorkflowStore) {
  const out = new Map<string, unknown>();
  for await (const c of store.everything()) if (c.op === 'upsert') out.set(`${c.entity}:${c.key}`, c.data);
  return out;
}

describe('S2: sync outbox', () => {
  it('survives restarts and disconnects: the cloud ends up equal to the PC after 50 runs', async () => {
    const cloud = new FakeCloud();
    let online = true;
    let outbox!: SyncOutbox;
    const store = new WorkflowStore(home);
    const deliver = (frame: unknown) => {
      if (!online) return false;
      const f = frame as { payload: { items: SyncItem[] } };
      // Lost on the way back half the time: the PC must resend.
      const r = cloud.apply(f.payload.items);
      const lose = Math.random() < 0.3;
      queueMicrotask(() => {
        if (lose) return;
        if (r === 'resync') void outbox.onResync();
        else void outbox.onAck(r.seq);
      });
      return true;
    };
    const boot = async () => {
      outbox = new SyncOutbox({
        home,
        store,
        send: deliver,
        log: () => undefined,
        now: () => Date.now() + 60_000 * boots++,
      });
      store.onChange = (c) => void outbox.enqueue(c);
      await outbox.load();
      outbox.setOnline(online);
    };
    let boots = 0;
    await boot();
    const wf = await approved(store, definition());
    const { WorkflowRunner } = await import('../src/scheduler/runner.js');
    const runner = new WorkflowRunner({
      store,
      pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
      allowedPath: async () => true,
      callTool: async () => ({ ok: true, output: { count: 1 } }),
      askUser: async () => 'allow',
      notify: () => undefined,
      progress: () => undefined,
      adapters: new Map(),
      runServers: async () => ({ servers: [], release: () => undefined }),
      log: () => undefined,
    });
    for (let i = 0; i < 50; i++) {
      if (i % 7 === 3) online = false;
      if (i % 7 === 5) online = true;
      if (i === 25) {
        await outbox!.settle();
        await boot(); // the PC restarts mid-way
        void outbox!.onState(cloud.acked);
      }
      await runner.run(wf.workflowId, { kind: 'manual' });
      await outbox!.settle();
      outbox!.setOnline(online);
    }
    online = true;
    for (let i = 0; i < 200 && outbox!.pending > 0; i++) {
      outbox!.setOnline(true);
      outbox!.flush();
      await new Promise((r) => setTimeout(r, 5));
      await outbox!.settle();
      // A lost ack is retried after the resend delay; the test clock jumps.
      (outbox as unknown as { inflight: null }).inflight = null;
    }
    expect(outbox!.pending).toBe(0);
    const pc = await pcView(store);
    // Runs beyond keepLastRuns were pruned on the PC but stay in the cloud (cloud retention differs).
    for (const [k, v] of pc) expect(cloud.rows.get(k), k).toEqual(v);
  }, 180_000);

  it('rebuilds after the cloud asks, numbered after what the cloud has', async () => {
    const store = new WorkflowStore(home);
    const sent: SyncItem[][] = [];
    const outbox = new SyncOutbox({
      home,
      store,
      send: (f) => (sent.push((f as { payload: { items: SyncItem[] } }).payload.items), true),
      log: () => undefined,
    });
    store.onChange = (c) => void outbox.enqueue(c);
    await outbox.load();
    outbox.setOnline(true);
    await approved(store, definition());
    await outbox.settle();
    await outbox.onAck(5);
    await outbox.onState(2); // the cloud lost items 3..5
    expect(sent.at(-1)![0]!.seq).toBe(3);
    await outbox.onResync();
    expect(sent.at(-1)![0]!.seq).toBe(1);
  });

  it('after a kill between a write and its sync item, the change is queued again on start', async () => {
    const store = new WorkflowStore(home);
    const outbox = new SyncOutbox({ home, store, send: () => true, log: () => undefined });
    store.onChange = (c) => void outbox.enqueue(c);
    await outbox.load();
    const r = await approved(store, definition());
    const runId = crypto.randomUUID();
    await store.createRun({
      runId,
      workflowId: r.workflowId,
      rev: r.rev,
      revHash: r.hash,
      policyHash: r.policyHash,
      skillHashes: [],
      agent: null,
      trigger: { kind: 'manual' },
      createdAt: new Date().toISOString(),
    });
    const base = {
      runId,
      workflowId: r.workflowId,
      rev: r.rev,
      revHash: r.hash,
      trigger: { kind: 'manual' as const },
      startedAt: new Date().toISOString(),
    };
    await store.putRun({ ...base, status: 'running' });
    await outbox.settle();
    // The agent is killed after the run file is written and before its sync item is queued.
    store.onChange = () => undefined;
    await store.putRun({ ...base, status: 'succeeded', endedAt: new Date().toISOString() });

    // Restart: a new outbox over the same folder.
    const after = new SyncOutbox({
      home,
      store: new WorkflowStore(home),
      send: () => true,
      log: () => undefined,
    });
    await after.load();
    expect(await after.recover()).toBeGreaterThan(0);
    const queued = (after as unknown as { queue: SyncItem[] }).queue;
    const last = queued.filter((i) => i.entity === 'run' && i.key === runId).at(-1);
    expect(last?.data).toMatchObject({ status: 'succeeded' });

    // Nothing changed since: a later start queues nothing (files older than the last queued change).
    const old = new Date(Date.now() - 3_600_000);
    for (const d of await readdir(home, { recursive: true, withFileTypes: true }))
      if (d.isFile() && !d.parentPath.includes('sync'))
        await utimes(path.join(d.parentPath, d.name), old, old);
    const again = new SyncOutbox({
      home,
      store: new WorkflowStore(home),
      send: () => true,
      log: () => undefined,
    });
    await again.load();
    expect(await again.recover()).toBe(0);
  });

  it('keeps every item inside one frame', () => {
    const big = 'x'.repeat(300_000);
    const step = fitItem({ entity: 'step', op: 'upsert', key: 'k', data: { output: big, finalText: big } });
    expect(JSON.stringify(step!.data).length).toBeLessThan(130_000);
    expect(fitItem({ entity: 'skill', op: 'upsert', key: 'k', data: { files: { a: big } } })).toBeNull();
  });
});

describe('S2: drafts on the PC', () => {
  const deps = (store: WorkflowStore, allowed = true) => ({
    store,
    allowedPath: async () => allowed,
    integrationIds: async () => ['gmail'],
  });
  const claim = (over: Partial<DraftClaim>): DraftClaim => ({
    draftId: '22222222-2222-4222-8222-222222222222',
    version: 1,
    claimToken: 't'.repeat(32),
    workflowId: null,
    baseRev: null,
    baseRevHash: null,
    body: { definition: definition() },
    ...over,
  });

  it('a valid edit becomes the next pending revision; the active one stays', async () => {
    const store = new WorkflowStore(home);
    const r1 = await approved(store, definition());
    const res = await checkDraft(
      deps(store),
      claim({
        workflowId: r1.workflowId,
        baseRev: 1,
        baseRevHash: r1.hash,
        body: { definition: definition({ name: 'Edited' }) },
      }),
    );
    expect(res).toMatchObject({ outcome: 'accepted', rev: 2 });
    const meta = await store.meta(r1.workflowId);
    expect(meta!.activeRev).toBe(1);
    expect((await store.states(r1.workflowId)).find((s) => s.rev === 2)!.status).toBe('pending');
    expect((await store.revision(r1.workflowId, 2))!.origin).toMatchObject({ kind: 'draft' });
  });

  it('rejects with field errors, reports conflicts on a stale base, and never makes two revisions', async () => {
    const store = new WorkflowStore(home);
    const r1 = await approved(store, definition());
    const bad = await checkDraft(
      deps(store, false),
      claim({
        workflowId: r1.workflowId,
        baseRev: 1,
        baseRevHash: r1.hash,
        body: { definition: definition({ policy: { ...definition().policy, paths: ['C:\\nope'] } }) },
      }),
    );
    expect(bad.outcome).toBe('rejected');
    expect(bad.errors!.map((e) => e.code)).toContain('path_not_allowed');
    const junk = await checkDraft(
      deps(store),
      claim({
        draftId: '33333333-3333-4333-8333-333333333333',
        workflowId: r1.workflowId,
        baseRev: 1,
        baseRevHash: r1.hash,
        body: { definition: { name: '' } },
      }),
    );
    expect(junk.outcome).toBe('rejected');

    const a = claim({
      draftId: '44444444-4444-4444-8444-444444444444',
      workflowId: r1.workflowId,
      baseRev: 1,
      baseRevHash: r1.hash,
      body: { definition: definition({ name: 'A' }) },
    });
    const b = claim({
      draftId: '55555555-5555-4555-8555-555555555555',
      workflowId: r1.workflowId,
      baseRev: 1,
      baseRevHash: r1.hash,
      body: { definition: definition({ name: 'B' }) },
    });
    expect(await checkDraft(deps(store), a)).toMatchObject({ outcome: 'accepted', rev: 2 });
    expect(await checkDraft(deps(store), b)).toMatchObject({ outcome: 'conflict', currentRev: 2 });
    // Same draft again (a lost ack, a new claim): the same result, no rev 3.
    expect(await checkDraft(deps(store), { ...a, claimToken: 'n'.repeat(32) })).toMatchObject({
      outcome: 'accepted',
      rev: 2,
    });
    // Crash after writing the revision but before the ledger: the revision's origin still says so.
    await rm(path.join(home, 'workflows', 'drafts-ledger.json'));
    expect(await checkDraft(deps(store), a)).toMatchObject({ outcome: 'accepted', rev: 2 });
    expect((await store.revisions(r1.workflowId)).length).toBe(2);
  });

  it('a new workflow from a draft gets its id from the PC, and inline skills are stored by hash', async () => {
    const store = new WorkflowStore(home);
    const res = await checkDraft(
      deps(store),
      claim({
        body: {
          definition: { ...definition(), skills: [{ name: 'triage', sha256: '0'.repeat(64) }] },
          skillFiles: [{ name: 'triage', files: { 'SKILL.md': '# Triage' } }],
        },
      }),
    );
    expect(res.outcome).toBe('accepted');
    const rev = await store.revision(res.workflowId!, 1);
    expect(rev!.definition.skills[0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(rev!.definition.skills[0]!.sha256).not.toBe('0'.repeat(64));
    expect((await store.skill('triage', rev!.definition.skills[0]!.sha256))!.files['SKILL.md']).toBe(
      '# Triage',
    );
  });
});

describe('S2: requests from the app and run approvals', () => {
  function feature(remoteApproval = true) {
    const sent: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
    const f = new WorkflowsFeature({
      home,
      log: () => undefined,
      send: (fr) => (sent.push(fr as never), true),
      sendReliable: (fr) => sent.push(fr as never),
      pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval }),
      allowedPath: async () => true,
      integrationIds: async () => ['gmail'],
      callTool: async () => ({ ok: true, output: {} }),
      runServers: async () => ({ servers: [], release: () => undefined }),
      adapters: new Map(),
      agentVersion: '3.14.0',
    });
    return { f, sent };
  }
  const req = (request: Record<string, unknown>) =>
    createEvent('workflow.request', {
      requestId: crypto.randomUUID(),
      by: { userId: 'u1' },
      request,
    }) as BackendToAgent;

  it('approves only the eligible revision with matching hashes', async () => {
    const { f, sent } = feature();
    const c = await f.store.createRevision({ definition: definition(), origin: { kind: 'pc' } });
    if (!c.ok) throw new Error('create');
    const r = c.revision;
    await f.handle(
      req({
        op: 'approveRevision',
        workflowId: r.workflowId,
        rev: 1,
        revHash: 'f'.repeat(64),
        policyHash: r.policyHash,
      }),
    );
    expect(sent.at(-1)!.payload).toMatchObject({ ok: false, error: 'stale_approval', eligibleRev: 1 });
    await f.handle(
      req({
        op: 'approveRevision',
        workflowId: r.workflowId,
        rev: 1,
        revHash: r.hash,
        policyHash: r.policyHash,
      }),
    );
    expect(sent.at(-1)!.payload).toMatchObject({ ok: true, eligibleRev: null });
    expect((await f.store.meta(r.workflowId))!.activeRev).toBe(1);
    const approval = (await f.store.states(r.workflowId))[0]!.approval!;
    expect(approval).toMatchObject({
      revHash: r.hash,
      policyHash: r.policyHash,
      approvedBy: { userId: 'u1' },
    });
  });

  it('asks the phone, applies the decision once, and denies when remote approval is off', async () => {
    const { f, sent } = feature();
    const pending = f.askUser(
      { runId: crypto.randomUUID(), workflowId: crypto.randomUUID() },
      { kind: 'step', message: 'Go?', timeoutMs: 5_000, title: 'W' },
    );
    await new Promise((r) => setTimeout(r, 10));
    const ask = sent.find((s) => s.eventType === 'workflow.ask')!;
    await f.handle(
      createEvent('workflow.ask.decision', {
        requestId: ask.payload['requestId'] as string,
        decision: 'allow',
        decidedBy: 'u1',
      }) as BackendToAgent,
    );
    expect(await pending).toBe('allow');
    expect(sent.at(-1)).toMatchObject({ eventType: 'workflow.ask.ack', payload: { result: 'applied' } });
    // A late second decision is stale.
    await f.handle(
      createEvent('workflow.ask.decision', {
        requestId: ask.payload['requestId'] as string,
        decision: 'deny',
        decidedBy: 'u1',
      }) as BackendToAgent,
    );
    expect(sent.at(-1)).toMatchObject({ eventType: 'workflow.ask.ack', payload: { result: 'stale' } });

    const off = feature(false);
    expect(
      await off.f.askUser(
        { runId: crypto.randomUUID(), workflowId: crypto.randomUUID() },
        { kind: 'step', message: 'Go?', timeoutMs: 5_000, title: 'W' },
      ),
    ).toBe('deny');
    expect(off.sent.some((s) => s.eventType === 'workflow.ask')).toBe(false);
  });

  it('Run now is refused while scheduled runs are off, and a timeout closes the ask', async () => {
    const { f, sent } = feature();
    const r = await approved(f.store, definition());
    const ff = new WorkflowsFeature({
      ...(f as unknown as { deps: ConstructorParameters<typeof WorkflowsFeature>[0] }).deps,
      pcPolicy: async () => ({ workflowsEnabled: false, remoteApproval: true }),
    });
    await ff.handle(req({ op: 'runNow', workflowId: r.workflowId }));
    expect(sent.at(-1)!.payload).toMatchObject({ ok: false, error: 'workflows_disabled' });
    const t = f.askUser(
      { runId: crypto.randomUUID(), workflowId: r.workflowId },
      { kind: 'step', message: 'Go?', timeoutMs: 30, title: 'W' },
    );
    expect(await t).toBe('timeout');
    expect(sent.at(-1)).toMatchObject({ eventType: 'workflow.ask.closed', payload: { reason: 'timeout' } });
  });
});
