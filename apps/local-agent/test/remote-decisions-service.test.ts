// Duplicate approval decisions through the real AgentService (session hosts on, so decisions are
// held for a chat that asks again after a restart), against a fake server that records the PC's
// outcomes. The server keeps the FIRST outcome per approval (applyDecisionAck closes only a Pending
// approval), so a "stale" followed by an "applied" means the tool ran while the phone shows
// Cancelled (found 1 Jan 2027). No chats are started: the request is asked through the service's
// own ApprovalBroker, as a chat's permission request does.
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { AgentService } from '../src/service.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 15_000, what = 'condition') => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};
type Frame = { eventType: string; eventId: string; payload: Record<string, unknown> };

async function fakeServer() {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const b = {
    url: '',
    frames: [] as Frame[],
    socket: null as WebSocket | null,
    send: (m: unknown) => b.socket?.send(JSON.stringify(m)),
    /** The outcomes the PC reported for an approval, in order (one per event id). */
    outcomes: (approvalId: string) =>
      b.frames
        .filter((f) => f.eventType === 'approval.decision.ack' && f.payload['approvalId'] === approvalId)
        .map((f) => String(f.payload['result'])),
  };
  const seen = new Set<string>();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    wss.handleUpgrade(req, socket, head, (ws) => {
      b.socket = ws;
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as Frame;
        if (!seen.has(f.eventId)) {
          seen.add(f.eventId);
          b.frames.push(f);
        }
        if (f.eventId) ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
      });
      ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  b.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return b;
}

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pa-decisions-svc-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }).catch(() => undefined));
  const home = path.join(root, 'home');
  const server = await fakeServer();
  const service = async () => {
    const svc = new AgentService({
      home,
      apiUrl: server.url,
      deviceId: '0190c1a0-0000-7000-8000-000000000005',
      secret: 'd'.repeat(43),
      agentVersion: '0.0.0-test',
      platform: 'windows',
      query: query as unknown as QueryFn,
      log: () => undefined,
      claudeDir: path.join(root, 'claude'),
      codexDir: path.join(root, 'codex'),
      antigravity: false,
      opencode: false,
      copilot: false,
      cursor: false,
      loadModels: false,
      mcpBridge: null,
      heartbeatMs: 60_000,
      // Session hosts on: decisions are held for a chat's ask. No chat is started, so none launches.
      sessionHosts: { launch: async () => undefined },
    });
    await svc.start();
    cleanups.push(() => svc.stop().catch(() => undefined));
    await until(() => svc.link.isOpen, 30_000, 'online');
    return svc;
  };
  const decision = (approvalId: string, requestId: string, d: 'allow' | 'deny' = 'allow') =>
    createEvent('approval.decision', { approvalId, requestId, decision: d }, { sessionId: 'chat-1' });
  return { server, service, decision };
}

describe('duplicate approval decisions (AgentService, session hosts)', () => {
  it('a copy re-sent while the first is held: applied once, the PC never reports it stale', async () => {
    const t = await setup();
    const svc = await t.service();
    const approvalId = crypto.randomUUID();
    t.server.send(t.decision(approvalId, 'req-dup'));
    await sleep(300);
    t.server.send(t.decision(approvalId, 'req-dup')); // re-sent (reconnect / bus recovery)
    await sleep(300);
    // The chat asks (again, after a restart) for that request.
    expect(await svc.approvals.wait('req-dup', 5_000)).toEqual({ behavior: 'allow' });
    await until(() => t.server.outcomes(approvalId).length >= 1, 5_000, 'outcome');
    await sleep(300);
    expect(t.server.outcomes(approvalId)).toEqual(['applied']);
    // Nothing is left that a further ask could get.
    expect(await svc.approvals.wait('req-dup', 100)).toBeNull();
  }, 60_000);

  it('a decision that arrives after the PC cancelled the request is stale at once and never applied', async () => {
    const t = await setup();
    const svc = await t.service();
    const waiting = svc.approvals.wait('req-cancel', 10_000);
    svc.approvals.cancel('req-cancel'); // answered on the PC / interrupted (the PC reported it)
    expect(await waiting).toBeNull();
    const approvalId = crypto.randomUUID();
    t.server.send(t.decision(approvalId, 'req-cancel'));
    await until(() => t.server.outcomes(approvalId).length >= 1, 5_000, 'outcome');
    expect(t.server.outcomes(approvalId)).toEqual(['stale']);
    expect(await svc.approvals.wait('req-cancel', 200)).toBeNull();
    expect(t.server.outcomes(approvalId)).toEqual(['stale']);
  }, 60_000);

  it('held across a restart and re-sent after the reconnect: applied once by the next runtime', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const approvalId = crypto.randomUUID();
    t.server.send(t.decision(approvalId, 'req-restart'));
    await sleep(300);
    await svc1.stop({ keepChats: true });
    const svc2 = await t.service(); // picks the journal up: held again for the chat's ask
    t.server.send(t.decision(approvalId, 'req-restart')); // the server re-sends it on connect
    await sleep(300);
    expect(await svc2.approvals.wait('req-restart', 5_000)).toEqual({ behavior: 'allow' });
    await until(() => t.server.outcomes(approvalId).length >= 1, 5_000, 'outcome');
    await sleep(300);
    expect(t.server.outcomes(approvalId)).toEqual(['applied']);
  }, 90_000);
});
