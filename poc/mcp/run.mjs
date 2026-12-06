// Milestone 1 spike: does each coding agent launch a client-supplied MCP stdio server and call its tools?
// Usage: node run.mjs <claude|codex|antigravity|opencode|copilot|cursor>
// Writes results/<agent>.json. Every permission request the agent raises is recorded and allowed once.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const agent = process.argv[2];
const nonce = randomBytes(6).toString('hex');
const work = mkdtempSync(path.join(os.tmpdir(), `pa-mcp-${agent}-`));
const logFile = path.join(work, 'probe.log');
const server = { command: process.execPath, args: [path.join(here, 'probe-server.mjs'), logFile, nonce] };
const PROMPT =
  'This is an automated integration test. Use the MCP server named "pa_probe". ' +
  '1) Call its pa_echo tool with text "hello" and quote the tool output exactly. ' +
  '2) Then call its pa_send tool with to "test@example.com" and quote that output exactly. ' +
  'Do not use any other tools, do not read or write files.';
const TIMEOUT_MS = 240_000;

const result = { agent, nonce, startedAt: new Date().toISOString(), permissionRequests: [], notes: [] };
let reply = '';

function finish(extra = {}) {
  const lines = existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  Object.assign(result, extra, {
    serverStarted: lines.some((l) => l.event === 'started'),
    serverEnvProbe: lines.find((l) => l.event === 'started')?.envProbe ?? null,
    clientInfo: lines.find((l) => l.method === 'initialize')?.params?.clientInfo ?? null,
    toolsListed: lines.some((l) => l.method === 'tools/list'),
    calls: lines.filter((l) => l.event === 'call').map((l) => l.name),
    replyHasEchoNonce: reply.includes(`PA-ECHO ${nonce}`),
    replyHasSendNonce: reply.includes(`PA-SENT ${nonce}`),
    reply: reply.slice(0, 1500),
  });
  mkdirSync(path.join(here, 'results'), { recursive: true });
  writeFileSync(path.join(here, 'results', `${agent}.json`), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}
setTimeout(() => finish({ timedOut: true }), TIMEOUT_MS).unref();

/** Line-delimited JSON-RPC over a child's stdio. */
function rpcChild(command, args, { jsonrpc = true, shell = false, env = process.env } = {}) {
  const child = spawn(command, args, { cwd: work, shell, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  const pending = new Map();
  const handlers = { request: async () => ({}), notification: () => {} };
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  child.on('exit', (code) => {
    result.notes.push(`process exited ${code}; stderr tail: ${stderr.slice(-800)}`);
    for (const p of pending.values()) p.reject(new Error('process exited'));
  });
  const write = (msg) => child.stdin.write(JSON.stringify(jsonrpc ? { jsonrpc: '2.0', ...msg } : msg) + '\n');
  createInterface({ input: child.stdout }).on('line', async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method && msg.id !== undefined) {
      try {
        write({ id: msg.id, result: await handlers.request(msg.method, msg.params) });
      } catch (err) {
        write({ id: msg.id, error: { code: -32603, message: String(err.message ?? err) } });
      }
    } else if (msg.method) handlers.notification(msg.method, msg.params);
    else if (pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
    }
  });
  return {
    child,
    handlers,
    request: (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      }),
    notify: (method, params) => write(params === undefined ? { method } : { method, params }),
  };
}

// ---------- Claude Code (Agent SDK, as Pocket Agent's managed sessions use it) ----------
async function runClaude() {
  const sdk = path.join(here, '..', '..', 'apps', 'local-agent', 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  const pkg = JSON.parse(readFileSync(path.join(sdk, 'package.json'), 'utf8'));
  const { query } = await import(pathToFileURL(path.join(sdk, pkg.exports?.['.']?.default ?? pkg.main ?? 'sdk.mjs')).href);
  result.version = `agent-sdk ${pkg.version}`;
  const q = query({
    prompt: PROMPT,
    options: {
      cwd: work,
      permissionMode: 'default',
      maxTurns: 6,
      mcpServers: { pa_probe: { type: 'stdio', command: server.command, args: server.args, env: { PA_PROBE_ENV: 'ok' } } },
      canUseTool: async (toolName, input) => {
        result.permissionRequests.push({ toolName, input });
        return { behavior: 'allow', updatedInput: input };
      },
    },
  });
  for await (const m of q) {
    if (m.type === 'system' && m.subtype === 'init') {
      result.mcpStatus = m.mcp_servers;
      result.mcpToolNames = m.tools.filter((t) => t.startsWith('mcp__'));
    }
    if (m.type === 'assistant')
      for (const c of m.message.content) if (c.type === 'text') reply += c.text + '\n';
    if (m.type === 'result') return finish({ resultSubtype: m.subtype });
  }
  finish();
}

// ---------- Codex (codex app-server, per-thread config override) ----------
async function runCodex() {
  const c = rpcChild('codex', ['app-server'], { jsonrpc: false, shell: true, env: { ...process.env } });
  c.handlers.request = async (method, params) => {
    result.permissionRequests.push({ method, params });
    if (method === 'mcpServer/elicitation/request') return { action: 'accept', content: {} };
    return { decision: 'accept' };
  };
  let done;
  const completed = new Promise((r) => (done = r));
  c.handlers.notification = (method, params) => {
    if (method === 'item/agentMessage/delta') reply += params?.delta ?? '';
    if (method?.startsWith('mcpServer/')) result.notes.push(`${method} ${JSON.stringify(params).slice(0, 400)}`);
    if (method === 'item/completed' && params?.item?.type === 'mcpToolCall')
      result.notes.push(`mcpToolCall ${JSON.stringify(params.item).slice(0, 400)}`);
    if (method === 'turn/completed') done(params);
  };
  const init = await c.request('initialize', {
    clientInfo: { name: 'pocket-agent', title: 'Pocket Agent', version: '0' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  c.notify('initialized');
  result.version = init?.userAgent;
  const started = await c.request('thread/start', {
    cwd: work,
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    config: { mcp_servers: { pa_probe: { command: server.command, args: server.args, env: { PA_PROBE_ENV: 'ok' } } } },
  });
  const threadId = started.thread.id;
  result.mcpStatus = await c.request('mcpServerStatus/list', {}).catch((e) => `error: ${e.message}`);
  await c.request('turn/start', { threadId, input: [{ type: 'text', text: PROMPT, text_elements: [] }] });
  result.turn = await completed;
  c.child.kill();
  finish();
}

// ---------- ACP agents (Antigravity, OpenCode, Copilot, Cursor) ----------
function acpCommand() {
  const win = process.platform === 'win32';
  if (agent === 'antigravity') return { command: path.join(os.homedir(), '.gemini', 'bin', win ? 'agy.exe' : 'agy'), args: ['acp'] };
  if (agent === 'opencode') return { command: 'opencode', args: ['acp'], shell: true };
  if (agent === 'copilot') return { command: 'copilot', args: ['--acp'], shell: true };
  if (agent === 'cursor') {
    const versions = path.join(process.env.LOCALAPPDATA, 'cursor-agent', 'versions');
    const dir = path.join(versions, readdirSync(versions).filter((n) => /^\d/.test(n)).sort().at(-1));
    const env = { ...process.env };
    delete env.SHELL;
    delete env.MSYSTEM;
    return { command: path.join(dir, 'node.exe'), args: [path.join(dir, 'index.js'), 'acp'], env };
  }
  throw new Error(`unknown agent ${agent}`);
}

async function runAcp() {
  const { command, args, shell, env } = acpCommand();
  const c = rpcChild(command, args, { shell, env });
  c.handlers.request = async (method, params) => {
    if (method === 'session/request_permission') {
      result.permissionRequests.push({ method, toolCall: params?.toolCall, options: params?.options?.map((o) => o.kind) });
      const opt = params.options.find((o) => o.kind === 'allow_once') ?? params.options.find((o) => o.kind?.startsWith('allow'));
      return { outcome: { outcome: 'selected', optionId: opt.optionId } };
    }
    result.notes.push(`unhandled request ${method}`);
    throw new Error('not supported');
  };
  c.handlers.notification = (method, params) => {
    const u = params?.update;
    if (method !== 'session/update' || !u) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') reply += u.content.text;
    if (u.sessionUpdate === 'tool_call') result.notes.push(`tool_call ${JSON.stringify({ title: u.title, kind: u.kind, rawInput: u.rawInput }).slice(0, 300)}`);
  };
  const init = await c.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'pocket-agent', title: 'Pocket Agent', version: '0' },
  });
  result.version = init?.agentInfo ?? null;
  result.agentCapabilities = init?.agentCapabilities ?? null;
  const session = await c.request('session/new', {
    cwd: work,
    mcpServers: [{ name: 'pa_probe', command: server.command, args: server.args, env: [{ name: 'PA_PROBE_ENV', value: 'ok' }] }],
  });
  result.sessionNew = { sessionId: session.sessionId, models: session.models?.currentModelId };
  const res = await c.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: PROMPT }] });
  result.stopReason = res?.stopReason;
  c.child.kill();
  finish();
}

(agent === 'claude' ? runClaude : agent === 'codex' ? runCodex : runAcp)().catch((err) =>
  finish({ error: String(err.stack ?? err) }),
);
