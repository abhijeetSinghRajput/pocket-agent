// Approval decisions from the phone, settled exactly once per approval (src/remote-decisions.ts).
// The real ApprovalBroker and ApprovalJournal (on a temp dir); the server side is a recorder of the
// outcomes the PC reports. The server keeps the FIRST report per approval (applyDecisionAck: only a
// Pending approval is closed), so every report for one approval must carry the same result.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalJournal } from '../src/approval-journal.js';
import { ApprovalBroker, type RemoteDecision } from '../src/approvals.js';
import { RemoteDecisions, type DecisionResult } from '../src/remote-decisions.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ALLOW: RemoteDecision = { behavior: 'allow' };
const DENY: RemoteDecision = { behavior: 'deny', message: 'no' };
const A = '0190c1a0-0000-7000-8000-00000000000a';

function pc(home = mkdtempSync(path.join(os.tmpdir(), 'pa-decisions-')), persist = true) {
  if (!dirs.includes(home)) dirs.push(home);
  const broker = new ApprovalBroker();
  const reports: Array<{ approvalId: string; result: DecisionResult; eventId: string }> = [];
  let n = 0;
  const decisions = new RemoteDecisions(
    broker,
    new ApprovalJournal(home),
    (approvalId, result) => {
      const eventId = `ack-${++n}`;
      reports.push({ approvalId, result, eventId });
      return eventId;
    },
    persist,
  );
  const frame = (decision: RemoteDecision = ALLOW, requestId = 'req-1') => ({ approvalId: A, requestId, decision });
  return { home, broker, decisions, reports, frame };
}
/** What the server ends up with: the first report wins. */
const serverOutcome = (reports: Array<{ result: DecisionResult }>) => reports[0]?.result;
const results = (reports: Array<{ result: DecisionResult }>) => [...new Set(reports.map((r) => r.result))];

describe('remote decisions: one outcome per approval', () => {
  it('a copy arriving while the first is held is ignored: applied once, never reported stale', async () => {
    const t = pc();
    t.decisions.arrive(t.frame(), 10_000); // held: the chat has not asked (again) yet
    t.decisions.arrive(t.frame(), 10_000); // re-sent after a reconnect / a bus recovery
    expect(t.reports).toEqual([]);
    expect(await t.broker.wait('req-1', 1_000)).toEqual(ALLOW);
    expect(t.reports.map((r) => r.result)).toEqual(['applied']);
    // Nothing is left that could run it again.
    expect(await t.broker.wait('req-1', 30)).toBeNull();
    expect(t.reports).toHaveLength(1);
  });

  it('many copies around the ask (bus recovery + reconnect): the tool gets it once, every report agrees', async () => {
    const t = pc();
    for (let i = 0; i < 3; i++) t.decisions.arrive(t.frame(), 10_000);
    const first = await t.broker.wait('req-1', 1_000);
    for (let i = 0; i < 2; i++) t.decisions.arrive(t.frame(), 10_000);
    expect(first).toEqual(ALLOW);
    expect(await t.broker.wait('req-1', 30)).toBeNull(); // a second ask gets nothing
    expect(results(t.reports)).toEqual(['applied']);
    expect(serverOutcome(t.reports)).toBe('applied');
  });

  it('a copy after it was applied is confirmed again, not applied again', async () => {
    const t = pc();
    const waiting = t.broker.wait('req-1', 1_000);
    t.decisions.arrive(t.frame(), 30_000);
    expect(await waiting).toEqual(ALLOW);
    t.decisions.arrive(t.frame(), 30_000);
    expect(await t.broker.wait('req-1', 30)).toBeNull();
    expect(t.reports.map((r) => r.result)).toEqual(['applied', 'applied']);
  });

  it('once reported stale (nothing asked in time), a later copy is stale again and never applied', async () => {
    const t = pc();
    t.decisions.arrive(t.frame(), 20); // held 20 ms; nobody asks
    await sleep(60);
    expect(t.reports.map((r) => r.result)).toEqual(['stale']);
    t.decisions.arrive(t.frame(), 10_000); // a copy re-sent before the server had the "stale"
    expect(await t.broker.wait('req-1', 50)).toBeNull(); // the chat asks after all: nothing for it
    expect(results(t.reports)).toEqual(['stale']);
  });

  it('a decision for a request cancelled on the PC is stale at once, and a later ask never gets it', async () => {
    const t = pc();
    const waiting = t.broker.wait('req-1', 10_000);
    t.broker.cancel('req-1'); // answered on the PC / interrupted: the PC reported that outcome
    expect(await waiting).toBeNull();
    t.decisions.arrive(t.frame(), 30_000);
    expect(t.reports.map((r) => r.result)).toEqual(['stale']); // not held for 30 s
    expect(await t.broker.wait('req-1', 50)).toBeNull();
    expect(results(t.reports)).toEqual(['stale']);
  });

  it('a decision for a request that timed out on the PC is stale at once', async () => {
    const t = pc();
    expect(await t.broker.wait('req-1', 10)).toBeNull();
    t.decisions.arrive(t.frame(), 30_000);
    expect(t.reports.map((r) => r.result)).toEqual(['stale']);
  });

  it('a runtime shutting down is not an end: its chat asks again and gets the decision', async () => {
    const t = pc();
    const waiting = t.broker.wait('req-1', 10_000);
    t.broker.cancelAll(); // stop(): the chat keeps waiting in its session host
    expect(await waiting).toBeNull();
    t.decisions.arrive(t.frame(), 10_000);
    expect(t.reports).toEqual([]); // held for the ask
    expect(await t.broker.wait('req-1', 1_000)).toEqual(ALLOW);
    expect(t.reports.map((r) => r.result)).toEqual(['applied']);
  });

  it('a second, different decision for the same approval is ignored: the first wins, as on the server', async () => {
    const t = pc();
    t.decisions.arrive(t.frame(ALLOW), 10_000);
    t.decisions.arrive(t.frame(DENY), 10_000);
    expect(await t.broker.wait('req-1', 1_000)).toEqual(ALLOW);
    t.decisions.arrive(t.frame(DENY), 10_000);
    expect(await t.broker.wait('req-1', 30)).toBeNull();
    expect(results(t.reports)).toEqual(['applied']);
  });
});

describe('remote decisions across a restart of the runtime (journal)', () => {
  it('held when the runtime restarted, re-sent after the reconnect: applied once by the next runtime', async () => {
    const t1 = pc();
    t1.decisions.arrive(t1.frame(), 10_000);
    const onDisk = JSON.parse(readFileSync(path.join(t1.home, 'approval-decisions.json'), 'utf8')) as Record<
      string,
      { state: string }
    >;
    expect(onDisk[A]?.state).toBe('received');
    t1.broker.cancelAll(); // the runtime stops (its held copy goes with it)

    const t2 = pc(t1.home);
    t2.decisions.reconcile(new Set(), 10_000); // held again for the chat's ask
    t2.decisions.arrive(t2.frame(), 10_000); // the server re-sends it on the new connection
    expect(await t2.broker.wait('req-1', 1_000)).toEqual(ALLOW);
    expect(await t2.broker.wait('req-1', 30)).toBeNull();
    expect(t1.reports).toEqual([]);
    expect(t2.reports.map((r) => r.result)).toEqual(['applied']);
  });

  it('reported stale, restarted before the server confirmed: stale again, a re-sent copy is never applied', async () => {
    const t1 = pc();
    t1.decisions.arrive(t1.frame(), 20);
    await sleep(60);
    expect(t1.reports.map((r) => r.result)).toEqual(['stale']);

    const t2 = pc(t1.home);
    t2.decisions.reconcile(new Set(), 10_000);
    t2.decisions.arrive(t2.frame(), 10_000);
    expect(await t2.broker.wait('req-1', 50)).toBeNull(); // the chat asks again: nothing for it
    expect(results([...t1.reports, ...t2.reports])).toEqual(['stale']);
  });

  it('applied, restarted before the server confirmed: confirmed again, not applied again', async () => {
    const t1 = pc();
    const waiting = t1.broker.wait('req-1', 1_000);
    t1.decisions.arrive(t1.frame(), 10_000);
    expect(await waiting).toEqual(ALLOW);

    const t2 = pc(t1.home);
    t2.decisions.reconcile(new Set(), 10_000);
    t2.decisions.arrive(t2.frame(), 10_000);
    expect(await t2.broker.wait('req-1', 30)).toBeNull();
    expect(results([...t1.reports, ...t2.reports])).toEqual(['applied']);
  });

  it('the server confirmed the outcome: it leaves the journal', () => {
    const t = pc();
    t.decisions.arrive(t.frame(), 0); // nothing waits: stale now
    expect(t.reports.map((r) => r.result)).toEqual(['stale']);
    t.decisions.confirmed(t.reports[0]!.eventId);
    expect(JSON.parse(readFileSync(path.join(t.home, 'approval-decisions.json'), 'utf8'))).toEqual({});
  });

  it('a session host had already passed the answer on before the restart: confirmed as applied, once', () => {
    const t1 = pc();
    t1.decisions.arrive(t1.frame(), 10_000);
    t1.broker.cancelAll();
    const t2 = pc(t1.home);
    t2.decisions.reconcile(new Set(['req-1']), 10_000);
    t2.decisions.arrive(t2.frame(), 10_000);
    expect(results(t2.reports)).toEqual(['applied']);
  });
});
