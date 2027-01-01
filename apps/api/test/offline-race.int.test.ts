// A PC that disconnects while the server is still writing that it is online.
import { createEvent } from '@pocket-agent/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

let t: TestApp;
let u: Awaited<ReturnType<typeof createUserWithSession>>;
beforeAll(async () => {
  t = await startTestApp();
  u = await createUserWithSession(t.ctx);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await deleteUser(t.ctx, u.user.id);
  await t.close();
});

it('is shown offline, not online for good', async () => {
  const d = await pairDevice(t, u.cookie);
  const status = async () =>
    (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: d.deviceId } })).status;
  const agent = await connectAgent(t, d);
  await agent.send(createEvent('device.heartbeat', { activeSessions: 0 }));
  await waitFor(async () => (await status()) === 'Online');
  await new Promise((r) => setTimeout(r, 300));

  // The database is slow with the next "Online".
  const device = t.ctx.prisma.device;
  const update = device.updateMany.bind(device);
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  let held = 0;
  vi.spyOn(device, 'updateMany').mockImplementation(((args: { data: { status?: string } }) =>
    (args.data.status === 'Online' ? (held++, slow) : Promise.resolve()).then(() =>
      update(args as never),
    )) as never);
  agent.sendRaw(createEvent('device.heartbeat', { activeSessions: 0 }));
  await waitFor(async () => held > 0);
  agent.ws.close();
  await agent.closed;
  await new Promise((r) => setTimeout(r, 300));
  release();
  await waitFor(async () => (await status()) === 'Offline');
  await new Promise((r) => setTimeout(r, 500));
  expect(await status()).toBe('Offline');
});
