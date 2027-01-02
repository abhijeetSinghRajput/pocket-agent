// The 27 Dec 2026 incident with real session hosts, the real AgentService and Agent SDK, a stand-in
// Claude Code CLI and a fake backend (harness as in session-host-claude.test.ts).
import { query } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync as writeSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { savePolicy } from '../src/policy.js';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { AgentService } from '../src/service.js';
import { listHosts, type HostConnection } from '../src/session-host/client.js';

const tsx = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const hostMain = path.join(import.meta.dirname, '..', 'src', 'session-host', 'host-main.ts');
const fakeClaude = path.join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const dirs: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0))
    if (!process.env['KEEP_TMP']) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});
const tmp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'pa-claudehost-'));
  dirs.push(d);
  return d;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 15_000, what = 'condition') => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

type Frame = { eventType: string; eventId: string; sessionId?: string; payload: Record<string, unknown> };

async function fakeBackend() {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const b = {
    url: '',
    /** One copy per event id, as the API keeps them. */
    stored: new Map<string, Frame>(),
    received: 0,
    offline: false,
    socket: null as WebSocket | null,
    send: (m: unknown) => b.socket?.send(JSON.stringify(m)),
    events: (type: string) => [...b.stored.values()].filter((f) => f.eventType === type),
    acks: (id: string) =>
      [...b.stored.values()]
        .filter((f) => f.eventType === 'command.ack' && f.payload['commandId'] === id)
        .map(
          (f) =>
            `${String(f.payload['status'])}${f.payload['error'] ? `:${String(f.payload['error'])}` : ''}`,
        ),
    goOffline() {
      b.offline = true;
      for (const c of wss.clients) c.terminate();
    },
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    if (b.offline) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      b.socket = ws;
      ws.on('message', (d) => {
        if (b.offline) return;
        const f = JSON.parse(d.toString()) as Frame;
        b.received++;
        if (!b.stored.has(f.eventId)) b.stored.set(f.eventId, f);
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

/** What each stand-in Claude Code process did (one log per process). */
function claudeLog(root: string): Array<Record<string, unknown>> {
  return readdirSync(root)
    .filter((n) => n.startsWith('claude.log.'))
    .flatMap((n) =>
      readFileSync(path.join(root, n), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
}

async function setup() {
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
    remoteApproval: true,
  });
  const env = {
    POCKET_AGENT_CLAUDE_PATH: fakeClaude,
    FAKE_RELEASE: path.join(root, 'release'),
    FAKE_CLAUDE_LOG: path.join(root, 'claude.log'),
  };
  Object.assign(process.env, env);
  cleanups.push(async () => {
    for (const k of Object.keys(env)) delete process.env[k];
    for (const h of listHosts(home)) {
      try {
        process.kill(h.pid);
      } catch {
        /* gone */
      }
    }
  });
  const backend = await fakeBackend();
  type Extra = {
    beforeReattach?: () => Promise<void>;
    existing?: (name: string, real: () => Promise<HostConnection | null>) => Promise<HostConnection | null>;
    discoveryIntervalMs?: number;
    reconcileMs?: number;
  };
  const service = async (x: Extra = {}) => {
    const svc = new AgentService({
      ...(x.discoveryIntervalMs ? { discoveryIntervalMs: x.discoveryIntervalMs } : {}),
      ...(x.reconcileMs ? { reconcileMs: x.reconcileMs } : {}),
      home,
      apiUrl: backend.url,
      deviceId: '0190c1a0-0000-7000-8000-000000000004',
      secret: 'c'.repeat(43),
      agentVersion: '0.0.0-test',
      platform: 'windows',
      query: query as unknown as QueryFn,
      log: (l, m) => {
        if (process.env['DEBUG_HOSTS']) console.log(`[svc ${l}] ${m}`);
      },
      claudeDir: path.join(root, 'claude'),
      codexDir: path.join(root, 'codex'),
      antigravity: false,
      opencode: false,
      copilot: false,
      cursor: false,
      loadModels: false,
      mcpBridge: null,
      heartbeatMs: 60_000,
      sessionHosts: {
        ...(x.beforeReattach ? { beforeReattach: x.beforeReattach } : {}),
        ...(x.existing ? { existing: x.existing } : {}),
        launch: async (args) => {
          const child = spawn(process.execPath, [tsx, hostMain, ...args], {
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        },
      },
    });
    await svc.start();
    cleanups.push(() => svc.stop().catch(() => undefined));
    await until(() => svc.link.isOpen, 30_000, 'online');
    return svc;
  };
  const start = (text: string, resume?: string) => {
    const cmd = createEvent(
      'command.execute',
      {
        commandId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        commandType: 'session.start',
        projectPath: project,
        text,
        ...(resume ? { resume: true } : {}),
      },
      resume ? { sessionId: resume } : {},
    );
    backend.send(cmd);
    return cmd.payload.commandId;
  };
  return { root, home, env, backend, service, start, project };
}

const outputs = (b: Awaited<ReturnType<typeof fakeBackend>>, text: string) =>
  b.events('agent.output').filter((f) => String(f.payload['text'] ?? '').includes(text));


/** The chat a session.start created (its Executing ack names it). */
const chatOf = (b: Awaited<ReturnType<typeof fakeBackend>>, commandId: string) => {
  const f = [...b.stored.values()].find(
    (x) => x.eventType === 'command.ack' && x.payload['commandId'] === commandId && x.payload['externalSessionId'],
  );
  return f ? String(f.payload['externalSessionId']) : '';
};

/** Claude Code's own session files (what the process scan reads), one per hosted chat, alive. */
function writeClaudeSessionFiles(root: string, home: string, project: string) {
  const dir = path.join(root, 'claude', 'sessions');
  mkdirSync(dir, { recursive: true });
  for (const h of listHosts(home)) {
    const chatId = h.meta?.chatId;
    if (!chatId) continue;
    writeSync(path.join(dir, `${h.pid}.json`), JSON.stringify({ pid: h.pid, sessionId: chatId, cwd: project, status: 'busy' }));
  }
}

describe('incident 27 Dec 2026: hosted chats across a very slow, delayed runtime start', () => {
  it('slow start + a host that does not answer + the process scan: no chat ended, nothing lost or run twice, no "busy"', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const a = t.start('long task WAIT'); // a turn in progress (like the release chat)
    const b = t.start('hello'); // an idle chat
    const c = t.start('please APPROVE this'); // waiting for an approval
    await until(() => t.backend.acks(b).includes('Completed'), 30_000, 'b idle');
    await until(() => t.backend.events('agent.permission.requested').length === 1, 30_000, 'c asks');
    await until(() => claudeLog(t.root).some((e) => String(e['turn'] ?? '').includes('WAIT')), 30_000, 'a running');
    const [A, B, C] = [chatOf(t.backend, a), chatOf(t.backend, b), chatOf(t.backend, c)];
    expect(A && B && C).toBeTruthy();
    writeClaudeSessionFiles(t.root, t.home, t.project);
    const asked = t.backend.events('agent.permission.requested')[0]!;

    // The runtime goes (killed as hung on 27 Dec); its chats keep running in their hosts.
    await svc1.stop({ keepChats: true });

    // The new runtime: starts very slowly, A's host does not answer the first tries, and the
    // process scan runs every 200 ms (on 27 Dec it ran before the pick-up and ended all three).
    let misses = 3;
    const svc2 = await t.service({
      beforeReattach: () => sleep(3_000).then(() => undefined),
      existing: (name, real) => (name.includes(A) && misses-- > 0 ? Promise.resolve(null) : real()),
      discoveryIntervalMs: 200,
      reconcileMs: 1_000,
    });
    expect(svc2.chatsStatus().claimed).toContain(A); // not answering yet: still this PC's own
    await sleep(2_500); // ~12 scans while A is still being picked up
    await until(() => svc2.chatsStatus().running.includes(A), 20_000, 'A picked up by reconcile');

    // A's turn finishes once, after the restart; its output reaches the phone once.
    await writeFile(t.env.FAKE_RELEASE, 'go');
    await until(() => t.backend.acks(a).includes('Completed'), 30_000, 'a completed');
    // C's approval: asked once (the re-ask has the same id), answered once.
    t.backend.send(
      createEvent(
        'approval.decision',
        { approvalId: crypto.randomUUID(), requestId: String(asked.payload['requestId']), decision: 'allow' },
        { sessionId: C },
      ),
    );
    await until(() => t.backend.acks(c).includes('Completed'), 30_000, 'c completed');
    // B: the app (thinking it ended) asks to start it again: delivered to the running chat.
    const again = t.start('and again', B);
    await until(
      () => t.backend.acks(again).some((x) => x === 'Completed' || x.startsWith('Failed')),
      30_000,
      'b second message',
    );
    await sleep(1_500);

    expect(t.backend.events('agent.session.ended')).toEqual([]); // nothing ended ("process exited")
    expect(t.backend.acks(again)).toContain('Completed');
    expect(t.backend.acks(again).some((x) => x.includes('session_running'))).toBe(false);
    expect(t.backend.events('agent.permission.requested')).toHaveLength(1);
    expect(claudeLog(t.root).filter((e) => e['decision'])).toEqual([expect.objectContaining({ decision: 'allow' })]);
    expect(claudeLog(t.root).filter((e) => e['start'])).toHaveLength(3); // no chat started twice
    expect(claudeLog(t.root).filter((e) => String(e['turn'] ?? '').includes('WAIT'))).toHaveLength(1); // never re-run
    expect(t.backend.acks(a).filter((x) => x === 'Completed')).toHaveLength(1);
    expect(t.backend.acks(a).some((x) => x.includes('interrupted'))).toBe(false);
    expect(outputs(t.backend, 'done 1')).toHaveLength(3); // each chat's first reply, once
    expect(outputs(t.backend, 'done 2')).toHaveLength(1); // B's second reply, once
    // Nothing the chats said went missing from the live sessions, nor is any chat unaccounted for.
    expect(svc2.chatsStatus()).toMatchObject({ claimed: [], missing: [] });
    expect(new Set(svc2.chatsStatus().known)).toEqual(new Set([A, B, C]));
    // No observer ended or announced a hosted chat as an editor session.
    const observed = t.backend
      .events('agent.session.started')
      .filter((f) => [A, B, C].includes(String(f.sessionId)) && f.payload['mode'] === 'observed');
    expect(observed).toEqual([]);
  }, 180_000);

  it('an approval that expired while the runtime was down is denied, never asked on the phone again', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const c = t.start('please APPROVE this');
    await until(() => t.backend.events('agent.permission.requested').length === 1, 30_000, 'asked');
    const asked = t.backend.events('agent.permission.requested')[0]!;
    await svc1.stop({ keepChats: true });
    // The ask was first made 11 minutes ago (longer than the approval window): it expired.
    const key = `perm:${asked.sessionId}:${String(asked.payload['requestId'])}`;
    writeSync(path.join(t.home, 'approval-asks.json'), JSON.stringify({ [key]: Date.now() - 11 * 60_000 }));
    await t.service();
    await until(() => t.backend.acks(c).includes('Completed'), 30_000, 'turn went on without it');
    expect(t.backend.events('agent.permission.requested')).toHaveLength(1); // not asked again
    expect(t.backend.events('agent.permission.resolved').map((f) => f.payload['outcome'])).toEqual(['timeout']);
    expect(claudeLog(t.root).filter((e) => e['decision']).map((e) => e['decision'])).toEqual(['deny']);
  }, 120_000);
});
