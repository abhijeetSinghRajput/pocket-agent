import { createEvent } from '@pocket-agent/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  ORIGIN,
  pairDevice,
  sessionStarted,
  startTestApp,
  wsClient,
  type TestApp,
} from './helpers.js';

let t: TestApp;
let clientUrl: string;
const users: string[] = [];
beforeAll(async () => {
  t = await startTestApp();
  clientUrl = t.wsUrl.replace('/ws/agent', '/ws/client');
});
afterAll(async () => {
  for (const id of users) await deleteUser(t.ctx, id);
  await t.close();
});

async function newUser() {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  return u;
}

describe('/ws/client', () => {
  it('requires a session cookie and an allow-listed Origin', async () => {
    const u = await newUser();
    await expect(wsClient(clientUrl, { origin: ORIGIN }).opened).rejects.toThrow('HTTP 401');
    await expect(wsClient(clientUrl, { cookie: u.cookie }).opened).rejects.toThrow('HTTP 403');
    await expect(
      wsClient(clientUrl, { cookie: u.cookie, origin: 'https://evil.example' }).opened,
    ).rejects.toThrow('HTTP 403');
  });

  it("pushes live updates for the user's own devices and sessions only", async () => {
    const alice = await newUser();
    const bob = await newUser();
    const aliceTab = wsClient(clientUrl, browser(alice.cookie));
    const bobTab = wsClient(clientUrl, browser(bob.cookie));
    await Promise.all([aliceTab.opened, bobTab.opened]);

    const d = await pairDevice(t, alice.cookie);
    // Pairing itself is live: the phone waiting on the pairing screen hears of the new PC at once.
    const paired = await aliceTab.next((m) => m['eventType'] === 'device.status.changed');
    expect(paired).toMatchObject({ deviceId: d.deviceId });
    const agent = await connectAgent(t, d);
    const online = await aliceTab.next(
      (m) =>
        m['eventType'] === 'device.status.changed' &&
        (m['payload'] as { status: string }).status === 'Online',
    );
    expect(online).toMatchObject({ deviceId: d.deviceId, payload: { status: 'Online' } });

    const ext = `sess-${randomUUID()}`;
    await agent.send(sessionStarted(ext));
    const created = await aliceTab.next((m) => m['eventType'] === 'agent.event.created');
    const status = await aliceTab.next((m) => m['eventType'] === 'agent.status.changed');
    expect(created['sessionId']).toBe(status['sessionId']);
    expect((status['payload'] as { status: string }).status).toBe('WaitingForInput');

    agent.ws.close();
    await aliceTab.next(
      (m) =>
        m['eventType'] === 'device.status.changed' &&
        (m['payload'] as { status: string }).status === 'Offline',
    );

    await new Promise((r) => setTimeout(r, 200));
    expect(bobTab.inbox).toEqual([]); // nothing about Alice leaks to Bob
    aliceTab.ws.close();
    bobTab.ws.close();
  });

  it('passes a folder the PC points at on to the owner (not stored)', async () => {
    const u = await newUser();
    const tab = wsClient(clientUrl, browser(u.cookie));
    await tab.opened;
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    await agent.send(
      createEvent('device.settings', {
        projects: [{ name: 'work', path: '/home/me/work' }],
        observedInstructions: false,
        focus: { path: '/home/me/work/app' },
      }),
    );
    const focus = await tab.next((m) => m['eventType'] === 'device.workspace.focus');
    expect(focus).toMatchObject({ deviceId: d.deviceId, payload: { path: '/home/me/work/app' } });
    agent.ws.close();
    tab.ws.close();
  });

  it('relays a reply draft to the owner as the chat’s, and stores nothing (M10)', async () => {
    const u = await newUser();
    const tab = wsClient(clientUrl, browser(u.cookie));
    await tab.opened;
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    const ext = `sess-${randomUUID()}`;
    await agent.send(sessionStarted(ext));
    const status = await tab.next((m) => m['eventType'] === 'agent.status.changed');
    const before = await t.ctx.prisma.agentEvent.count({ where: { sessionId: String(status['sessionId']) } });

    agent.ws.send(
      JSON.stringify(createEvent('agent.output.draft', { text: 'Working on' }, { sessionId: ext })),
    );
    const draft = await tab.next((m) => m['eventType'] === 'agent.output.draft');
    expect(draft).toMatchObject({ sessionId: status['sessionId'], payload: { text: 'Working on' } });
    // A clear always goes through, even right after an update.
    agent.ws.send(JSON.stringify(createEvent('agent.output.draft', { text: '' }, { sessionId: ext })));
    expect(await tab.next((m) => m['eventType'] === 'agent.output.draft')).toMatchObject({
      payload: { text: '' },
    });
    // A chat this PC doesn't have: dropped.
    agent.ws.send(JSON.stringify(createEvent('agent.output.draft', { text: 'x' }, { sessionId: 'nope' })));

    await new Promise((r) => setTimeout(r, 200));
    expect(await t.ctx.prisma.agentEvent.count({ where: { sessionId: String(status['sessionId']) } })).toBe(
      before,
    );
    expect(tab.inbox.filter((m) => m['eventType'] === 'agent.output.draft')).toEqual([]);
    agent.ws.close();
    tab.ws.close();
  });

  it('closes the live socket when that login session signs out', async () => {
    const u = await newUser();
    const tab = wsClient(clientUrl, browser(u.cookie));
    await tab.opened;
    await t.app.inject({ method: 'POST', url: '/auth/logout', headers: browser(u.cookie) });
    expect((await tab.closed).code).toBe(4401);
  });

  describe('one-time tickets (dashboard on another site than the API)', () => {
    const ticket = async (cookie: string, headers = browser(cookie)) =>
      t.app.inject({ method: 'POST', url: '/ws/tickets', headers });

    it('a ticket opens one socket, once, without a cookie, and follows sign-out', async () => {
      const u = await newUser();
      const r = await ticket(u.cookie);
      expect(r.statusCode).toBe(200);
      const { ticket: tk } = r.json() as { ticket: string };

      const tab = wsClient(`${clientUrl}?ticket=${tk}`, { origin: ORIGIN });
      await tab.opened;
      // Single use.
      await expect(wsClient(`${clientUrl}?ticket=${tk}`, { origin: ORIGIN }).opened).rejects.toThrow(
        'HTTP 401',
      );

      await t.app.inject({ method: 'POST', url: '/auth/logout', headers: browser(u.cookie) });
      expect((await tab.closed).code).toBe(4401);
    });

    it('needs a signed-in, same-origin request; bad or reused tickets and foreign origins are refused', async () => {
      const u = await newUser();
      expect(
        (await t.app.inject({ method: 'POST', url: '/ws/tickets', headers: { origin: ORIGIN } })).statusCode,
      ).toBe(401);
      expect((await ticket(u.cookie, { cookie: u.cookie, origin: 'https://evil.example' })).statusCode).toBe(
        403,
      );
      await expect(wsClient(`${clientUrl}?ticket=nope`, { origin: ORIGIN }).opened).rejects.toThrow(
        'HTTP 401',
      );

      const { ticket: tk } = (await ticket(u.cookie)).json() as { ticket: string };
      await expect(
        wsClient(`${clientUrl}?ticket=${tk}`, { origin: 'https://evil.example' }).opened,
      ).rejects.toThrow('HTTP 403');
      // The phone app: a ticket from a bearer request (no origin), then a socket whose origin is
      // the API's own address (what Android's WebSocket sends) or none.
      const token = u.cookie.split('=')[1]!;
      const phone = { 'x-pocket-agent-client': 'mobile', authorization: `Bearer ${token}` };
      const apiOrigin = new URL(clientUrl.replace(/^ws/, 'http')).origin;
      for (const origin of [apiOrigin, null]) {
        const res = await t.app.inject({ method: 'POST', url: '/ws/tickets', headers: phone });
        expect(res.statusCode).toBe(200);
        const { ticket: pk } = res.json() as { ticket: string };
        const socket = wsClient(`${clientUrl}?ticket=${pk}`, origin ? { origin } : {});
        await socket.opened;
        socket.ws.close();
      }
      // A ticket minted before sign-out is dead after it.
      const { ticket: tk2 } = (await ticket(u.cookie)).json() as { ticket: string };
      await t.app.inject({ method: 'POST', url: '/auth/logout', headers: browser(u.cookie) });
      await expect(wsClient(`${clientUrl}?ticket=${tk2}`, { origin: ORIGIN }).opened).rejects.toThrow(
        'HTTP 401',
      );
    });
  });
});

describe('/ws/client keepalive', () => {
  it('sends a keepalive frame apps can see with each ping', async () => {
    const fast = await startTestApp({ pingIntervalMs: 200 });
    try {
      const u = await createUserWithSession(fast.ctx);
      users.push(u.user.id);
      const tab = wsClient(fast.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie));
      await tab.opened;
      expect(await tab.next((m) => m['keepalive'] === true, 3000)).toEqual({ keepalive: true });
      tab.ws.close();
    } finally {
      await fast.close();
    }
  });
});

describe('/ws/client after Redis comes back', () => {
  it('tells open apps to catch up (events published meanwhile were lost)', async () => {
    const own = await startTestApp();
    try {
      const u = await createUserWithSession(own.ctx);
      users.push(u.user.id);
      const tab = wsClient(own.wsUrl.replace('/ws/agent', '/ws/client'), browser(u.cookie));
      await tab.opened;
      // Drop this app's subscriber (as a Redis restart would); ioredis reconnects and re-subscribes. Only this
      // app's: other test files run their own apps at the same time.
      const name = `${own.ctx.env.REDIS_KEY_PREFIX}bus`.replace(/[^\w:.-]/g, '_');
      const list = String(await own.ctx.redis.call('CLIENT', 'LIST', 'TYPE', 'pubsub'));
      const mine = list
        .split('\n')
        .filter((line) => line.includes(` name=${name} `))
        .map((line) => /id=(\d+)/.exec(line)![1]!);
      expect(mine.length).toBe(1);
      await own.ctx.redis.call('CLIENT', 'KILL', 'ID', mine[0]!);
      expect(await tab.next((m) => m['resync'] === true, 8000)).toEqual({ resync: true });
      // Live events flow again afterwards.
      await pairDevice(own, u.cookie);
      await tab.next((m) => m['eventType'] === 'device.status.changed', 8000);
      tab.ws.close();
    } finally {
      await own.close();
    }
  });
});

describe('device settings announcements', () => {
  it('announces a PC only when its settings really change (apps refetch the PC list on it)', async () => {
    const u = await newUser();
    const tab = wsClient(clientUrl, browser(u.cookie));
    await tab.opened;
    const d = await pairDevice(t, u.cookie);
    const agent = await connectAgent(t, d);
    await tab.next(
      (m) =>
        m['eventType'] === 'device.status.changed' &&
        (m['payload'] as { status: string }).status === 'Online',
    );
    const settings = (projects: Array<{ name: string; path: string }>) =>
      createEvent('device.settings', { projects, observedInstructions: false, remoteApproval: true });
    const announced = () => tab.inbox.filter((m) => m['eventType'] === 'device.status.changed').length;

    await agent.send(settings([{ name: 'work', path: '/home/me/work' }]));
    await tab.next((m) => m['eventType'] === 'device.status.changed');
    // Let the connection's own announcements (connect, first heartbeat) settle, then count from here.
    await new Promise((r) => setTimeout(r, 500));
    const before = announced();
    // The same settings again (a PC resends them from several loops): nothing to announce.
    await agent.send(settings([{ name: 'work', path: '/home/me/work' }]));
    await agent.send(settings([{ name: 'work', path: '/home/me/work' }]));
    await new Promise((r) => setTimeout(r, 300));
    expect(announced()).toBe(before);
    // A real change is.
    await agent.send(settings([{ name: 'other', path: '/home/me/other' }]));
    await tab.next((m) => m['eventType'] === 'device.status.changed');
    const stored = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: d.deviceId } });
    expect(stored.projects).toEqual([{ name: 'other', path: '/home/me/other' }]);
    agent.ws.close();
    tab.ws.close();
  });
});
