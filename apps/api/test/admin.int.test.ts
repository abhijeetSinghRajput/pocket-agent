import { AdminUsersResponse, MeResponse } from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browser,
  createUserWithSession,
  deleteUser,
  pairDevice,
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

async function newUser(admin = false) {
  const u = await createUserWithSession(t.ctx);
  users.push(u.user.id);
  if (admin) await t.ctx.prisma.user.update({ where: { id: u.user.id }, data: { isAdmin: true } });
  return u;
}

const list = (cookie?: string) =>
  t.app.inject({ method: 'GET', url: '/admin/users', headers: browser(cookie) });

describe('admin page', () => {
  it('only admins see the users', async () => {
    expect((await list()).statusCode).toBe(401);
    const plain = await newUser();
    expect((await list(plain.cookie)).statusCode).toBe(403);
    const me = MeResponse.parse(
      (await t.app.inject({ method: 'GET', url: '/auth/me', headers: browser(plain.cookie) })).json(),
    );
    expect(me.user.isAdmin).toBe(false);
  });

  it('lists each user with how they sign in and what they use', async () => {
    const admin = await newUser(true);
    const other = await newUser();
    await pairDevice(t, other.cookie);
    const me = MeResponse.parse(
      (await t.app.inject({ method: 'GET', url: '/auth/me', headers: browser(admin.cookie) })).json(),
    );
    expect(me.user.isAdmin).toBe(true);

    const res = await list(admin.cookie);
    expect(res.statusCode).toBe(200);
    const body = AdminUsersResponse.parse(res.json());
    const row = body.users.find((u) => u.id === other.user.id);
    expect(row).toMatchObject({
      email: other.user.email,
      isAdmin: false,
      signIn: 'password',
      devices: 1,
      activeSessions: 1,
      chats: 0,
      workflows: 0,
    });
    expect(row?.lastSignInAt).toBeTruthy();
    expect(body.users.find((u) => u.id === admin.user.id)?.isAdmin).toBe(true);
    // Nothing secret leaves the API.
    expect(JSON.stringify(body)).not.toMatch(/passwordHash|tokenHash|googleUid/);
  });
});
