// A PC agent older than 3.16.0 doesn't record the turns it runs, so after it restarts (or updates)
// nobody reports them: they stayed Executing forever (found upgrading 3.15.9 → 3.18.2, 27 Dec 2026).
// The server closes them when that PC connects again, as a newer runtime would report them.
import { CommandResponse, createEvent } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  sessionStarted,
  startTestApp,
  waitFor,
  browser,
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

const CAPS = { monitor: true, remoteApproval: true, instructAnytime: true, instructBetweenTurns: true, interrupt: true };
const ackCmd = (commandId: string, status: string) => createEvent('command.ack', { commandId, status });
const dbCommand = (id: string) => t.ctx.prisma.command.findUniqueOrThrow({ where: { id } });

type Agent = Awaited<ReturnType<typeof connectAgent>>;
/** device.connected with a version; resolves once the server has handled it (server.features follows). */
async function hello(agent: Agent, agentVersion: string) {
  agent.sendRaw(createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'TEST-PC' }));
  await agent.next((m) => m['eventType'] === 'server.features', 5000);
}

/** A PC that ran `version`, with one instruction it reported Executing; then it goes away. */
async function turnRunningOn(version: string) {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  await hello(agent, version);
  const ext = `sess-${randomUUID()}`;
  await agent.send(sessionStarted(ext, { mode: 'managed', capabilities: CAPS }));
  const session = await t.ctx.prisma.agentSession.findUniqueOrThrow({
    where: { deviceId_externalSessionId: { deviceId: d.deviceId, externalSessionId: ext } },
  });
  const instruct = async (a: Agent) => {
    const res = await t.app.inject({
      method: 'POST',
      url: `/sessions/${session.id}/instructions`,
      headers: browser(u.cookie),
      payload: { text: 'go', idempotencyKey: randomUUID() },
    });
    const { command } = CommandResponse.parse(res.json());
    await a.next((m) => m['eventType'] === 'command.execute');
    await a.send(ackCmd(command.id, 'Executing'));
    return command.id;
  };
  const running = await instruct(agent);
  expect((await dbCommand(running)).status).toBe('Executing');
  agent.ws.close();
  return { d, ext, running, instruct };
}

describe('turns left Executing by a runtime from before 3.16', () => {
  it('are failed as interrupted_by_restart when the PC connects again (the upgrade case)', async () => {
    const { d, running } = await turnRunningOn('3.15.9');
    const agent = await connectAgent(t, d);
    await hello(agent, '3.18.3');
    await waitFor(async () => (await dbCommand(running)).status === 'Failed');
    expect(await dbCommand(running)).toMatchObject({ status: 'Failed', error: 'interrupted_by_restart' });
    expect((await dbCommand(running)).completedAt).not.toBeNull();
    agent.ws.close();
  });

  it('are left alone when the same old version connects again (it may be the same process after a network drop)', async () => {
    const { d, running } = await turnRunningOn('3.15.9');
    const agent = await connectAgent(t, d);
    await hello(agent, '3.15.9');
    expect((await dbCommand(running)).status).toBe('Executing');
    // ...and its own later report still lands (the turn really was running).
    await agent.send(ackCmd(running, 'Completed'));
    await waitFor(async () => (await dbCommand(running)).status === 'Completed');
    agent.ws.close();
  });

  it('a turn left by a 3.15.x crash (same-version reconnects) is closed once that PC updates', async () => {
    const { d, running } = await turnRunningOn('3.15.9');
    // Restarted (or reconnected) on the same old version, more than once: left alone each time.
    for (let i = 0; i < 2; i++) {
      const again = await connectAgent(t, d);
      await hello(again, '3.15.9');
      expect((await dbCommand(running)).status).toBe('Executing');
      again.ws.close();
    }
    // Then updated: the old runtime is gone for sure, its turn closed.
    const agent = await connectAgent(t, d);
    await hello(agent, '3.18.3');
    await waitFor(async () => (await dbCommand(running)).status === 'Failed');
    expect(await dbCommand(running)).toMatchObject({ status: 'Failed', error: 'interrupted_by_restart' });
    agent.ws.close();
  });

  it('are left alone for a PC that ran 3.16 or later (it reports its own)', async () => {
    for (const version of ['3.16.0', '3.18.2']) {
      const { d, running } = await turnRunningOn(version);
      const agent = await connectAgent(t, d);
      await hello(agent, '3.18.3');
      expect((await dbCommand(running)).status).toBe('Executing');
      agent.ws.close();
    }
  });

  it('never touch a turn started on the new connection, nor run twice on one connection', async () => {
    const { d, ext, running, instruct } = await turnRunningOn('3.15.9');
    const agent = await connectAgent(t, d);
    await hello(agent, '3.18.3');
    await waitFor(async () => (await dbCommand(running)).status === 'Failed');
    await agent.send(sessionStarted(ext, { mode: 'managed', capabilities: CAPS }));
    const fresh = await instruct(agent);
    await hello(agent, '3.18.3'); // a second device.connected on this connection
    expect((await dbCommand(fresh)).status).toBe('Executing');
    agent.ws.close();
  });
});
