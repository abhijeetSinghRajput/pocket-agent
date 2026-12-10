import { randomUUID } from 'node:crypto';
import { createEvent, type IntegrationMirror } from '@pocket-agent/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  browser,
  connectAgent,
  createUserWithSession,
  deleteUser,
  pairDevice,
  startTestApp,
  type TestApp,
} from './helpers.js';

/**
 * Milestone 8.2 on the server: PCs from 3.6.0 learn `integrations.v4`; adding Google Calendar and converting a custom
 * server to it are sent to a PC only while the connector's switch is on AND bound completion is required, and only to
 * 3.6.0+ PCs. With the switches off (the default), nothing changes for anyone.
 */

const KEY = {
  keyId: '4012f9f6d3b9f28823f66627dd67d09e',
  publicKey: 'A'.repeat(43),
  fingerprint: '1H22-223R-SC4K-ASGE-F4ZF-JT86-76KJ-HNEX',
};
const CAL_ID = '01a25df5-2438-72ac-99fa-77bc00a791d5';
const calendar: IntegrationMirror = {
  id: 'google_calendar',
  name: 'Google Calendar',
  template: 'remote',
  origin: 'phone',
  trust: 'untrusted',
  enabled: true,
  transport: 'http',
  url: 'https://calendarmcp.googleapis.com/mcp/v1',
  agents: 'all',
  auth: 'none',
  google: null,
  secrets: [],
  status: { state: 'ready', error: null, protocolVersion: null, checkedAt: null },
  tools: [],
  connectionId: CAL_ID,
  provider: 'remote:calendarmcp.googleapis.com',
  connectionRevision: 3,
};

const apps: TestApp[] = [];
const users: Array<[TestApp, string]> = [];
let off: TestApp;
let on: TestApp;
beforeAll(async () => {
  off = await startTestApp({ integrationWaitMs: 1500 });
  on = await startTestApp({
    integrationWaitMs: 1500,
    env: { CATALOG_GOOGLE_CALENDAR: 'true', OAUTH_BOUND_COMPLETION_REQUIRED: 'true' },
  });
  apps.push(off, on);
});
afterAll(async () => {
  for (const [t, id] of users) await deleteUser(t.ctx, id);
  for (const t of apps) await t.close();
});

async function setup(t: TestApp, agentVersion: string) {
  const u = await createUserWithSession(t.ctx);
  users.push([t, u.user.id]);
  const d = await pairDevice(t, u.cookie);
  const agent = await connectAgent(t, d);
  await agent.send(
    createEvent('device.connected', { agentVersion, platform: 'windows', hostname: 'TEST-PC' }),
  );
  const features = (await agent.next((m) => m['eventType'] === 'server.features', 5000))['payload'] as {
    features: string[];
  };
  agent.sendRaw(
    createEvent('integrations.snapshot', {
      revision: 7,
      integrations: [calendar],
      key: KEY,
      phoneChanges: true,
    }),
  );
  // Let the snapshot land before asking.
  await new Promise((r) => setTimeout(r, 300));
  const post = (url: string, payload: unknown) =>
    t.app.inject({ method: 'POST', url, headers: browser(u.cookie), payload: payload as object });
  const convert = (over: Record<string, unknown> = {}) =>
    post(`/devices/${d.deviceId}/integrations/google_calendar/convert`, {
      idempotencyKey: randomUUID(),
      connector: 'google-calendar',
      ifConnectionRevision: 3,
      ...over,
    });
  const addCalendar = () =>
    post(`/devices/${d.deviceId}/integrations`, {
      idempotencyKey: randomUUID(),
      template: 'google_calendar',
    });
  /** Integration requests the PC received within a short window. */
  const received = async (ms = 400) => {
    const got: Record<string, unknown>[] = [];
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const m = await agent
        .next((x) => x['eventType'] === 'integration.request', Math.max(1, until - Date.now()))
        .catch(() => null);
      if (m) got.push((m['payload'] as { request: Record<string, unknown> }).request);
    }
    return got;
  };
  return { u, d, agent, features: features.features, convert, addCalendar, received, post };
}

describe('integrations.v4 announcement', () => {
  it('is announced only to 3.6.0+ PCs', async () => {
    expect((await setup(off, '3.6.0')).features).toContain('integrations.v4');
    expect((await setup(off, '3.5.7')).features).not.toContain('integrations.v4');
  });
});

describe('with the switches off (default)', () => {
  it('refuses conversion and Google Calendar adds, and the PC is never asked', async () => {
    const s = await setup(off, '3.6.0');
    const c = await s.convert();
    expect(c.statusCode).toBe(409);
    expect(c.json().error).toBe('not_available');
    const a = await s.addCalendar();
    expect(a.statusCode).toBe(409);
    expect(a.json().error).toBe('not_available');
    expect(await s.received()).toEqual([]);
  });

  it('still sends ordinary adds (Gmail) to the PC', async () => {
    const s = await setup(off, '3.6.0');
    const pending = s.post(`/devices/${s.d.deviceId}/integrations`, {
      idempotencyKey: randomUUID(),
      template: 'gmail',
    });
    const frame = await s.agent.next((m) => m['eventType'] === 'integration.request', 5000);
    expect((frame['payload'] as { request: { action: string; template: string } }).request).toMatchObject({
      action: 'add',
      template: 'gmail',
    });
    await pending;
  });
});

describe('with the switches on', () => {
  it('refuses a PC older than 3.6.0 (agent_outdated), and the PC is never asked', async () => {
    const s = await setup(on, '3.5.7');
    const c = await s.convert();
    expect(c.statusCode).toBe(409);
    expect(c.json().error).toBe('agent_outdated');
    expect((await s.addCalendar()).json().error).toBe('agent_outdated');
    expect(await s.received()).toEqual([]);
  });

  it('requires the connection revision for conversion', async () => {
    const s = await setup(on, '3.6.0');
    const r = await s.post(`/devices/${s.d.deviceId}/integrations/google_calendar/convert`, {
      idempotencyKey: randomUUID(),
      connector: 'google-calendar',
    });
    expect(r.statusCode).toBe(400);
    expect(await s.received()).toEqual([]);
  });

  it('refuses unknown connectors and connectors without a switch', async () => {
    const s = await setup(on, '3.6.0');
    for (const connector of ['nope', 'notion', 'gmail']) {
      const r = await s.convert({ connector });
      expect(r.json().error, connector).toBe('not_available');
    }
    expect(await s.received()).toEqual([]);
  });

  it('sends exactly one conversion to a 3.6.0 PC and audits ids only', async () => {
    const s = await setup(on, '3.6.0');
    const pending = s.convert();
    const frame = await s.agent.next((m) => m['eventType'] === 'integration.request', 5000);
    const payload = frame['payload'] as {
      requestId: string;
      ifConnectionRevision?: number;
      request: Record<string, unknown>;
    };
    expect(payload.request).toEqual({
      action: 'convert_to_connector',
      integrationId: 'google_calendar',
      connectionId: CAL_ID,
      connector: 'google-calendar',
    });
    expect(payload.ifConnectionRevision).toBe(3);
    s.agent.sendRaw(
      createEvent('integration.result', {
        requestId: payload.requestId,
        ok: true,
        revision: 8,
        integration: {
          ...calendar,
          template: 'google_calendar',
          provider: 'google-calendar',
          connectionRevision: 4,
        },
      }),
    );
    const r = await pending;
    expect(r.statusCode, r.body).toBe(200);
    expect(await s.received()).toEqual([]); // exactly one
    const audit = await on.ctx.prisma.auditLog.findFirstOrThrow({
      where: { userId: s.u.user.id, action: 'integration.changed' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.metadata).toEqual({
      integrationId: 'google_calendar',
      connectionId: CAL_ID,
      connector: 'google-calendar',
    });
  });

  it('sends a Google Calendar add to a 3.6.0 PC', async () => {
    const s = await setup(on, '3.6.0');
    const pending = s.addCalendar();
    const frame = await s.agent.next((m) => m['eventType'] === 'integration.request', 5000);
    expect((frame['payload'] as { request: Record<string, unknown> }).request).toEqual({
      action: 'add',
      template: 'google_calendar',
    });
    await pending;
  });
});
