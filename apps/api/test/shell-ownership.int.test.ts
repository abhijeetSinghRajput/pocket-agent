import { BackendToAgent, createEvent, type ShellInfo } from '@pocket-agent/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  type TestApp,
} from './helpers.js';

let app: TestApp;
const users: string[] = [];
const owner = { providerId: 'antigravity', sessionId: 'chat' } as const;
const other = { providerId: 'codex', sessionId: 'chat' } as const;
const shell = {
  shellId: 'sh_testShell',
  sessionId: owner.sessionId,
  owner,
  source: 'wrapper',
  command: 'echo terminal',
  cwd: 'C:\\project',
  status: 'running',
  exitCode: null,
  startedAt: '2026-12-08T12:00:00.000Z',
  endedAt: null,
  size: 8,
  canStop: true,
} satisfies ShellInfo;

beforeAll(async () => {
  app = await startTestApp();
});
afterAll(async () => {
  if (!app) return;
  for (const id of users) await deleteUser(app.ctx, id);
  await app.close();
});

async function setup() {
  const u = await createUserWithSession(app.ctx);
  users.push(u.user.id);
  const device = await pairDevice(app, u.cookie);
  const agent = await connectAgent(app, device);
  await agent.send(
    createEvent('device.connected', { agentVersion: '3.5.1', platform: 'windows', hostname: 'pc' }),
  );
  const url = `/devices/${device.deviceId}/shells`;
  return { agent, url, headers: browser(u.cookie) };
}

it('scopes both the live list and output to the provider and exact chat ID', async () => {
  const { agent, headers, url } = await setup();
  try {
    for (const claim of [owner, other]) {
      const query = new URLSearchParams({ ...claim, shellId: shell.shellId, watch: '1' });
      const pending = app.app.inject({ method: 'GET', url: `${url}?${query}`, headers });
      const frame = BackendToAgent.parse(await agent.next((m) => m['eventType'] === 'shell.read'));
      if (frame.eventType !== 'shell.read') throw new Error('Expected shell.read');
      expect(frame.payload.owner).toEqual(claim);
      agent.sendRaw(
        createEvent('shell.read.result', {
          requestId: frame.payload.requestId,
          shells: [shell],
          output: { offset: 0, text: 'terminal', next: 8 },
        }),
      );
      const response = await pending;
      expect(response.statusCode).toBe(claim === owner ? 200 : 404);
      if (claim === owner)
        expect(response.json()).toMatchObject({ shells: [shell], output: { text: 'terminal' } });
      else expect(response.json()).not.toHaveProperty('output');
    }
  } finally {
    agent.ws.close();
  }
});

it('rejects an old or mismatched stop response before issuing a provider-scoped stop', async () => {
  const { agent, headers, url } = await setup();
  try {
    for (const candidate of [{ ...shell, owner: null }, { ...shell, owner: other }, shell]) {
      const pending = app.app.inject({
        method: 'POST',
        url: `${url}/${shell.shellId}/stop`,
        headers,
        payload: owner,
      });
      const scopeCheck = BackendToAgent.parse(await agent.next((m) => m['eventType'] === 'shell.read'));
      if (scopeCheck.eventType !== 'shell.read') throw new Error('Expected shell.read');
      agent.sendRaw(
        createEvent('shell.read.result', { requestId: scopeCheck.payload.requestId, shells: [candidate] }),
      );
      if (candidate === shell) {
        const stop = BackendToAgent.parse(await agent.next((m) => m['eventType'] === 'shell.stop'));
        if (stop.eventType !== 'shell.stop') throw new Error('Expected shell.stop');
        expect(stop.payload).toMatchObject({ owner, shellId: shell.shellId });
        agent.sendRaw(createEvent('shell.stopped', { requestId: stop.payload.requestId, stopped: true }));
      }
      expect((await pending).statusCode).toBe(candidate === shell ? 200 : 404);
    }
  } finally {
    agent.ws.close();
  }
});
