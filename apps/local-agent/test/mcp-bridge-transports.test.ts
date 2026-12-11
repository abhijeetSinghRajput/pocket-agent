import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { IngestServer } from '../src/ingest-server.js';
import { ALLOW_ONCE, McpGateway } from '../src/integrations/gateway.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { testProtector } from './fixtures/test-protector.js';
import { asAddedBefore37 } from './fixtures/pre-37-defaults.js';

const BRIDGE = path.join(import.meta.dirname, '..', 'src', 'mcp-bridge.ts');
const TSX = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const STDIO_SERVER = path.join(import.meta.dirname, 'fixtures', 'mcp-stdio-server.mjs');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A legacy HTTP+SSE MCP server (2024-11-05 style): GET /sse streams, POST /messages sends. */
async function sseServer(): Promise<{ url: string; requests: string[] }> {
  const requests: string[] = [];
  let stream: ServerResponse | null = null;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/sse') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('event: endpoint\ndata: /messages?sessionId=s1\n\n');
      stream = res;
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(202).end('Accepted');
        const msg = JSON.parse(body) as { id?: number; method: string; params?: Record<string, unknown> };
        requests.push(msg.method);
        if (msg.id === undefined) return;
        const out = (result: unknown) =>
          stream?.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`,
          );
        const err = (message: string) =>
          stream?.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message } })}\n\n`,
          );
        if (msg.method === 'initialize')
          out({
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'legacy-sse', version: '0.1' },
          });
        else if (msg.method === 'tools/list')
          out({
            tools: [
              {
                name: 'lookup',
                description: 'Look up',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        else if (msg.method === 'tools/call')
          out({ content: [{ type: 'text', text: `sse:${JSON.stringify(msg.params?.['arguments'])}` }] });
        else err(`no ${msg.method}`);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        stream?.end();
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/sse`, requests };
}

async function gatewayWith(
  integrations: Parameters<IntegrationStore['add']>[0][],
  approver?: McpGateway['approver'],
) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-bridge-'));
  const store = IntegrationStore.inHome(home);
  for (const i of integrations) await store.add(i);
  await asAddedBefore37(store);
  const gateway = new McpGateway({
    store,
    vault: Vault.inHome(home, testProtector),
    ...(approver ? { approver } : {}),
  });
  await gateway.reload();
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, gateway };
}

describe('legacy SSE upstream', () => {
  it('falls back from 2026-07-28 to the 2024 handshake and runs tools over SSE', async () => {
    const sse = await sseServer();
    const { gateway } = await gatewayWith([
      { id: 'legacy', name: 'Legacy', transport: { type: 'sse', url: sse.url }, allowPrivateNetwork: true },
    ]);
    const status = await gateway.test('legacy');
    expect(status).toMatchObject({
      state: 'ready',
      protocolVersion: '2024-11-05',
      server: { name: 'legacy-sse' },
    });
    const r = await gateway.callTool('legacy', 'claude-code', 'lookup', { q: 1 });
    expect(r.content).toEqual([{ type: 'text', text: 'sse:{"q":1}' }]);
    expect(sse.requests).toContain('initialize');
  });
});

/** Spawns the bridge for one integration and talks MCP to it over stdio, like an agent would. */
function bridge(home: string, integration: string, agent: string) {
  const child = spawn(
    process.execPath,
    [TSX, BRIDGE, '--home', home, '--integration', integration, '--agent', agent],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  cleanups.push(() => {
    child.kill();
  });
  const waiting = new Map<number, (msg: Record<string, unknown>) => void>();
  const extra: Array<Record<string, unknown>> = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    const done = waiting.get(msg['id'] as number);
    if (done) {
      waiting.delete(msg['id'] as number);
      done(msg);
    } else extra.push(msg);
  });
  let id = 0;
  return {
    extra,
    send: (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const n = ++id;
        waiting.set(n, resolve);
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) })}\n`,
        );
      }),
    notify: (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`),
  };
}

async function ingestFor(home: string, gateway: McpGateway): Promise<IngestServer> {
  const seenAgents: string[] = [];
  const ingest = new IngestServer(home, {
    hook: () => undefined,
    reloadPolicy: async () => undefined,
    listSessions: () => [],
    startSession: async () => ({ externalSessionId: 'x' }),
    stopSession: async () => false,
    mcp: (id, agent, message, signal) => {
      seenAgents.push(agent);
      return gateway.handleBridge(id, agent, message as never, signal);
    },
    reloadIntegrations: () => gateway.reload(),
    listIntegrations: () => gateway.list(),
  });
  await ingest.start();
  cleanups.push(() => ingest.stop());
  return ingest;
}

describe('stdio bridge (what agents launch)', () => {
  it('relays initialize, tools/list and tools/call to the gateway, for its agent', async () => {
    const { home, gateway } = await gatewayWith(
      [
        {
          id: 'fx',
          name: 'Fixture',
          transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER] },
          agents: ['codex'],
        },
      ],
      { decide: async () => ALLOW_ONCE },
    );
    await ingestFor(home, gateway);
    const b = bridge(home, 'fx', 'codex');
    const init = await b.send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'codex', version: '1' },
    });
    expect(init['result']).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'pocket-agent-fx' },
    });
    b.notify('notifications/initialized');
    const list = (await b.send('tools/list')) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name)).toContain('echo');
    const call = (await b.send('tools/call', { name: 'echo', arguments: { text: 'from codex' } })) as {
      result: { content: Array<{ text: string }> };
    };
    expect(call.result.content[0]!.text).toBe('echo:from codex');
    // The approver allowed the "ask" tool.
    const sent = (await b.send('tools/call', { name: 'send_note', arguments: {} })) as {
      result: { content: Array<{ text: string }> };
    };
    expect(sent.result.content[0]!.text).toBe('send_note:done');
    expect(b.extra).toEqual([]);
  });

  it('a bridge launched for another agent is refused', async () => {
    const { home, gateway } = await gatewayWith([
      {
        id: 'fx',
        name: 'Fixture',
        transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER] },
        agents: ['codex'],
      },
    ]);
    await ingestFor(home, gateway);
    const b = bridge(home, 'fx', 'cursor');
    const init = (await b.send('initialize', { protocolVersion: '2025-06-18' })) as {
      error: { message: string };
    };
    expect(init.error.message).toMatch(/not enabled for this agent/);
  });

  it('answers with an error when Pocket Agent is not running', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'pa-bridge-off-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const b = bridge(home, 'fx', 'codex');
    const r = (await b.send('initialize', {})) as { error: { message: string } };
    expect(r.error.message).toMatch(/not running/);
  });

  it('the local endpoint requires the token and a valid agent', async () => {
    const { home, gateway } = await gatewayWith([
      {
        id: 'fx',
        name: 'Fixture',
        transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER] },
      },
    ]);
    const ingest = await ingestFor(home, gateway);
    const post = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: ingest.port,
            method: 'POST',
            path: '/mcp/fx',
            headers: { host: `127.0.0.1:${ingest.port}`, 'content-type': 'application/json', ...headers },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      });
    const token = JSON.parse(await (await import('node:fs/promises')).readFile(ingest.endpointFile, 'utf8'))
      .token as string;
    expect(await post({ 'x-pocket-agent-agent': 'codex' })).toBe(403);
    expect(
      await post({
        'x-pocket-agent-token': token,
        'x-pocket-agent-agent': 'codex',
        origin: 'https://evil.example',
      }),
    ).toBe(403);
    expect(await post({ 'x-pocket-agent-token': token })).toBe(400);
    expect(await post({ 'x-pocket-agent-token': token, 'x-pocket-agent-agent': 'codex' })).toBe(200);
  });
});
