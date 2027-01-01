import { buildChat } from '@pocket-agent/core';
import { ApprovalListResponse, ApprovalResponse, EventPage, createEvent } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  wsClient,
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

/** The PC holds a permission request for a remote decision. */
async function request(
  s: Awaited<ReturnType<typeof setup>>,
  opts: {
    awaitingRemote?: boolean;
    expiresIn?: number;
    toolName?: string;
    input?: string;
    remember?: string;
  } = {},
) {
  const requestId = `toolu_${randomUUID()}`;
  await s.agent.send(
    createEvent(
      'agent.permission.requested',
      {
        toolUseId: requestId,
        toolName: opts.toolName ?? 'Bash',
        input: opts.input ?? '{"command":"npm publish"}',
        requestId,
        awaitingRemote: opts.awaitingRemote ?? true,
        expiresAt: new Date(Date.now() + (opts.expiresIn ?? 60_000)).toISOString(),
        ...(opts.remember ? { remember: opts.remember } : {}),
      },
      { sessionId: s.ext },
    ),
  );
  const list = ApprovalListResponse.parse(
    (await t.app.inject({ method: 'GET', url: '/approvals', headers: { cookie: s.cookie } })).json(),
  );
  return { requestId, approval: list.approvals.find((a) => a.requestId === requestId) };
}

const decide = (cookie: string, id: string, decision: 'allow' | 'deny', message?: string) =>
  t.app.inject({
    method: 'POST',
    url: `/approvals/${id}/decision`,
    headers: browser(cookie),
    payload: { decision, ...(message ? { message } : {}) },
  });
const dbApproval = (id: string) => t.ctx.prisma.approval.findUniqueOrThrow({ where: { id } });
const ackDecision = (approvalId: string, result: 'applied' | 'stale') =>
  createEvent('approval.decision.ack', { approvalId, result });

describe('remote approvals', () => {
  it('a held request appears, is decided once, and becomes Approved only after the PC applied it', async () => {
    const s = await setup();
    const tab = wsClient(t.wsUrl.replace('/ws/agent', '/ws/client'), browser(s.cookie));
    await tab.opened;
    const { requestId, approval } = await request(s);
    expect(approval).toMatchObject({
      status: 'Pending',
      toolName: 'Bash',
      input: '{"command":"npm publish"}',
      projectName: 'checkout',
      deviceName: 'Test PC',
      sessionMode: 'managed',
      provider: 'claude-code',
      decision: null,
    });
    const created = await tab.next((m) => m['eventType'] === 'approval.created');
    // The whole request rides along, so apps add it without fetching.
    expect((created['payload'] as { approval?: unknown }).approval).toEqual(approval);

    const res = await decide(s.cookie, approval!.id, 'allow');
    expect(res.statusCode).toBe(200);
    expect(ApprovalResponse.parse(res.json()).approval).toMatchObject({
      status: 'Pending',
      decision: 'allow',
    });

    const frame = await s.agent.next((m) => m['eventType'] === 'approval.decision');
    expect(frame['sessionId']).toBe(s.ext);
    expect(frame['payload']).toEqual({ approvalId: approval!.id, requestId, decision: 'allow' });

    await s.agent.send(ackDecision(approval!.id, 'applied'));
    expect((await dbApproval(approval!.id)).status).toBe('Approved');
    await tab.next(
      (m) =>
        m['eventType'] === 'approval.updated' && (m['payload'] as { status: string }).status === 'Approved',
    );

    const actions = (await t.ctx.prisma.auditLog.findMany({ where: { targetId: approval!.id } })).map(
      (a) => a.action,
    );
    expect(actions.sort()).toEqual(['approval.applied', 'approval.decided']);
    tab.ws.close();
    s.agent.ws.close();
  });

  it('re-sends a decision the PC took but never applied when it reconnects (a restart), until applied', async () => {
    const s = await setup();
    const { requestId, approval } = await request(s);
    expect((await decide(s.cookie, approval!.id, 'allow')).statusCode).toBe(200);
    await s.agent.next((m) => m['eventType'] === 'approval.decision');
    // The PC goes away before applying it (its runtime restarted).
    s.agent.ws.close();
    await new Promise((r) => setTimeout(r, 300));
    const again = await connectAgent(t, s);
    const frame = await again.next((m) => m['eventType'] === 'approval.decision');
    expect(frame['payload']).toEqual({ approvalId: approval!.id, requestId, decision: 'allow' });
    await again.send(ackDecision(approval!.id, 'applied'));
    await waitFor(async () => (await dbApproval(approval!.id)).status === 'Approved');
    // Applied: not sent again on the next reconnect.
    again.ws.close();
    await new Promise((r) => setTimeout(r, 300));
    const third = await connectAgent(t, s);
    await new Promise((r) => setTimeout(r, 800));
    expect(third.inbox.some((m) => m['eventType'] === 'approval.decision')).toBe(false);
    third.ws.close();
  });

  it('rejects a second decision and replays, including racing double taps', async () => {
    const s = await setup();
    const { approval } = await request(s);
    const [a, b] = await Promise.all([
      decide(s.cookie, approval!.id, 'allow'),
      decide(s.cookie, approval!.id, 'deny'),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const again = await decide(s.cookie, approval!.id, 'allow');
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('already_decided');
    s.agent.ws.close();
  });

  it.each(['allow', 'allow-session', 'deny'] as const)(
    'shows the recorded %s decision in the chat history',
    async (decision) => {
      const s = await setup();
      const remember = decision === 'allow-session';
      const { requestId, approval } = await request(s, remember ? { remember: 'Bash(npm:*)' } : {});
      const result = await t.app.inject({
        method: 'POST',
        url: `/approvals/${approval!.id}/decision`,
        headers: browser(s.cookie),
        payload: { decision: remember ? 'allow' : decision, remember },
      });
      expect(result.statusCode).toBe(200);
      await s.agent.send(
        createEvent('agent.permission.resolved', { requestId, outcome: 'remote' }, { sessionId: s.ext }),
      );

      const response = await t.app.inject({
        method: 'GET',
        url: `/sessions/${approval!.sessionId}/events`,
        headers: { cookie: s.cookie },
      });
      const { events } = EventPage.parse(response.json());
      expect(buildChat(events).find((item) => item.kind === 'permission')).toMatchObject({ decision });
      s.agent.ws.close();
    },
  );

  it('passes a deny reason to Claude', async () => {
    const s = await setup();
    const { approval } = await request(s);
    await decide(s.cookie, approval!.id, 'deny', 'Not on a Friday');
    const frame = await s.agent.next((m) => m['eventType'] === 'approval.decision');
    expect(frame['payload']).toMatchObject({ decision: 'deny', message: 'Not on a Friday' });
    await s.agent.send(ackDecision(approval!.id, 'applied'));
    expect((await dbApproval(approval!.id)).status).toBe('Denied');
    s.agent.ws.close();
  });

  it('answers Claude’s question: only that tool, only the questions it asked', async () => {
    const s = await setup();
    const input = JSON.stringify({
      questions: [{ question: 'Rock, Paper or Scissors?', options: [{ label: 'Rock' }, { label: 'Paper' }] }],
    });
    const answer = (id: string, answers: Record<string, string>) =>
      t.app.inject({
        method: 'POST',
        url: `/approvals/${id}/decision`,
        headers: browser(s.cookie),
        payload: { decision: 'allow', answers },
      });

    // A permission request for anything else can't be "answered".
    const bash = await request(s);
    const refused = await answer(bash.approval!.id, { 'Rock, Paper or Scissors?': 'Rock' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe('answers_not_supported');

    const q = await request(s, { toolName: 'AskUserQuestion', input });
    // Not a question Claude asked.
    expect((await answer(q.approval!.id, { 'Delete the repo?': 'Yes' })).json().error).toBe(
      'invalid_answers',
    );
    expect((await dbApproval(q.approval!.id)).decision).toBeNull(); // still answerable

    const ok = await answer(q.approval!.id, { 'Rock, Paper or Scissors?': 'Paper' });
    expect(ok.statusCode).toBe(200);
    const frame = await s.agent.next(
      (m) =>
        m['eventType'] === 'approval.decision' &&
        (m['payload'] as { requestId: string }).requestId === q.requestId,
    );
    expect(frame['payload']).toMatchObject({
      decision: 'allow',
      answers: { 'Rock, Paper or Scissors?': 'Paper' },
    });
    const audit = await t.ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'approval.decided', targetId: q.approval!.id },
    });
    expect(audit.metadata).toMatchObject({ answered: 1 });
    expect(JSON.stringify(audit.metadata)).not.toContain('Paper'); // that it was answered, not what
    s.agent.ws.close();
  });

  it('expired requests cannot be approved', async () => {
    const s = await setup();
    const { approval } = await request(s);
    // Past its deadline (set directly: a real 50ms deadline can pass before the test sees it).
    await t.ctx.prisma.approval.update({
      where: { id: approval!.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await decide(s.cookie, approval!.id, 'allow');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('expired');
    expect((await dbApproval(approval!.id)).status).toBe('Expired');
    s.agent.ws.close();
  });

  it('is over at its time even if nothing has cleaned it up: shown expired, no decision, nothing re-sent', async () => {
    const s = await setup();
    const { approval: open } = await request(s);
    const { approval: decided } = await request(s);
    expect((await decide(s.cookie, decided!.id, 'allow')).statusCode).toBe(200);
    await s.agent.next((m) => m['eventType'] === 'approval.decision');
    s.agent.ws.close();
    // Their time passes while the clean-up is late (its server died): both are still Pending inside.
    const past = { expiresAt: new Date(Date.now() - 1000) };
    for (const a of [open, decided]) await t.ctx.prisma.approval.update({ where: { id: a!.id }, data: past });
    const list = async (q: string) =>
      ApprovalListResponse.parse(
        (await t.app.inject({ method: 'GET', url: `/approvals${q}`, headers: { cookie: s.cookie } })).json(),
      ).approvals;
    expect(await list('')).toEqual([]);
    expect((await list('?status=all')).find((a) => a.id === open!.id)?.status).toBe('Expired');
    const again = await connectAgent(t, s);
    await again.next((m) => m['eventType'] === 'config.update');
    await new Promise((r) => setTimeout(r, 500));
    expect(again.inbox.filter((m) => m['eventType'] === 'approval.decision')).toEqual([]);
    const [a, b] = await Promise.all([
      decide(s.cookie, open!.id, 'allow'),
      decide(s.cookie, open!.id, 'deny'),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([409, 409]);
    expect(await dbApproval(open!.id)).toMatchObject({ status: 'Expired', decision: null });
    again.ws.close();
  });

  it('a decision that reaches the PC too late is recorded as Cancelled, never Approved', async () => {
    const s = await setup();
    const { approval } = await request(s);
    await decide(s.cookie, approval!.id, 'allow');
    await s.agent.send(ackDecision(approval!.id, 'stale'));
    const a = await dbApproval(approval!.id);
    expect(a.status).toBe('Cancelled');
    expect(a.decision).toBe('allow'); // what the user chose is still on record
    s.agent.ws.close();
  });

  it('a request answered on the PC closes the approval', async () => {
    const s = await setup();
    const { requestId, approval } = await request(s);
    const notice = () =>
      t.ctx.prisma.notification.findFirst({ where: { dedupeKey: `approval:${approval!.id}` } });
    await waitFor(async () => !!(await notice()));
    await s.agent.send(
      createEvent('agent.permission.resolved', { requestId, outcome: 'local' }, { sessionId: s.ext }),
    );
    expect((await dbApproval(approval!.id)).status).toBe('Cancelled');
    // Its "Permission needed" notification no longer counts as unread.
    expect((await notice())?.readAt).not.toBeNull();
    expect((await decide(s.cookie, approval!.id, 'allow')).statusCode).toBe(409);
    s.agent.ws.close();
  });

  it('a session that ends (or that the PC no longer knows) cancels its open requests', async () => {
    const s = await setup();
    const { approval } = await request(s);
    await s.agent.send(
      createEvent(
        'agent.session.ended',
        { externalSessionId: s.ext, reason: 'stopped' },
        { sessionId: s.ext },
      ),
    );
    expect((await dbApproval(approval!.id)).status).toBe('Cancelled');

    // The PC restarted: its list no longer has the session.
    const ext = `sess-${randomUUID()}`;
    await s.agent.send(sessionStarted(ext, { mode: 'managed', projectName: 'checkout' }));
    const again = await request({ ...s, ext });
    await s.agent.send(createEvent('agent.sessions.snapshot', { sessions: [] }));
    await waitFor(async () => (await dbApproval(again.approval!.id)).status === 'Cancelled');
    s.agent.ws.close();
  });

  it('does not consume the decision when the PC is offline', async () => {
    const s = await setup();
    const { approval } = await request(s);
    s.agent.ws.close();
    await waitFor(
      async () =>
        (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: s.deviceId } })).status === 'Offline',
    );
    const res = await decide(s.cookie, approval!.id, 'allow');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('device_offline');
    expect((await dbApproval(approval!.id)).decision).toBeNull();
  });

  it('isolates users, ignores acks from other devices, and requires a trusted origin', async () => {
    const s = await setup();
    const other = await setup();
    const { approval } = await request(s);
    expect((await decide(other.cookie, approval!.id, 'allow')).statusCode).toBe(404);
    const noOrigin = await t.app.inject({
      method: 'POST',
      url: `/approvals/${approval!.id}/decision`,
      headers: { cookie: s.cookie },
      payload: { decision: 'allow' },
    });
    expect(noOrigin.statusCode).toBe(403);
    await decide(s.cookie, approval!.id, 'allow');
    await other.agent.send(ackDecision(approval!.id, 'applied')); // wrong device
    expect((await dbApproval(approval!.id)).status).toBe('Pending');
    s.agent.ws.close();
    other.agent.ws.close();
  });

  it('informational permission events do not create approvals', async () => {
    const s = await setup();
    const { approval } = await request(s, { awaitingRemote: false });
    expect(approval).toBeUndefined();
    s.agent.ws.close();
  });
});

describe('away mode', () => {
  it('is pushed to the PC on change and on every connect, and audited', async () => {
    const s = await setup();
    const res = await t.app.inject({
      method: 'POST',
      url: `/devices/${s.deviceId}/away`,
      headers: browser(s.cookie),
      payload: { awayMode: true },
    });
    expect(res.json().device.awayMode).toBe(true);
    const frame = await s.agent.next(
      (m) => m['eventType'] === 'config.update' && (m['payload'] as { awayMode: boolean }).awayMode,
    );
    expect(frame).toBeTruthy();
    s.agent.ws.close();
    const again = await connectAgent(t, s);
    await again.next(
      (m) => m['eventType'] === 'config.update' && (m['payload'] as { awayMode: boolean }).awayMode,
    );
    const audit = await t.ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'device.away_mode', targetId: s.deviceId },
    });
    expect(audit.metadata).toEqual({ awayMode: true });
    again.ws.close();
  });

  it('"allow for this session" goes to the PC only when the request offered it, and is on record', async () => {
    const s = await setup();
    const remember = (cookie: string, id: string) =>
      t.app.inject({
        method: 'POST',
        url: `/approvals/${id}/decision`,
        headers: browser(cookie),
        payload: { decision: 'allow', remember: true },
      });

    // Not offered (an older PC, or nothing safe to remember): only "allow once".
    const plain = await request(s);
    expect(plain.approval!.remember).toBeNull();
    const refused = await remember(s.cookie, plain.approval!.id);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe('remember_not_offered');

    const offered = await request(s, { remember: 'Bash(npm test:*)' });
    expect(offered.approval!.remember).toBe('Bash(npm test:*)');
    expect((await remember(s.cookie, offered.approval!.id)).statusCode).toBe(200);
    const frame = await s.agent.next(
      (m) =>
        m['eventType'] === 'approval.decision' &&
        (m['payload'] as { approvalId?: string }).approvalId === offered.approval!.id,
    );
    expect(frame['payload']).toMatchObject({ decision: 'allow', remember: true });
    const log = await t.ctx.prisma.auditLog.findFirstOrThrow({
      where: { targetId: offered.approval!.id, action: 'approval.decided' },
    });
    expect(log.metadata).toMatchObject({ rememberedForSession: 'Bash(npm test:*)' });
    s.agent.ws.close();
  });
});

describe('MCP integration approvals (preview, owner decision option A)', () => {
  const preview = {
    integration: 'gmail',
    integrationName: 'Gmail',
    tool: 'send_message',
    action: 'send an email',
    sensitive: true,
    kind: 'tool' as const,
    fields: [
      { label: 'To', value: 'boss@example.com' },
      { label: 'Subject', value: 'Quarterly numbers' },
      { label: 'Body', value: 'Private body text' },
    ],
  };

  async function mcpRequest(
    s: Awaited<ReturnType<typeof setup>>,
    expiresIn = 60_000,
    p: Record<string, unknown> = preview,
  ) {
    const requestId = `mcp-${randomUUID()}`;
    await s.agent.send(
      createEvent(
        'agent.permission.requested',
        {
          toolUseId: requestId,
          toolName: 'mcp__pa_gmail__send_message',
          input: '{"arguments":["to","subject","body"]}',
          requestId,
          awaitingRemote: true,
          expiresAt: new Date(Date.now() + expiresIn).toISOString(),
          preview: p,
        },
        { sessionId: s.ext },
      ),
    );
    let approval: ReturnType<typeof ApprovalListResponse.parse>['approvals'][number] | undefined;
    // status=all: the pending list hides one that already expired (the 300 ms one, on a slow machine).
    await waitFor(async () => {
      const list = ApprovalListResponse.parse(
        (
          await t.app.inject({ method: 'GET', url: '/approvals?status=all', headers: { cookie: s.cookie } })
        ).json(),
      );
      approval = list.approvals.find((a) => a.requestId === requestId);
      return !!approval;
    });
    return { requestId, approval: approval! };
  }

  const stored = async (id: string) => JSON.stringify((await dbApproval(id)).requestPayload);
  const noContent = (text: string) => {
    for (const s of ['boss@example.com', 'Quarterly numbers', 'Private body text'])
      expect(text).not.toContain(s);
  };

  it('shows the preview while pending; keeps it out of the event log and the notification', async () => {
    const s = await setup();
    const { requestId, approval } = await mcpRequest(s);
    expect(approval.preview).toEqual(preview);
    expect(approval.remember).toBeNull();
    const events = await t.ctx.prisma.agentEvent.findMany({
      where: { eventType: 'agent.permission.requested' },
    });
    const mine = events.filter((e) => JSON.stringify(e.payload).includes(requestId));
    expect(mine).toHaveLength(1);
    noContent(JSON.stringify(mine[0]!.payload));
    await waitFor(
      async () =>
        !!(await t.ctx.prisma.notification.findFirst({ where: { dedupeKey: `approval:${approval.id}` } })),
    );
    const n = await t.ctx.prisma.notification.findFirstOrThrow({
      where: { dedupeKey: `approval:${approval.id}` },
    });
    expect(n.body).toBe('Wants to send an email with Gmail');
    noContent(JSON.stringify(n));
  });

  it('Milestone 7: the app sees which account; the lock screen shows the label only, never the email', async () => {
    const pushOf = async (approvalId: string) => {
      await waitFor(
        async () =>
          !!(await t.ctx.prisma.notification.findFirst({ where: { dedupeKey: `approval:${approvalId}` } })),
      );
      return t.ctx.prisma.notification.findFirstOrThrow({ where: { dedupeKey: `approval:${approvalId}` } });
    };
    const connection = {
      connectionId: '0193a8f2-7c1e-7d4a-9b2f-3c5d6e7f8a02',
      label: 'Work',
      identity: 'work.account@example.com',
      isDefault: false,
      providerConnections: 2,
    };
    const s = await setup();
    const withLabel = await mcpRequest(s, 60_000, {
      ...preview,
      integration: 'gmail_7k2m9q4x',
      integrationName: 'Gmail · Work',
      fields: [{ label: 'From', value: 'work.account@example.com' }, ...preview.fields],
      connection,
    });
    expect(withLabel.approval.preview?.connection).toEqual(connection);
    const n1 = await pushOf(withLabel.approval.id);
    expect(n1.body).toBe('Wants to send an email with Gmail · Work');
    expect(JSON.stringify(n1)).not.toContain('work.account@example.com');

    // No label yet, and a PC that put the address into the name anyway: provider name only.
    const noLabel = await mcpRequest(s, 60_000, {
      ...preview,
      integrationName: 'Gmail · work.account@example.com',
      connection: { ...connection, label: null },
    });
    const n2 = await pushOf(noLabel.approval.id);
    expect(n2.body).toBe('Wants to send an email with Gmail');
    expect(JSON.stringify(n2)).not.toContain('@example.com');
  });

  it('clears the preview once approved (after the PC applied it)', async () => {
    const s = await setup();
    const { approval } = await mcpRequest(s);
    expect((await decide(s.cookie, approval.id, 'allow')).statusCode).toBe(200);
    // Still pending until the PC confirms: still shown.
    expect(await stored(approval.id)).toContain('Private body text');
    await s.agent.send(ackDecision(approval.id, 'applied'));
    await waitFor(async () => (await dbApproval(approval.id)).status === 'Approved');
    noContent(await stored(approval.id));
    const dto = ApprovalResponse.parse(
      (
        await t.app.inject({ method: 'GET', url: `/approvals/${approval.id}`, headers: { cookie: s.cookie } })
      ).json(),
    );
    expect(dto.approval.preview).toBeNull();
  });

  it(
    'clears it when denied, when the PC cancels (stale or timeout), and when it expires',
    { timeout: 40_000 },
    async () => {
      const s = await setup();
      const denied = await mcpRequest(s);
      await decide(s.cookie, denied.approval.id, 'deny');
      await s.agent.send(ackDecision(denied.approval.id, 'applied'));
      await waitFor(async () => (await dbApproval(denied.approval.id)).status === 'Denied');
      noContent(await stored(denied.approval.id));

      const stale = await mcpRequest(s);
      await decide(s.cookie, stale.approval.id, 'allow');
      await s.agent.send(ackDecision(stale.approval.id, 'stale'));
      await waitFor(async () => (await dbApproval(stale.approval.id)).status === 'Cancelled');
      noContent(await stored(stale.approval.id));

      const cancelled = await mcpRequest(s);
      await s.agent.send(
        createEvent(
          'agent.permission.resolved',
          { requestId: cancelled.requestId, outcome: 'cancelled' },
          { sessionId: s.ext },
        ),
      );
      await waitFor(async () => (await dbApproval(cancelled.approval.id)).status === 'Cancelled');
      noContent(await stored(cancelled.approval.id));

      const timedOut = await mcpRequest(s);
      await s.agent.send(
        createEvent(
          'agent.permission.resolved',
          { requestId: timedOut.requestId, outcome: 'timeout' },
          { sessionId: s.ext },
        ),
      );
      await waitFor(async () => (await dbApproval(timedOut.approval.id)).status === 'Expired');
      noContent(await stored(timedOut.approval.id));

      // Expired by the server's own sweep (every 10 s), with nothing from the PC.
      const late = await mcpRequest(s, 300);
      await waitFor(async () => (await dbApproval(late.approval.id)).status === 'Expired', 15_000);
      noContent(await stored(late.approval.id));
      // An expired one cannot be approved any more.
      expect((await decide(s.cookie, late.approval.id, 'allow')).statusCode).toBeGreaterThanOrEqual(400);
    },
  );

  // 1 Jan 2027 (the "clears it when denied…" flake): the approval's notification is created, then updated after
  // the push, outside any transaction, right as the approval opens. A PC that resolves the request at once had
  // the ingest transaction write that same notification: MongoDB aborted it (write conflict, then "Transaction
  // … has been aborted" at commit), the event was never acknowledged, and the approval stayed Pending.
  // Here the notification's update lands exactly inside the transaction, every time.
  it.each([
    ['the PC cancels it', (s: Awaited<ReturnType<typeof setup>>, requestId: string) =>
      createEvent('agent.permission.resolved', { requestId, outcome: 'cancelled' as const }, { sessionId: s.ext })],
    ['the chat ends', (s: Awaited<ReturnType<typeof setup>>) =>
      createEvent('agent.session.ended', { externalSessionId: s.ext, reason: 'stopped' as const }, { sessionId: s.ext })],
  ])('closes it when %s while its notification is being written', async (_what, event) => {
    const s = await setup();
    const { requestId, approval } = await mcpRequest(s);
    const key = `approval:${approval.id}`;
    await waitFor(async () => (await t.ctx.prisma.notification.count({ where: { dedupeKey: key } })) === 1);
    let raced = 0;
    const racing = t.ctx.prisma.$extends({
      query: {
        approval: {
          async updateMany({ args, query }) {
            const r = await query(args);
            if (r.count && (args.where as { id?: string } | undefined)?.id === approval.id) {
              // What notify() does after sending the push, outside the transaction (a real change: MongoDB skips no-ops).
              await t.ctx.prisma.notification.updateMany({ where: { dedupeKey: key }, data: { pushSent: 1 } });
              raced++;
            }
            return r;
          },
        },
      },
    });
    const msg = event(s, requestId);
    if (!isSessionEvent(msg)) throw new Error('not a session event');
    const out = await ingestSessionEvent({ ...t.ctx, prisma: racing as never }, { id: s.deviceId, userId: s.user.id }, msg);
    expect(raced).toBe(1);
    expect(out).toContainEqual(
      expect.objectContaining({ eventType: 'approval.updated', payload: { approvalId: approval.id, status: 'Cancelled' } }),
    );
    expect((await dbApproval(approval.id)).status).toBe('Cancelled');
    noContent(await stored(approval.id));
    // Still marked read, after the commit.
    const n = await t.ctx.prisma.notification.findFirstOrThrow({ where: { dedupeKey: key } });
    expect(n.readAt).not.toBeNull();
    expect(n.pushSent).toBe(1); // the racing write landed
    s.agent.ws.close();
  });

  // PR #24 fixed the same race by letting the transaction fail and run again (two saves); here the transaction
  // never writes the notification, so one save is enough and the racing write is kept as it was.
  it('is closed in one save while its notification is written at the same moment', async () => {
    const s = await setup();
    const { requestId, approval } = await mcpRequest(s);
    const key = { userId: s.user.id, dedupeKey: `approval:${approval.id}` };
    await waitFor(async () => !!(await t.ctx.prisma.notification.findFirst({ where: key })));
    let raced = 0;
    let attempts = 0;
    const racing = t.ctx.prisma.$extends({
      query: {
        approval: {
          async updateMany({ args, query }) {
            const r = await query(args);
            if (r.count && (args.where as { id?: string } | undefined)?.id === approval.id) {
              await t.ctx.prisma.notification.updateMany({ where: key, data: { body: 'changed meanwhile' } });
              raced++;
            }
            return r;
          },
        },
      },
    });
    // Counts the runs of each transaction callback: a retried save would count two.
    const counted = new Proxy(racing, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver) as unknown;
        return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
          (target.$transaction as (f: (tx: unknown) => Promise<unknown>, o?: unknown) => Promise<unknown>)(
            async (tx) => {
              attempts++;
              return fn(tx);
            },
            opts,
          );
      },
    });
    const msg = createEvent('agent.permission.resolved', { requestId, outcome: 'cancelled' as const }, { sessionId: s.ext });
    if (!isSessionEvent(msg)) throw new Error('not a session event');
    const out = await ingestSessionEvent({ ...t.ctx, prisma: counted as never }, { id: s.deviceId, userId: s.user.id }, msg);
    expect(raced).toBe(1);
    expect(attempts).toBe(1);
    expect(out).toContainEqual(
      expect.objectContaining({ eventType: 'approval.updated', payload: { approvalId: approval.id, status: 'Cancelled' } }),
    );
    expect((await dbApproval(approval.id)).status).toBe('Cancelled');
    const n = await t.ctx.prisma.notification.findFirstOrThrow({ where: key });
    expect(n.readAt).not.toBeNull();
    expect(n.body).toBe('changed meanwhile');
    s.agent.ws.close();
  });

  it("acknowledges the PC's event while the approval's notification keeps being written", async () => {
    const s = await setup();
    const { requestId, approval } = await mcpRequest(s);
    const key = { userId: s.user.id, dedupeKey: `approval:${approval.id}` };
    await waitFor(async () => !!(await t.ctx.prisma.notification.findFirst({ where: key })));
    let stop = false;
    let writes = 0;
    const hammer = (async () => {
      while (!stop) {
        await t.ctx.prisma.notification.updateMany({ where: key, data: { pushSent: { increment: 1 } } });
        writes++;
      }
    })();
    await waitFor(async () => writes > 0);
    // Resolves only once the server acknowledged the event.
    await s.agent.send(
      createEvent('agent.permission.resolved', { requestId, outcome: 'cancelled' }, { sessionId: s.ext }),
    );
    stop = true;
    await hammer;
    expect((await dbApproval(approval.id)).status).toBe('Cancelled');
    noContent(await stored(approval.id));
    const n = await t.ctx.prisma.notification.findFirstOrThrow({ where: key });
    expect(n.readAt).not.toBeNull();
    expect(n.pushSent).toBe(writes);
    s.agent.ws.close();
  });

  it('clears it when the chat ends with the approval still open', async () => {
    const s = await setup();
    const { approval } = await mcpRequest(s);
    await s.agent.send(
      createEvent(
        'agent.session.ended',
        { externalSessionId: s.ext, reason: 'stopped' },
        { sessionId: s.ext },
      ),
    );
    await waitFor(async () => (await dbApproval(approval.id)).status === 'Cancelled');
    noContent(await stored(approval.id));
  });

  it('never offers "Allow for session" for an integration action', async () => {
    const s = await setup();
    const { approval } = await mcpRequest(s);
    const r = await t.app.inject({
      method: 'POST',
      url: `/approvals/${approval.id}/decision`,
      headers: browser(s.cookie),
      payload: { decision: 'allow', remember: true },
    });
    expect(r.statusCode).toBe(400);
  });
});
