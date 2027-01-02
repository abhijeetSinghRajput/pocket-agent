// Phase 4c: Claude Code chats in session hosts. The real AgentService and Claude Agent SDK, real
// host processes, a stand-in Claude Code CLI (same stream-json protocol) and a fake backend that,
// like the API, keeps one copy of each event id.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { savePolicy } from '../src/policy.js';
import type { QueryFn } from '../src/providers/claude-code/managed.js';
import { AgentService } from '../src/service.js';
import { ApprovalJournal } from '../src/approval-journal.js';
import { durableId, HostAcker } from '../src/session-host/acks.js';
import { existingHost, IncompatibleHostError, listHosts } from '../src/session-host/client.js';
import { hostPipe, readHostInfo, writeHostInfo } from '../src/session-host/protocol.js';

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
  const service = async () => {
    const svc = new AgentService({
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
    await until(() => svc.link.isOpen, 15_000, 'online');
    return svc;
  };
  const start = (text: string) => {
    const cmd = createEvent('command.execute', {
      commandId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      commandType: 'session.start',
      projectPath: project,
      text,
    });
    backend.send(cmd);
    return cmd.payload.commandId;
  };
  return { root, home, env, backend, service, start };
}

const outputs = (b: Awaited<ReturnType<typeof fakeBackend>>, text: string) =>
  b.events('agent.output').filter((f) => String(f.payload['text'] ?? '').includes(text));

describe('Claude Code chats across a runtime restart (session hosts)', () => {
  it('a running turn finishes after the restart: once, not interrupted, not re-run', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const id = t.start('long task WAIT');
    await until(() => t.backend.acks(id).includes('Executing'), 30_000, 'executing');
    await until(() => claudeLog(t.root).some((e) => e['turn']), 15_000, 'turn running');
    const hostPid = listHosts(t.home)[0]!.pid;

    await svc1.stop({ keepChats: true });
    expect(t.backend.acks(id)).not.toContainEqual(expect.stringMatching(/^Failed/));
    await writeFile(t.env.FAKE_RELEASE, 'go');

    await t.service();
    await until(() => t.backend.acks(id).includes('Completed'), 20_000, 'completed');
    expect(t.backend.acks(id).filter((a) => a === 'Completed')).toHaveLength(1);
    expect(t.backend.acks(id).some((a) => a.includes('interrupted'))).toBe(false);
    expect(claudeLog(t.root).filter((e) => e['turn'])).toHaveLength(1); // never re-run
    expect(claudeLog(t.root).filter((e) => e['start'])).toHaveLength(1); // the same Claude Code
    expect(listHosts(t.home)[0]!.pid).toBe(hostPid);
    expect(outputs(t.backend, 'done 1')).toHaveLength(1);
  }, 90_000);

  it('the next message to a chat picked up after a restart runs in it (not "session_running")', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const first = t.start('hello');
    await until(() => t.backend.acks(first).includes('Completed'), 30_000, 'first turn');
    const chat = String(t.backend.events('agent.output')[0]!['sessionId']);
    await svc1.stop({ keepChats: true });
    await t.service();
    const next = createEvent(
      'command.execute',
      {
        commandId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        commandType: 'instruction',
        text: 'and again',
      },
      { sessionId: chat },
    );
    t.backend.send(next);
    await until(
      () => t.backend.acks(next.payload.commandId).some((a) => a === 'Completed' || a.startsWith('Failed')),
      30_000,
      'second turn',
    );
    expect(t.backend.acks(next.payload.commandId)).toContain('Completed');
    expect(claudeLog(t.root).filter((e) => e['start'])).toHaveLength(1); // the same Claude Code
  }, 90_000);

  it('an approval asked before the restart is answered after it, exactly once', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const id = t.start('please APPROVE this');
    await until(() => t.backend.events('agent.permission.requested').length === 1, 30_000, 'approval asked');
    const asked = t.backend.events('agent.permission.requested')[0]!;
    const requestId = String(asked.payload['requestId']);

    await svc1.stop({ keepChats: true });
    // Claude Code is still waiting for the answer, in its host.
    expect(claudeLog(t.root).some((e) => e['decision'])).toBe(false);

    await t.service();
    await sleep(1_500);
    // Asked again by the new runtime with the same event id: the phone still has one request.
    expect(t.backend.events('agent.permission.requested')).toHaveLength(1);
    expect(t.backend.received).toBeGreaterThan(t.backend.stored.size); // it was sent again, deduplicated
    const decision = (approvalId: string) =>
      createEvent(
        'approval.decision',
        { approvalId, requestId, decision: 'allow' },
        { sessionId: asked.sessionId! },
      );
    const approvalId = crypto.randomUUID();
    t.backend.send(decision(approvalId));
    t.backend.send(decision(approvalId)); // re-sent (a reconnect): applied once
    if (process.env['DEBUG_HOSTS']) {
      await sleep(2000);
      console.log('ACKS', JSON.stringify(t.backend.events('approval.decision.ack').map((f) => f.payload)));
      console.log(
        'PERM',
        JSON.stringify(t.backend.events('agent.permission.requested').map((f) => f.payload)),
      );
      console.log(
        'RESOLVED',
        JSON.stringify(t.backend.events('agent.permission.resolved').map((f) => f.payload)),
      );
    }
    await until(() => t.backend.acks(id).includes('Completed'), 20_000, 'completed');
    await sleep(500);
    expect(claudeLog(t.root).filter((e) => e['decision'])).toEqual([
      expect.objectContaining({ decision: 'allow' }),
    ]);
    expect(claudeLog(t.root).some((e) => e['unexpected_response'])).toBe(false);
    const acks = t.backend.events('approval.decision.ack').map((f) => f.payload['result']);
    expect(acks.every((r) => r === 'applied')).toBe(true);
    expect(outputs(t.backend, 'done 1 (tool allow)')).toHaveLength(1);
  }, 90_000);

  it('a decision that arrives before the picked-up chat asks again is held and applied', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const id = t.start('APPROVE early');
    await until(() => t.backend.events('agent.permission.requested').length === 1, 30_000, 'approval asked');
    const asked = t.backend.events('agent.permission.requested')[0]!;
    await svc1.stop({ keepChats: true });
    const old = t.backend.socket;
    // The server sends the decision the moment the PC is back (before the chat asks again).
    const svc2Promise = t.service();
    await until(() => t.backend.socket !== old && t.backend.socket?.readyState === 1, 15_000, 'reconnected');
    t.backend.send(
      createEvent(
        'approval.decision',
        {
          approvalId: crypto.randomUUID(),
          requestId: String(asked.payload['requestId']),
          decision: 'deny',
          message: 'no',
        },
        { sessionId: asked.sessionId! },
      ),
    );
    await svc2Promise;
    if (process.env['DEBUG_HOSTS']) {
      await sleep(3000);
      console.log('ACKS', JSON.stringify(t.backend.events('approval.decision.ack').map((f) => f.payload)));
      console.log('LOG', JSON.stringify(claudeLog(t.root)));
    }
    await until(() => t.backend.acks(id).includes('Completed'), 20_000, 'completed');
    expect(
      claudeLog(t.root)
        .filter((e) => e['decision'])
        .map((e) => e['decision']),
    ).toEqual(['deny']);
  }, 90_000);

  it('a restart during a network outage loses nothing and duplicates nothing', async () => {
    const t = await setup();
    const svc1 = await t.service();
    const id = t.start('outage WAIT');
    await until(() => t.backend.acks(id).includes('Executing'), 30_000, 'executing');
    t.backend.goOffline();
    await writeFile(t.env.FAKE_RELEASE, 'go'); // the turn ends while the PC can't reach the server
    await until(() => claudeLog(t.root).some((e) => e['done']), 15_000, 'turn done');
    await sleep(500);
    // The runtime restarts before the network comes back: its unsent events die with it.
    await svc1.stop({ keepChats: true });
    t.backend.offline = false;
    await t.service();
    await until(() => t.backend.acks(id).includes('Completed'), 25_000, 'completed after the outage');
    expect(outputs(t.backend, 'done 1')).toHaveLength(1);
    expect(t.backend.acks(id).filter((a) => a === 'Completed')).toHaveLength(1);
  }, 90_000);

  it('a deliberate stop ends the chat, its Claude Code and its host', async () => {
    const t = await setup();
    const svc = await t.service();
    const id = t.start('hello');
    await until(() => t.backend.acks(id).includes('Completed'), 30_000, 'completed');
    const info = listHosts(t.home)[0]!;
    await svc.stop();
    await until(() => listHosts(t.home).length === 0, 10_000, 'host gone');
    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    await until(
      () => gone(info.pid) && (!info.childPid || gone(info.childPid)),
      10_000,
      'host and Claude Code ended',
    );
  }, 90_000);
});

describe('approval decisions across restarts (complete, exactly once)', () => {
  /** A chat waits for an approval; the runtime goes away; returns what was asked. */
  async function askedThenRestart(t: Awaited<ReturnType<typeof setup>>, text: string) {
    const svc1 = await t.service();
    const id = t.start(text);
    await until(() => t.backend.events('agent.permission.requested').length === 1, 30_000, 'asked');
    const asked = t.backend.events('agent.permission.requested')[0]!;
    return { svc1, id, asked, requestId: String(asked.payload['requestId']) };
  }

  it('a decision a runtime received but died before applying is applied by the next one, answers included', async () => {
    const t = await setup();
    const { svc1, id, asked, requestId } = await askedThenRestart(t, 'please ASK me');
    await svc1.stop({ keepChats: true });
    // What the runtime that died had on disk: the decision, whole.
    const approvalId = crypto.randomUUID();
    new ApprovalJournal(t.home).received({
      approvalId,
      requestId,
      sessionId: asked.sessionId!,
      decision: { behavior: 'allow', answers: { 'Which color?': 'Blue' } },
    });
    await t.service();
    await until(() => t.backend.acks(id).includes('Completed'), 25_000, 'completed');
    const d = claudeLog(t.root).filter((e) => e['decision']);
    expect(d).toEqual([expect.objectContaining({ decision: 'allow', answers: { 'Which color?': 'Blue' } })]);
    await until(
      () => t.backend.events('approval.decision.ack').some((f) => f.payload['approvalId'] === approvalId),
      10_000,
      'confirmed',
    );
    expect(
      t.backend
        .events('approval.decision.ack')
        .filter((f) => f.payload['approvalId'] === approvalId)
        .map((f) => f.payload['result']),
    ).toEqual(['applied']);
  }, 90_000);

  it('"allow for this session" survives too', async () => {
    const t = await setup();
    const { svc1, id, asked, requestId } = await askedThenRestart(t, 'please APPROVE');
    await svc1.stop({ keepChats: true });
    new ApprovalJournal(t.home).received({
      approvalId: crypto.randomUUID(),
      requestId,
      sessionId: asked.sessionId!,
      decision: { behavior: 'allow', remember: true },
    });
    await t.service();
    await until(() => t.backend.acks(id).includes('Completed'), 25_000, 'completed');
    expect(claudeLog(t.root).filter((e) => e['decision'])).toEqual([
      expect.objectContaining({ decision: 'allow', remembered: 1 }),
    ]);
  }, 90_000);

  it('an approval applied whose confirmation never reached the server is confirmed after the restart', async () => {
    const t = await setup();
    const { svc1, id, asked, requestId } = await askedThenRestart(t, 'please APPROVE again');
    const approvalId = crypto.randomUUID();
    t.backend.send(
      createEvent(
        'approval.decision',
        { approvalId, requestId, decision: 'allow' },
        { sessionId: asked.sessionId! },
      ),
    );
    // The network drops right then: the PC applies it, its confirmation never arrives.
    await until(() => claudeLog(t.root).some((e) => e['decision']), 10_000, 'applied');
    t.backend.goOffline();
    await sleep(300);
    await svc1.stop({ keepChats: true });
    t.backend.offline = false;
    await t.service();
    await until(
      () => t.backend.events('approval.decision.ack').some((f) => f.payload['approvalId'] === approvalId),
      15_000,
      'confirmed after the restart',
    );
    expect(
      t.backend
        .events('approval.decision.ack')
        .filter((f) => f.payload['approvalId'] === approvalId)
        .map((f) => f.payload['result']),
    ).toEqual(['applied']);
    await until(() => t.backend.acks(id).includes('Completed'), 20_000, 'completed');
    expect(claudeLog(t.root).filter((e) => e['decision'])).toHaveLength(1);
  }, 90_000);
});

describe('session host lifecycle', () => {
  it('an orphaned host ends when idle, never while its turn runs', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const release = path.join(root, 'release');
    const spec = Buffer.from(
      JSON.stringify({ kind: 'claude', command: process.execPath, args: [fakeClaude], shell: false }),
    ).toString('base64url');
    await mkdir(path.join(home, 'hosts'), { recursive: true });
    await writeFile(
      path.join(home, 'hosts', 'claude-x.env.json'),
      JSON.stringify({
        ...process.env,
        FAKE_RELEASE: release,
        FAKE_CLAUDE_LOG: path.join(root, 'claude.log'),
      }),
    );
    const child = spawn(
      process.execPath,
      [
        tsx,
        hostMain,
        '--home',
        home,
        '--name',
        'claude-x',
        '--spec',
        spec,
        '--token',
        'tok',
        '--idle-ms',
        '1500',
      ],
      { stdio: 'ignore' },
    );
    cleanups.push(() => child.kill());
    await until(() => !!readHostInfo(home, 'claude-x'), 15_000, 'host up');
    // A runtime starts a turn, then goes away for good.
    const sock = net.connect(hostPipe(home, 'claude-x'));
    await new Promise((r) => sock.on('connect', r));
    sock.write(`${JSON.stringify({ h: 'hello', token: 'tok' })}\n`);
    sock.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'orphan WAIT' } })}\n`);
    await until(() => claudeLog(root).some((e) => e['turn']), 10_000, 'turn running');
    sock.destroy();
    await sleep(5_000); // well past the idle time
    expect(readHostInfo(home, 'claude-x')).not.toBeNull(); // busy: kept
    await writeFile(release, 'go');
    await until(() => readHostInfo(home, 'claude-x') === null, 15_000, 'idle orphan ended');
  }, 60_000);

  it('a busy host ends when Pocket Agent is stopped on purpose (stop, disconnect, uninstall)', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const spec = Buffer.from(
      JSON.stringify({ kind: 'claude', command: process.execPath, args: [fakeClaude], shell: false }),
    ).toString('base64url');
    await mkdir(path.join(home, 'hosts'), { recursive: true });
    await writeFile(
      path.join(home, 'hosts', 'claude-y.env.json'),
      JSON.stringify({
        ...process.env,
        FAKE_RELEASE: path.join(root, 'never'),
        FAKE_CLAUDE_LOG: path.join(root, 'claude.log'),
      }),
    );
    const child = spawn(
      process.execPath,
      [tsx, hostMain, '--home', home, '--name', 'claude-y', '--spec', spec, '--token', 'tok'],
      {
        stdio: 'ignore',
      },
    );
    cleanups.push(() => child.kill());
    await until(() => !!readHostInfo(home, 'claude-y'), 15_000, 'host up');
    const sock = net.connect(hostPipe(home, 'claude-y'));
    await new Promise((r) => sock.on('connect', r));
    sock.write(`${JSON.stringify({ h: 'hello', token: 'tok' })}\n`);
    sock.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'long WAIT' } })}\n`);
    await until(() => claudeLog(root).some((e) => e['turn']), 10_000, 'turn running');
    sock.destroy();
    await writeFile(
      path.join(home, 'desired-state.json'),
      JSON.stringify({ state: 'stopped', reason: 'disconnect', at: '' }),
    );
    await until(() => readHostInfo(home, 'claude-y') === null, 20_000, 'host ended');
  }, 60_000);

  it('a "stop" from the app keeps chats running; "stop all" ends them', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const spec = Buffer.from(
      JSON.stringify({ kind: 'claude', command: process.execPath, args: [fakeClaude], shell: false }),
    ).toString('base64url');
    await mkdir(path.join(home, 'hosts'), { recursive: true });
    await writeFile(
      path.join(home, 'hosts', 'claude-k.env.json'),
      JSON.stringify({
        ...process.env,
        FAKE_RELEASE: path.join(root, 'never'),
        FAKE_CLAUDE_LOG: path.join(root, 'claude.log'),
      }),
    );
    const child = spawn(
      process.execPath,
      [tsx, hostMain, '--home', home, '--name', 'claude-k', '--spec', spec, '--token', 'tok'],
      {
        stdio: 'ignore',
      },
    );
    cleanups.push(() => child.kill());
    await until(() => !!readHostInfo(home, 'claude-k'), 15_000, 'host up');
    const sock = net.connect(hostPipe(home, 'claude-k'));
    await new Promise((r) => sock.on('connect', r));
    sock.write(`${JSON.stringify({ h: 'hello', token: 'tok' })}\n`);
    sock.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'long WAIT' } })}\n`);
    await until(() => claudeLog(root).some((e) => e['turn']), 10_000, 'turn running');
    sock.destroy();
    // As written now (its own state: hosts before 3.18 end their chats on any "stopped")...
    await writeFile(
      path.join(home, 'desired-state.json'),
      JSON.stringify({ state: 'stopped-keep-chats', reason: 'user_stop', keepChats: true, at: '' }),
    );
    await new Promise((r) => setTimeout(r, 12_000)); // longer than the host's 10 s check
    expect(readHostInfo(home, 'claude-k')).not.toBeNull();
    // ...and as 3.18.x wrote it (also what a rollback to an older runtime leaves).
    await writeFile(
      path.join(home, 'desired-state.json'),
      JSON.stringify({ state: 'stopped', reason: 'user_stop', keepChats: true, at: '' }),
    );
    await new Promise((r) => setTimeout(r, 12_000));
    expect(readHostInfo(home, 'claude-k')).not.toBeNull();
    await writeFile(
      path.join(home, 'desired-state.json'),
      JSON.stringify({ state: 'stopped', reason: 'user_stop', at: '' }),
    );
    await until(() => readHostInfo(home, 'claude-k') === null, 20_000, 'host ended');
  }, 80_000);

  it('a host of another protocol version is left alone, not driven', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    const pipe = hostPipe(home, 'claude-future');
    const server = net.createServer((s) => {
      s.on('data', () => s.end(`${JSON.stringify({ h: 'status', protocol: 99, busy: true, pid: 1 })}\n`));
    });
    await new Promise<void>((r) => server.listen(pipe, r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    writeHostInfo(home, {
      name: 'claude-future',
      pipe,
      token: 't',
      pid: 1,
      childPid: null,
      version: '9',
      startedAt: '',
    });
    await expect(existingHost(home, 'claude-future')).rejects.toBeInstanceOf(IncompatibleHostError);
  });
});

describe('durable event ids and acknowledgements', () => {
  it('derives the same id from the same key, different ids from different keys', () => {
    expect(durableId('codex-p1#10#5/0')).toBe(durableId('codex-p1#10#5/0'));
    expect(durableId('codex-p1#10#5/0')).not.toBe(durableId('codex-p1#10#5/1'));
    expect(durableId('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('acknowledges a line only when it is handled and its events are stored', () => {
    let t = 0;
    const sent: number[] = [];
    const a = new HostAcker(
      'h#1',
      (s) => void sent.push(s),
      () => t,
      1000,
    );
    a.deliveredLine(1);
    a.handled(1);
    a.eventMade(1, 'e1');
    a.deliveredLine(2);
    a.handled(2);
    t = 2000;
    a.flush();
    expect(sent).toEqual([]); // line 1's event isn't stored yet: nothing (line 2 waits behind it)
    a.serverAcked('e1');
    a.flush();
    expect(sent).toEqual([2]);
  });
});
