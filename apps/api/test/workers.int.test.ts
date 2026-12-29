import { buildWorkers } from '@pocket-agent/core';
import { createEvent, WorkerListResponse, type AgentEventDto } from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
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

const tool = (
  type: 'started' | 'completed' | 'failed',
  ext: string,
  toolUseId: string,
  toolName: string,
  input: object = {},
) =>
  createEvent(
    `agent.tool.${type}` as 'agent.tool.started',
    {
      toolUseId,
      toolName,
      input: JSON.stringify(input),
      ...(type === 'completed' ? { output: 'ok' } : type === 'failed' ? { error: 'boom' } : {}),
    },
    { sessionId: ext },
  );

describe('GET /workers', () => {
  it('lists sub-agents and workflows with their status; a background one finishes by its task notification', async () => {
    const u = await createUserWithSession(t.ctx);
    users.push(u.user.id);
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    const ext = `sess-${crypto.randomUUID()}`;
    await agent.send(sessionStarted(ext, { projectName: 'shop' }));

    // A foreground sub-agent that finished, a background workflow still running, a plain tool call.
    await agent.send(
      tool('started', ext, 'tu_agent', 'Agent', {
        description: 'Find the upload code',
        subagent_type: 'Explore',
      }),
    );
    await agent.send(tool('completed', ext, 'tu_agent', 'Agent'));
    await agent.send(
      tool('started', ext, 'tu_flow', 'Workflow', { name: 'review-changes', description: 'Review the diff' }),
    );
    await agent.send(tool('completed', ext, 'tu_flow', 'Workflow'));
    await agent.send(tool('started', ext, 'tu_read', 'Read', { file_path: 'a.ts' }));

    const list = async () => {
      const r = await t.app.inject({ method: 'GET', url: '/workers', headers: browser(u.cookie) });
      expect(r.statusCode).toBe(200);
      return WorkerListResponse.parse(r.json()).workers;
    };
    let workers = await list();
    expect(workers.map((w) => [w.id, w.kind, w.status])).toEqual([
      ['tu_flow', 'workflow', 'running'],
      ['tu_agent', 'subagent', 'done'],
    ]);
    expect(workers[1]).toMatchObject({
      title: 'Find the upload code',
      label: 'Explore',
      projectName: 'shop',
    });

    // The workflow reports back in the conversation.
    await agent.send(
      createEvent(
        'agent.output',
        {
          role: 'user',
          text: '<task-notification><tool-use-id>tu_flow</tool-use-id><status>completed</status><summary>Workflow completed</summary></task-notification>',
        },
        { sessionId: ext },
      ),
    );
    workers = await list();
    expect(workers.find((w) => w.id === 'tu_flow')).toMatchObject({
      status: 'done',
      summary: 'Workflow completed',
    });

    // A background sub-agent: its tool call returns at once; the PC says when it really ends.
    await agent.send(
      tool('started', ext, 'tu_bg', 'Agent', { description: 'Run the e2e suite', run_in_background: true }),
    );
    await agent.send(tool('completed', ext, 'tu_bg', 'Agent'));
    expect((await list()).find((w) => w.id === 'tu_bg')).toMatchObject({
      status: 'running',
      background: true,
    });
    await agent.send(
      createEvent(
        'agent.worker.updated',
        { toolUseId: 'tu_bg', status: 'failed', summary: '2 tests failed' },
        { sessionId: ext },
      ),
    );
    expect((await list()).find((w) => w.id === 'tu_bg')).toMatchObject({
      status: 'failed',
      summary: '2 tests failed',
    });

    // Another user sees none of it.
    const other = await createUserWithSession(t.ctx);
    users.push(other.user.id);
    const r = await t.app.inject({ method: 'GET', url: '/workers', headers: browser(other.cookie) });
    expect(WorkerListResponse.parse(r.json()).workers).toEqual([]);
    agent.ws.close();
  });

  it('keeps the newest events when there are more than it reads', async () => {
    const u = await createUserWithSession(t.ctx);
    users.push(u.user.id);
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    const ext = `sess-${crypto.randomUUID()}`;
    await agent.send(sessionStarted(ext, { projectName: 'busy' }));
    const s = await t.ctx.prisma.agentSession.findFirstOrThrow({ where: { externalSessionId: ext } });
    // Lots of older worker updates (more than the 5000 read), then a fresh sub-agent.
    const old = Date.now() - 60 * 60_000;
    await t.ctx.prisma.agentEvent.createMany({
      data: Array.from({ length: 5001 }, (_, i) => ({
        eventId: crypto.randomUUID(),
        deviceId: d.deviceId,
        sessionId: s.id,
        eventType: 'agent.worker.updated',
        payload: { toolUseId: 'tu_old', status: 'running' },
        createdAt: new Date(old + i),
      })),
    });
    await agent.send(tool('started', ext, 'tu_new', 'Agent', { description: 'Fresh one' }));
    const r = await t.app.inject({ method: 'GET', url: '/workers', headers: browser(u.cookie) });
    expect(WorkerListResponse.parse(r.json()).workers.map((w) => w.id)).toContain('tu_new');
    agent.ws.close();
  });

  it('says the same as reading every event of the chat (random chats)', async () => {
    const u = await createUserWithSession(t.ctx);
    users.push(u.user.id);
    const d = await pairDevice(t, u.cookie);
    let seed = 11;
    const pick = <T>(of: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return of[Math.floor((seed / 2 ** 31) * of.length)]!;
    };
    const base = Date.now() - 3600_000;
    const expected: Array<[string, unknown]> = [];
    for (let c = 0; c < 12; c++) {
      const session = await t.ctx.prisma.agentSession.create({
        data: {
          deviceId: d.deviceId,
          externalSessionId: crypto.randomUUID(),
          provider: 'claude-code',
          projectName: `p${c}`,
          mode: 'managed',
          projectPath: 'C:/p',
          capabilities: {},
          startedAt: new Date(base),
          lastActivityAt: new Date(),
        },
      });
      const rows = Array.from({ length: 60 }, (_, i) => {
        const toolUseId = `c${c}t${pick([1, 2, 3, 4, 5, 6, 7, 8])}`;
        const eventType = pick([
          'agent.tool.started',
          'agent.tool.started',
          'agent.tool.completed',
          'agent.tool.failed',
          'agent.worker.updated',
          'agent.worker.updated',
          'agent.output',
          ...(i > 40 ? ['agent.session.ended'] : []),
        ]);
        // Half of the ids are ordinary commands.
        const toolName = Number(toolUseId.at(-1)) % 2 ? pick(['Agent', 'Task', 'Workflow']) : 'Bash';
        const payload =
          eventType === 'agent.output'
            ? {
                role: pick(['user', 'assistant']),
                text: `<task-notification><tool-use-id>${toolUseId}</tool-use-id><status>${pick(['completed', 'failed', 'killed'])}</status><summary>s${i}</summary></task-notification>`,
              }
            : eventType === 'agent.worker.updated'
              ? {
                  toolUseId,
                  status: pick(['running', 'running', 'done', 'failed']),
                  summary: pick(['', 'x']),
                }
              : eventType === 'agent.session.ended'
                ? { externalSessionId: session.externalSessionId, reason: 'stopped' }
                : {
                    toolUseId,
                    toolName,
                    input: JSON.stringify({ description: `d${i}`, run_in_background: pick([true, false]) }),
                  };
        return {
          eventId: crypto.randomUUID(),
          deviceId: d.deviceId,
          sessionId: session.id,
          eventType,
          payload,
          createdAt: new Date(base + c * 100_000 + i * 1000),
        };
      });
      await t.ctx.prisma.agentEvent.createMany({ data: rows });
      const all = await t.ctx.prisma.agentEvent.findMany({ where: { sessionId: session.id } });
      for (const w of buildWorkers(
        all.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })) as unknown as AgentEventDto[],
      ))
        expected.push([w.id, w]);
    }
    const r = await t.app.inject({ method: 'GET', url: '/workers', headers: browser(u.cookie) });
    const got = WorkerListResponse.parse(r.json()).workers;
    expect(expected.length).toBeGreaterThan(20);
    expect(got).toHaveLength(expected.length);
    for (const [id, w] of expected) expect(got.find((g) => g.id === id)).toMatchObject(w as object);
  });
});
