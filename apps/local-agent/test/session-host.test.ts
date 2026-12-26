// Phase 4a: Codex chats keep running across a Pocket Agent runtime restart (session hosts).
// The real AgentService and a real host process, with a fake app-server and a fake backend.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
import type { Transport } from '../src/providers/codex/rpc.js';
import { AgentService } from '../src/service.js';
import { LineHost } from '../src/session-host/host.js';
import { connectHost } from '../src/session-host/client.js';
import { hostLaunchFile, readHostInfo } from '../src/session-host/protocol.js';

const tsx = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const hostMain = path.join(import.meta.dirname, '..', 'src', 'session-host', 'host-main.ts');
const fakeServer = path.join(import.meta.dirname, 'fixtures', 'fake-app-server.mjs');
const dirs: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});
const tmp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'pa-host-'));
  dirs.push(d);
  return d;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean, ms = 10_000, what = 'condition') => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ── The relay on its own ──────────────────────────────────────────────────────────────────────

function fakeChild() {
  const lines: Array<(l: string) => void> = [];
  const written: string[] = [];
  const t: Transport = {
    write: (l) => void written.push(l),
    onLine: (l) => void lines.push(l),
    onClose: () => undefined,
    close: () => undefined,
  };
  return { t, written, emit: (l: string) => lines.forEach((f) => f(l)) };
}

async function pipePair(home: string, host: LineHost) {
  const address =
    process.platform === 'win32' ? `\\\\.\\pipe\\pa-test-${path.basename(home)}` : path.join(home, 's.sock');
  const server = net.createServer((s) => host.accept(s));
  await new Promise<void>((r) => server.listen(address, r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const connect = async (token: string) => {
    const sock = net.connect(address);
    sock.setEncoding('utf8');
    const got: Array<Record<string, unknown>> = [];
    let buf = '';
    sock.on('data', (c: string) => {
      buf += c;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        got.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
        buf = buf.slice(i + 1);
      }
    });
    await new Promise((r) => sock.on('connect', r));
    sock.write(`${JSON.stringify({ h: 'hello', token })}\n`);
    cleanups.push(() => sock.destroy());
    return { sock, got, send: (o: unknown) => sock.write(`${JSON.stringify(o)}\n`) };
  };
  return connect;
}

describe('session host relay', () => {
  it('replays what a runtime missed, renumbers requests, and answers a second handshake itself', async () => {
    const home = await tmp();
    const child = fakeChild();
    const host = new LineHost(child.t, {
      kind: 'codex',
      token: 't0k3n',
      version: '1',
      pid: 1,
      childPid: () => 2,
      onEnd: () => undefined,
    });
    const connect = await pipePair(home, host);

    const a = await connect('t0k3n');
    await until(() => a.got.some((m) => m['h'] === 'hello'));
    expect(a.got[0]).toMatchObject({ h: 'hello', fresh: true });
    a.send({ id: 1, method: 'initialize', params: {} });
    await until(() => child.written.length === 1);
    const hostId = (JSON.parse(child.written[0]!) as { id: number }).id;
    child.emit(JSON.stringify({ id: hostId, result: { userAgent: 'x' } }));
    await until(() =>
      a.got.some((m) => typeof m['l'] === 'string' && (m['l'] as string).includes('userAgent')),
    );
    // A request the first runtime made, then it goes away before the answer.
    a.send({ id: 2, method: 'turn/start', params: {} });
    await until(() => child.written.length === 2);
    const turnHostId = (JSON.parse(child.written[1]!) as { id: number }).id;
    a.sock.destroy();
    await until(() => !host.connected);
    // While nobody listens: a notification and the old request's answer.
    child.emit(JSON.stringify({ method: 'turn/completed', params: { threadId: 'x' } }));
    child.emit(JSON.stringify({ id: turnHostId, result: { turn: { id: 'late' } } }));

    const b = await connect('t0k3n');
    await until(() =>
      b.got.some((m) => typeof m['l'] === 'string' && (m['l'] as string).includes('turn/completed')),
    );
    expect(b.got[0]).toMatchObject({ h: 'hello', fresh: false });
    // The late answer was for the gone runtime: never delivered to this one.
    expect(b.got.some((m) => typeof m['l'] === 'string' && (m['l'] as string).includes('late'))).toBe(false);
    // Its own handshake is answered from the first one, not sent to the agent again.
    b.send({ id: 1, method: 'initialize', params: {} });
    await until(
      () =>
        b.got.filter((m) => typeof m['l'] === 'string' && (m['l'] as string).includes('userAgent')).length >=
        1,
    );
    expect(child.written.filter((l) => l.includes('initialize'))).toHaveLength(1);
  });

  it('keeps unacknowledged lines beyond memory on disk, replays them, and reports a gap only past the disk limit', async () => {
    const home = await tmp();
    const child = fakeChild();
    const spool = path.join(home, 'spool.jsonl');
    const host = new LineHost(child.t, {
      kind: 'codex',
      token: 'k',
      version: '1',
      pid: 1,
      childPid: () => 2,
      onEnd: () => undefined,
      maxBuffered: 3,
      spoolFile: spool,
      maxSpoolBytes: 100,
    });
    const connect = await pipePair(home, host);
    for (let i = 1; i <= 8; i++) child.emit(JSON.stringify({ method: 'note', params: { i } }));
    // 3 in memory, the rest on disk (until the 100-byte limit: then a gap, reported).
    const b = await connect('k');
    await until(() => b.got.filter((m) => typeof m['l'] === 'string').length >= 3);
    await sleep(200);
    const got = b.got
      .filter((m) => typeof m['l'] === 'string')
      .map((m) => (JSON.parse(m['l'] as string) as { params: { i: number } }).params.i);
    const gap = b.got.find((m) => m['h'] === 'gap');
    const lost = gap ? (gap['to'] as number) - (gap['from'] as number) + 1 : 0;
    expect(got.length + lost).toBe(8); // every line either replayed or reported missing
    expect(got).toEqual([...got].sort((x, y) => x - y)); // in order
    expect(lost).toBeGreaterThan(0); // this test's disk limit is tiny
    // Acknowledged: the disk copy goes.
    b.send({ h: 'ack', s: 8 });
    await until(() => !existsSync(spool), 3_000, 'spool removed');
  });

  it('tells a reconnecting runtime which approvals it already answered', async () => {
    const home = await tmp();
    const child = fakeChild();
    const host = new LineHost(child.t, {
      kind: 'claude',
      token: 'k',
      version: '1',
      pid: 1,
      childPid: () => 2,
      onEnd: () => undefined,
    });
    const connect = await pipePair(home, host);
    const a = await connect('k');
    child.emit(
      JSON.stringify({
        type: 'control_request',
        request_id: 'cli_1',
        request: { subtype: 'can_use_tool', tool_use_id: 'toolu_9', tool_name: 'Bash', input: {} },
      }),
    );
    await until(() => a.got.some((m) => typeof m['l'] === 'string'));
    a.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli_1', response: { behavior: 'allow' } },
    });
    a.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli_1', response: { behavior: 'deny' } },
    });
    await until(() => child.written.length >= 1);
    await sleep(100);
    expect(child.written.filter((l) => l.includes('control_response'))).toHaveLength(1); // the first answer only
    a.sock.destroy();
    await until(() => !host.connected);
    const b = await connect('k');
    await until(() => b.got.some((m) => m['h'] === 'hello'));
    expect(b.got.find((m) => m['h'] === 'hello')!['answered']).toEqual(['toolu_9']);
  });

  it('refuses a connection without the token', async () => {
    const home = await tmp();
    const host = new LineHost(fakeChild().t, {
      kind: 'codex',
      token: 'right',
      version: '1',
      pid: 1,
      childPid: () => 2,
      onEnd: () => undefined,
    });
    const connect = await pipePair(home, host);
    const bad = await connect('wrong');
    await sleep(200);
    expect(bad.got).toEqual([]);
    expect(host.connected).toBe(false);
  });
});

// ── A whole restart, mid-turn ─────────────────────────────────────────────────────────────────

/** What each fake app-server process counted (one file per process). */
function fakeCounts(root: string): Array<{ turnStart: number; initialize: number }> {
  return readdirSync(root)
    .filter((n) => n.startsWith('counts.json.'))
    .map(
      (n) =>
        JSON.parse(readFileSync(path.join(root, n), 'utf8')) as { turnStart: number; initialize: number },
    );
}

type Frame = { eventType: string; eventId?: string; sessionId?: string; payload: Record<string, unknown> };

async function fakeBackend() {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const b = {
    url: '',
    frames: [] as Frame[],
    socket: null as WebSocket | null,
    send: (m: unknown) => b.socket?.send(JSON.stringify(m)),
    acks: (id: string) =>
      b.frames
        .filter((f) => f.eventType === 'command.ack' && f.payload['commandId'] === id)
        .map(
          (f) =>
            `${String(f.payload['status'])}${f.payload['error'] ? `:${String(f.payload['error'])}` : ''}`,
        ),
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    wss.handleUpgrade(req, socket, head, (ws) => {
      b.socket = ws;
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as Frame;
        b.frames.push(f);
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

const noClaude: QueryFn = () => {
  throw new Error('Claude Code is not used in this test');
};

async function service(home: string, apiUrl: string, root: string, env: Record<string, string>) {
  const svc = new AgentService({
    home,
    apiUrl,
    deviceId: '0190c1a0-0000-7000-8000-000000000003',
    secret: 'h'.repeat(43),
    agentVersion: '0.0.0-test',
    platform: 'windows',
    query: noClaude,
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
    sessionHosts: {
      // In tests the host runs through tsx, as a detached process of its own.
      launch: async (args) => {
        const child = spawn(process.execPath, [tsx, hostMain, ...args], {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, ...env },
        });
        child.unref();
      },
      codexSpec: { kind: 'codex', command: process.execPath, args: [fakeServer], shell: false },
    },
  });
  await svc.start();
  return svc;
}

describe('Codex chats across a runtime restart (session host)', () => {
  it('a running turn finishes after the restart: reported once, never interrupted, never re-run', async () => {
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
    const release = path.join(root, 'release');
    const counts = path.join(root, 'counts.json');
    const env = { FAKE_RELEASE: release, FAKE_COUNTS: counts };
    // The host gives the agent the runtime's environment: put the fake's settings there.
    Object.assign(process.env, env);
    cleanups.push(() => {
      for (const k of Object.keys(env)) delete process.env[k];
      const info = readHostInfo(home, 'codex-p1');
      if (info) {
        try {
          process.kill(info.pid);
        } catch {
          /* gone */
        }
      }
    });
    const backend = await fakeBackend();

    const svc1 = await service(home, backend.url, root, env);
    cleanups.push(() => svc1.stop().catch(() => undefined));
    await until(() => svc1.link.isOpen, 10_000, 'run 1 online');
    const start = createEvent('command.execute', {
      commandId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      commandType: 'session.start',
      provider: 'codex',
      projectPath: project,
      text: 'long task',
    });
    backend.send(start);
    await until(() => backend.acks(start.payload.commandId).includes('Executing'), 20_000, 'turn executing');
    await until(() => fakeCounts(root).some((c) => c.turnStart === 1), 10_000, 'turn started');
    const hostPid = readHostInfo(home, 'codex-p1')!.pid;

    // Restart (an update, `pocket-agent restart`): this runtime goes, the host and its turn stay.
    await svc1.stop({ keepChats: true });
    expect(backend.acks(start.payload.commandId)).not.toContainEqual(expect.stringMatching(/^Failed/));
    // The turn ends while no runtime is there.
    await writeFile(release, 'go');
    await sleep(500);

    const svc2 = await service(home, backend.url, root, env);
    cleanups.push(() => svc2.stop().catch(() => undefined));
    await until(() => svc2.link.isOpen, 10_000, 'run 2 online');
    await until(() => backend.acks(start.payload.commandId).includes('Completed'), 15_000, 'turn completed');

    const acks = backend.acks(start.payload.commandId);
    expect(acks.filter((a) => a === 'Completed')).toHaveLength(1);
    expect(acks.some((a) => a.includes('interrupted'))).toBe(false);
    expect(readHostInfo(home, 'codex-p1')!.pid).toBe(hostPid); // the same host and agent process
    const all = fakeCounts(root);
    expect(all.reduce((n, c) => n + c.turnStart, 0)).toBe(1); // never re-run
    // The host's app-server was initialized once: the second runtime's handshake was answered by the host.
    expect(all.find((c) => c.turnStart === 1)?.initialize).toBe(1);
    // The reply written while the runtime was away reached the phone.
    expect(
      backend.frames.some(
        (f) => f.eventType === 'agent.output' && String(f.payload['text'] ?? '').includes('done turn-1'),
      ),
    ).toBe(true);
  }, 90_000);
});

describe('what a session host is started with', () => {
  it('its token and its agent command line are not on its command line (launch file, read once)', async () => {
    const root = await tmp();
    const home = path.join(root, 'home');
    await mkdir(home, { recursive: true });
    const seen: string[][] = [];
    const conn = await connectHost({
      home,
      name: 'codex-launch',
      version: '0.0.0-test',
      spec: { kind: 'codex', command: process.execPath, args: [fakeServer, '--secret-arg'], shell: false },
      launch: async (args) => {
        seen.push(args);
        const child = spawn(process.execPath, [tsx, hostMain, ...args], { detached: true, stdio: 'ignore' });
        child.unref();
      },
    });
    const info = readHostInfo(home, 'codex-launch')!;
    cleanups.push(() => {
      conn.transport.close();
      try {
        process.kill(info.pid);
      } catch {
        /* gone */
      }
    });
    const cmdline = seen[0]!.join(' ');
    expect(cmdline).not.toContain(info.token);
    expect(cmdline).not.toContain('--secret-arg');
    expect(cmdline).not.toContain(Buffer.from('--secret-arg').toString('base64url').slice(0, 8));
    expect(seen[0]).toContain('--launch');
    expect(existsSync(hostLaunchFile(home, 'codex-launch'))).toBe(false); // read once, removed
  });
});
