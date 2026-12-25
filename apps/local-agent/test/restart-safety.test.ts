// A restart of the agent (an update, `pocket-agent restart`, a crash) must not lose or repeat
// anything from the phone: queued messages are delivered by the next run, a turn that was running
// is reported interrupted (never run again), and a command the server re-sends is not run twice.
// Runs the real AgentService against a fake backend and a fake Claude Code.
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createEvent } from '@pocket-agent/protocol';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { savePolicy } from '../src/policy.js';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { AgentService } from '../src/service.js';

const DEVICE = '0190c1a0-0000-7000-8000-000000000002';
const SECRET = 'k'.repeat(43);
const dirs: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});
const tmp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'pa-restart-'));
  dirs.push(d);
  return d;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 8_000, what = 'condition') => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};

type Frame = { eventType: string; eventId?: string; sessionId?: string; payload: Record<string, unknown> };

async function fakeBackend() {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const b = {
    url: '',
    frames: [] as Frame[],
    socket: null as WebSocket | null,
    send(msg: unknown) {
      b.socket?.send(JSON.stringify(msg));
    },
    acks(commandId: string) {
      return b.frames
        .filter((f) => f.eventType === 'command.ack' && f.payload['commandId'] === commandId)
        .map(
          (f) =>
            `${String(f.payload['status'])}${f.payload['error'] ? `:${String(f.payload['error'])}` : ''}`,
        );
    },
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    wss.handleUpgrade(req, socket, head, (ws) => {
      b.socket = ws;
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as Frame;
        b.frames.push(f);
        // Acknowledge stored events, like the API does.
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

/** Claude Code stand-in: each user message is a turn; `hold` keeps turns running until released. */
function fakeClaude() {
  const turns: string[] = [];
  let hold = true;
  const releases: Array<() => void> = [];
  const fn: QueryFn = (args) => {
    const abort = (args.options as { abortController?: AbortController } | undefined)?.abortController;
    const gen = (async function* (): AsyncGenerator<SDKMessage> {
      yield { type: 'system', subtype: 'init', session_id: 'x' } as unknown as SDKMessage;
      for await (const m of args.prompt as AsyncIterable<SDKUserMessage>) {
        const c = m.message.content;
        turns.push(typeof c === 'string' ? c : JSON.stringify(c));
        if (hold) {
          await new Promise<void>((resolve, reject) => {
            releases.push(resolve);
            abort?.signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        yield { type: 'result', subtype: 'success', modelUsage: {}, usage: {} } as unknown as SDKMessage;
      }
    })();
    return Object.assign(gen, {
      interrupt: async () => undefined,
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
    }) as unknown as Query;
  };
  return {
    fn,
    turns,
    release() {
      hold = false;
      releases.splice(0).forEach((r) => r());
    },
  };
}

async function service(home: string, apiUrl: string, claude: QueryFn, root: string) {
  const svc = new AgentService({
    home,
    apiUrl,
    deviceId: DEVICE,
    secret: SECRET,
    agentVersion: '0.0.0-test',
    platform: 'windows',
    query: claude,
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
  });
  await svc.start();
  cleanups.push(() => svc.stop().catch(() => undefined));
  return svc;
}

const exec = (payload: Record<string, unknown>, sessionId?: string) =>
  createEvent(
    'command.execute',
    { commandId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 120_000).toISOString(), ...payload },
    sessionId ? { sessionId } : {},
  );

describe('restart safety (real service, fake backend and Claude Code)', () => {
  it('keeps queued messages, reports the running turn interrupted, and never runs anything twice', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    await savePolicy(home, {
      projects: [{ name: 'p', path: project }],
      folderAccess: 'allowed',
      observedInstructions: false,
      shareAttachments: false,
      remoteApproval: false,
    });
    const backend = await fakeBackend();

    // ── Run 1 ──
    const claude1 = fakeClaude();
    const svc1 = await service(home, backend.url, claude1.fn, root);
    await until(() => svc1.link.isOpen, 8_000, 'run 1 online');
    const start = exec({ commandType: 'session.start', projectPath: project, text: 'turn one' });
    backend.send(start);
    await until(
      () => backend.acks(start.payload.commandId).includes('Executing'),
      8_000,
      'turn one executing',
    );
    const sid = backend.frames.find(
      (f) =>
        f.eventType === 'command.ack' &&
        f.payload['commandId'] === start.payload.commandId &&
        f.payload['status'] === 'Executing',
    )!.payload['externalSessionId'] as string;
    await until(() => claude1.turns.length === 1, 8_000, 'turn one running');
    // A second message for the same chat waits behind the running turn.
    const queued = exec({ commandType: 'instruction', text: 'turn two' }, sid);
    backend.send(queued);
    await until(() => backend.acks(queued.payload.commandId).includes('Accepted'), 8_000, 'turn two queued');

    // Restart (an update, `pocket-agent restart`): a clean stop while the turn runs.
    await svc1.stop();
    expect(backend.acks(start.payload.commandId)).not.toContainEqual(expect.stringMatching(/^Failed/));
    expect(backend.acks(queued.payload.commandId)).not.toContainEqual(expect.stringMatching(/^Failed/));
    // The chat was not reported over.
    expect(
      backend.frames.some(
        (f) => f.eventType === 'agent.session.ended' && f.payload['externalSessionId'] === sid,
      ),
    ).toBe(false);
    const executing = JSON.parse(await readFile(path.join(home, 'executing-commands.json'), 'utf8'));
    expect(Object.keys(executing)).toEqual([start.payload.commandId]);
    const inflight = JSON.parse(await readFile(path.join(home, 'inflight-commands.json'), 'utf8'));
    expect(Object.keys(inflight)).toEqual([queued.payload.commandId]);

    // ── Run 2 ──
    const claude2 = fakeClaude();
    claude2.release(); // turns finish at once now
    const svc2 = await service(home, backend.url, claude2.fn, root);
    await until(() => svc2.link.isOpen, 8_000, 'run 2 online');
    // The interrupted turn: reported, explained in the chat, not run again.
    await until(
      () => backend.acks(start.payload.commandId).includes('Failed:interrupted_by_restart'),
      8_000,
      'interrupted report',
    );
    expect(
      backend.frames.some(
        (f) =>
          f.eventType === 'agent.output' &&
          f.sessionId === sid &&
          String(f.payload['text'] ?? '').includes('restarted while this was running'),
      ),
    ).toBe(true);
    // The queued message: delivered once by run 2, in the same chat.
    await until(
      () => backend.acks(queued.payload.commandId).includes('Completed'),
      8_000,
      'turn two completed',
    );
    expect(claude2.turns).toEqual(['turn two']);

    // The server re-sends both (their earlier acks were lost): neither runs again.
    backend.send(start);
    backend.send(queued);
    await sleep(500);
    expect(claude2.turns).toEqual(['turn two']);
    expect(backend.acks(start.payload.commandId).filter((a) => a === 'Executing')).toHaveLength(1);
  }, 60_000);

  it('a command an earlier run took, with its outcome lost, is reported unknown, not run again', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    await mkdir(project, { recursive: true });
    await mkdir(home, { recursive: true });
    await savePolicy(home, {
      projects: [{ name: 'p', path: project }],
      folderAccess: 'allowed',
      observedInstructions: false,
      shareAttachments: false,
      remoteApproval: false,
    });
    const backend = await fakeBackend();
    const c1 = fakeClaude();
    c1.release();
    const svc1 = await service(home, backend.url, c1.fn, root);
    await until(() => svc1.link.isOpen, 8_000, 'online');
    const start = exec({ commandType: 'session.start', projectPath: project, text: 'once' });
    backend.send(start);
    await until(() => backend.acks(start.payload.commandId).includes('Completed'), 8_000, 'completed');
    await svc1.stop();

    const c2 = fakeClaude();
    c2.release();
    const svc2 = await service(home, backend.url, c2.fn, root);
    await until(() => svc2.link.isOpen, 8_000, 'online again');
    backend.send(start); // re-sent after the restart
    await until(
      () => backend.acks(start.payload.commandId).includes('Failed:outcome_unknown_after_restart'),
      8_000,
      'unknown outcome',
    );
    expect(c2.turns).toEqual([]);
  }, 60_000);
});
