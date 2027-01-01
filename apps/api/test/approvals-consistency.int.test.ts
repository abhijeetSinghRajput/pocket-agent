// Approvals and their notifications under concurrency, duplicates, failed saves and retried saves
// (1 Jan 2027: PR #24 merged onto the bus fix; an approval's notification is marked read only after
// the save that closed it committed). Invariants checked everywhere:
//   - a closed approval's notification is read; an open one's is not;
//   - each close happens once (one status change, one audit entry, one app event);
//   - a save that failed changed nothing and marked nothing read.
import { ApprovalListResponse, createEvent, type BackendToWeb } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resendDecisions } from '../src/approvals/service.js';
import { retryWriteConflicts } from '../src/db/write-conflicts.js';
import { createBus } from '../src/realtime/bus.js';
import { Prisma, type PrismaClient } from '../src/generated/prisma/client.js';
import { ingestSessionEvent, isSessionEvent } from '../src/sessions/ingest.js';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

let t: TestApp;
const users: string[] = [];
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(async () => {
  for (const id of users) await deleteUser(t.ctx, id);
  await t.close();
});

async function setup() {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  const ext = `sess-${randomUUID()}`;
  await agent.send(sessionStarted(ext, { mode: 'managed', projectName: 'checkout' }));
  return { ...u, ...d, agent, ext };
}
type S = Awaited<ReturnType<typeof setup>>;

const requested = (s: S, requestId: string) =>
  createEvent(
    'agent.permission.requested',
    {
      toolUseId: requestId,
      toolName: 'Bash',
      input: '{"command":"npm publish"}',
      requestId,
      awaitingRemote: true,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    },
    { sessionId: s.ext },
  );
const resolved = (s: S, requestId: string, outcome: 'cancelled' | 'timeout' | 'local' = 'cancelled') =>
  createEvent('agent.permission.resolved', { requestId, outcome }, { sessionId: s.ext });
const ackDecision = (approvalId: string, result: 'applied' | 'stale') =>
  createEvent('approval.decision.ack', { approvalId, result });
const decide = (s: S, id: string, decision: 'allow' | 'deny') =>
  t.app.inject({ method: 'POST', url: `/approvals/${id}/decision`, headers: browser(s.cookie), payload: { decision } });

/** `n` requests at once; returns them once each has its approval and its notification. */
async function requestMany(s: S, n: number) {
  const ids = Array.from({ length: n }, () => `toolu_${randomUUID()}`);
  await Promise.all(ids.map((id) => s.agent.send(requested(s, id))));
  let approvals: ReturnType<typeof ApprovalListResponse.parse>['approvals'] = [];
  await waitFor(async () => {
    const list = ApprovalListResponse.parse(
      (await t.app.inject({ method: 'GET', url: '/approvals', headers: { cookie: s.cookie } })).json(),
    );
    approvals = ids.flatMap((id) => list.approvals.filter((a) => a.requestId === id));
    return approvals.length === n;
  });
  const keys = approvals.map((a) => `approval:${a.id}`);
  await waitFor(
    async () => (await t.ctx.prisma.notification.count({ where: { userId: s.user.id, dedupeKey: { in: keys } } })) === n,
  );
  return ids.map((requestId) => ({ requestId, approval: approvals.find((a) => a.requestId === requestId)! }));
}

const notificationOf = (s: S, approvalId: string) =>
  t.ctx.prisma.notification.findFirstOrThrow({ where: { userId: s.user.id, dedupeKey: `approval:${approvalId}` } });
const statusOf = async (id: string) => (await t.ctx.prisma.approval.findUniqueOrThrow({ where: { id } })).status;

/** Every approval of this user: closed ones have a read notification, open ones an unread one. */
async function notificationsConsistent(s: S) {
  const all = await t.ctx.prisma.approval.findMany({ where: { userId: s.user.id } });
  for (const a of all) {
    const n = await notificationOf(s, a.id);
    if (a.status === 'Pending') expect(n.readAt, `open ${a.id}`).toBeNull();
    else expect(n.readAt, `closed ${a.id} (${a.status})`).not.toBeNull();
  }
  return all;
}

describe('approvals and notifications stay consistent', () => {
  it('many approvals at once: decided, cancelled by the PC and left open, all in parallel', async () => {
    const s = await setup();
    const reqs = await requestMany(s, 12);
    const toAllow = reqs.slice(0, 4);
    const toDeny = reqs.slice(4, 7);
    const toCancel = reqs.slice(7, 10);
    const open = reqs.slice(10);

    const decided = await Promise.all([
      ...toAllow.map((r) => decide(s, r.approval.id, 'allow')),
      ...toDeny.map((r) => decide(s, r.approval.id, 'deny')),
    ]);
    expect(decided.map((r) => r.statusCode)).toEqual(Array(7).fill(200));
    // The PC applies the decisions and cancels three other requests, all at the same time.
    await Promise.all([
      ...[...toAllow, ...toDeny].map((r) => s.agent.send(ackDecision(r.approval.id, 'applied'))),
      ...toCancel.map((r) => s.agent.send(resolved(s, r.requestId))),
    ]);

    for (const r of toAllow) expect(await statusOf(r.approval.id)).toBe('Approved');
    for (const r of toDeny) expect(await statusOf(r.approval.id)).toBe('Denied');
    for (const r of toCancel) expect(await statusOf(r.approval.id)).toBe('Cancelled');
    for (const r of open) expect(await statusOf(r.approval.id)).toBe('Pending');
    await notificationsConsistent(s);
    // Each close is recorded once.
    const applied = await t.ctx.prisma.auditLog.count({
      where: { action: 'approval.applied', targetId: { in: [...toAllow, ...toDeny].map((r) => r.approval.id) } },
    });
    expect(applied).toBe(7);
    s.agent.ws.close();
  });

  it('a decision sent again (reconnect or bus recovery) and acknowledged twice closes it once', async () => {
    const s = await setup();
    const [r] = await requestMany(s, 1);
    const frames: unknown[] = [];
    expect((await decide(s, r!.approval.id, 'allow')).statusCode).toBe(200);
    frames.push(await s.agent.next((m) => m['eventType'] === 'approval.decision'));
    // What the gateway does when the bus recovers (and on every reconnect): the same decision again.
    const bus = createBus(t.ctx, t.app.log);
    expect(await resendDecisions({ ...t.ctx, bus }, s.deviceId)).toBe(1);
    frames.push(await s.agent.next((m) => m['eventType'] === 'approval.decision'));
    expect(frames[1]).toMatchObject({ payload: (frames[0] as { payload: unknown }).payload });
    // Deciding again is refused: one decision per approval.
    expect((await decide(s, r!.approval.id, 'deny')).statusCode).toBe(409);

    // The PC acknowledges both deliveries (it applies once and confirms every copy).
    await s.agent.send(ackDecision(r!.approval.id, 'applied'));
    await s.agent.send(ackDecision(r!.approval.id, 'applied'));
    expect(await statusOf(r!.approval.id)).toBe('Approved');
    expect(
      await t.ctx.prisma.auditLog.count({ where: { action: 'approval.applied', targetId: r!.approval.id } }),
    ).toBe(1);
    // Closed: nothing is sent again.
    expect(await resendDecisions({ ...t.ctx, bus }, s.deviceId)).toBe(0);
    await bus.close();
    await notificationsConsistent(s);
    s.agent.ws.close();
  });

  it('the same PC event delivered twice (a lost acknowledgement) closes the approval once', async () => {
    const s = await setup();
    const [r] = await requestMany(s, 1);
    const ev = resolved(s, r!.requestId);
    const device = { id: s.deviceId, userId: s.user.id };
    if (!isSessionEvent(ev)) throw new Error('not a session event');
    const first: BackendToWeb[] = await ingestSessionEvent(t.ctx, device, ev);
    const second: BackendToWeb[] = await ingestSessionEvent(t.ctx, device, ev);
    expect(first.filter((e) => e.eventType === 'approval.updated')).toHaveLength(1);
    expect(second).toEqual([]);
    expect(await statusOf(r!.approval.id)).toBe('Cancelled');
    // And through the socket: acknowledged again, still closed once.
    await s.agent.send(ev);
    expect(await statusOf(r!.approval.id)).toBe('Cancelled');
    await notificationsConsistent(s);
    s.agent.ws.close();
  });

  it('a save that fails changes nothing and marks nothing read; the same event later closes it', async () => {
    const s = await setup();
    const [r] = await requestMany(s, 1);
    const device = { id: s.deviceId, userId: s.user.id };
    const ev = resolved(s, r!.requestId);
    if (!isSessionEvent(ev)) throw new Error('not a session event');
    let fail = true;
    const failing = t.ctx.prisma.$extends({
      query: {
        approval: {
          async updateMany({ args, query }) {
            const out = await query(args);
            // After the approval was written inside the transaction: the whole save must be undone.
            if (fail) throw new Error('injected: the database went away mid-save');
            return out;
          },
        },
      },
    });
    await expect(ingestSessionEvent({ ...t.ctx, prisma: failing as never }, device, ev)).rejects.toThrow(/injected/);
    // Nothing of it was saved: still open, its notification unread, the event not stored (so it is
    // not acknowledged: the gateway acknowledges only after the save returned; the PC sends it again).
    expect(await statusOf(r!.approval.id)).toBe('Pending');
    expect((await notificationOf(s, r!.approval.id)).readAt).toBeNull();
    expect(await t.ctx.prisma.agentEvent.count({ where: { eventId: ev.eventId } })).toBe(0);
    await notificationsConsistent(s);

    fail = false;
    const out = await ingestSessionEvent({ ...t.ctx, prisma: failing as never }, device, ev);
    expect(out).toContainEqual(
      expect.objectContaining({ eventType: 'approval.updated', payload: { approvalId: r!.approval.id, status: 'Cancelled' } }),
    );
    expect(await statusOf(r!.approval.id)).toBe('Cancelled');
    expect(await t.ctx.prisma.agentEvent.count({ where: { eventId: ev.eventId } })).toBe(1);
    await notificationsConsistent(s);
    s.agent.ws.close();
  });

  it('a save retried after a write conflict closes it once and marks it read once, after the commit', async () => {
    const s = await setup();
    const [r] = await requestMany(s, 1);
    const device = { id: s.deviceId, userId: s.user.id };
    const ev = resolved(s, r!.requestId, 'timeout');
    if (!isSessionEvent(ev)) throw new Error('not a session event');
    let attempts = 0;
    let readDuringTransaction: Date | null | undefined;
    const conflicting = t.ctx.prisma.$extends({
      query: {
        approval: {
          async updateMany({ args, query }) {
            const out = await query(args);
            if ((args.where as { id?: string } | undefined)?.id === r!.approval.id) {
              attempts++;
              // Seen from outside while the transaction runs: not read yet.
              readDuringTransaction = (await notificationOf(s, r!.approval.id)).readAt;
              if (attempts === 1)
                throw new Prisma.PrismaClientKnownRequestError('injected write conflict', {
                  code: 'P2034',
                  clientVersion: Prisma.prismaVersion.client,
                });
            }
            return out;
          },
        },
      },
    });
    // The production wrapper that reruns a transaction after a write conflict.
    const prisma = retryWriteConflicts(conflicting as unknown as PrismaClient);
    const out = await ingestSessionEvent({ ...t.ctx, prisma }, device, ev);
    expect(attempts).toBe(2);
    expect(readDuringTransaction).toBeNull();
    expect(out.filter((e) => e.eventType === 'approval.updated')).toEqual([
      expect.objectContaining({ payload: { approvalId: r!.approval.id, status: 'Expired' } }),
    ]);
    expect(await statusOf(r!.approval.id)).toBe('Expired');
    expect(await t.ctx.prisma.agentEvent.count({ where: { eventId: ev.eventId } })).toBe(1);
    await notificationsConsistent(s);
    s.agent.ws.close();
  });

  it('a chat that ends closes all its open approvals and reads all their notifications, in one save', async () => {
    const s = await setup();
    const reqs = await requestMany(s, 5);
    await s.agent.send(
      createEvent('agent.session.ended', { externalSessionId: s.ext, reason: 'stopped' }, { sessionId: s.ext }),
    );
    for (const r of reqs) expect(await statusOf(r.approval.id)).toBe('Cancelled');
    const all = await notificationsConsistent(s);
    expect(all.filter((a) => a.status === 'Cancelled')).toHaveLength(5);
    s.agent.ws.close();
  });
});
