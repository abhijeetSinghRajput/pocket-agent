/**
 * E2E stand-in PC for the workflow scheduler: the REAL WorkflowsFeature (store, draft checker,
 * revision decisions, runner, sync outbox, run approvals) connected to the real API over the real
 * agent WebSocket, reporting Pocket Agent 3.14.0. Only tool calls are faked (an `mcp` step returns
 * {count: 3}); no agent process is started.
 *
 *   tsx test/e2e/workflow-pc.ts --api http://localhost:4000 --device <id> --secret <secret> --home <dir>
 *
 * stdin commands (one per line): `disconnect`, `connect`, `quit`, `ai-create` (a workflow written the way an AI
 * chat writes one: the real create_workflow tool, a pending revision made on the PC). stdout: JSON lines
 * ({event: 'connected'|'disconnected'|'features'|'log', …}).
 */
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { BackendToAgent, createEvent, deviceAuthHeader, WORKFLOWS_FEATURE } from '@pocket-agent/protocol';
import { WorkflowChatTools } from '../../src/scheduler/chat-tools.js';
import { WorkflowsFeature } from '../../src/scheduler/feature.js';

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1]! : '';
};
const api = arg('api');
const deviceId = arg('device');
const secret = arg('secret');
const home = arg('home');
mkdirSync(home, { recursive: true });
const out = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');

let ws: WebSocket | null = null;
let open = false;
const send = (frame: unknown) => {
  if (!ws || !open) return false;
  ws.send(JSON.stringify(frame));
  return true;
};

const feature = new WorkflowsFeature({
  home,
  log: (level, msg) => out({ event: 'log', level, msg }),
  send,
  sendReliable: (frame) => void send(frame),
  pcPolicy: async () => ({ workflowsEnabled: true, remoteApproval: true }),
  allowedPath: async () => true,
  integrationIds: async () => ['gmail'],
  callTool: async (_ctx, integration, tool) => {
    out({ event: 'tool', integration, tool });
    return { ok: true, output: { count: 3 } };
  },
  runServers: async () => ({ servers: [], release: () => undefined }),
  adapters: new Map(),
  agentVersion: '3.14.0',
});

function connect() {
  const url = api.replace(/^http/, 'ws') + '/ws/agent';
  ws = new WebSocket(url, { headers: { authorization: deviceAuthHeader(deviceId, secret) } });
  ws.on('open', () => {
    open = true;
    ws!.send(
      JSON.stringify(
        createEvent('device.connected', { agentVersion: '3.14.0', platform: 'windows', hostname: 'e2e-pc' }),
      ),
    );
    out({ event: 'connected' });
  });
  // Like the real agent: a heartbeat keeps the PC's presence (online) alive.
  const beat = setInterval(() => {
    if (open) ws?.send(JSON.stringify(createEvent('device.heartbeat', { activeSessions: 0 })));
  }, 10_000);
  ws.on('message', (data) => {
    let msg: BackendToAgent;
    try {
      msg = BackendToAgent.parse(JSON.parse(String(data)));
    } catch {
      return;
    }
    if (msg.eventType === 'server.features') {
      const on = msg.payload.features.includes(WORKFLOWS_FEATURE);
      feature.setOnServer(on);
      out({ event: 'features', workflows: on });
    }
    if (msg.eventType.startsWith('workflow.'))
      void feature.handle(msg).catch((err: Error) => out({ event: 'log', level: 'warn', msg: err.message }));
  });
  ws.on('close', () => {
    clearInterval(beat);
    open = false;
    feature.linkDown();
    out({ event: 'disconnected' });
  });
  ws.on('error', (err) => out({ event: 'log', level: 'warn', msg: err.message }));
}

await feature.start();
connect();
createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = line.trim();
  if (cmd === 'disconnect') ws?.close();
  if (cmd === 'connect') connect();
  if (cmd === 'ai-create') {
    const tools = new WorkflowChatTools({
      store: feature.store,
      allowedPath: async () => true,
      integrationIds: async () => ['gmail'],
      toolInfo: async () => ({ exists: true, read: true, sensitive: false, privateWrite: false, tools: [] }),
      account: () => ({ name: 'Gmail', account: 'e2e@example.com' }),
      workflowsEnabled: async () => true,
      timeZone: () => 'UTC',
    });
    void tools
      .call('claude-code', 'create_workflow', {
        name: 'E2E evening digest',
        schedule: { type: 'daily', time: '21:00' },
        task: 'Read my unread mail and tell me what matters.',
        tools: ['mcp__pa_gmail__search_threads'],
      })
      .then((r) => out({ event: 'ai-created', ok: !r.isError, text: r.content[0]!.text.slice(0, 300) }));
  }
  if (cmd === 'quit') {
    ws?.close();
    void feature.stop().then(() => process.exit(0));
  }
});
