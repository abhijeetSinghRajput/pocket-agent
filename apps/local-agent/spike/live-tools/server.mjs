#!/usr/bin/env node
// Live-tools spike (docs/connect-in-chat-plan.md): a stand-in for Pocket Agent's `pa_connected` bridge.
// A stdio MCP server (newline-delimited JSON-RPC, like mcp-bridge.ts) that advertises tools.listChanged and starts
// with the tools named in --initial (none by default). The driver adds tools at runtime by appending JSON lines to
// the --control file; each add is followed by notifications/tools/list_changed.
//
// The tool registry is APPEND-ONLY: a tool, once offered, is never replaced or removed; adding a name that exists
// is refused and logged. Every message in and out is logged as JSON lines to --log, so results come from what the
// agent actually did (tools/list again, tools/call), never from the agent's words.
//
// No side effects: tools only echo a value with a secret.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const name = arg('name', 'pa_connected');
const logFile = arg('log');
const controlFile = arg('control');
const secret = arg('secret', 'S');
const initial = (arg('initial', '') || '').split(',').filter(Boolean);

const log = (ev, data = {}) => {
  if (logFile)
    appendFileSync(
      logFile,
      JSON.stringify({ t: Date.now(), server: name, pid: process.pid, ev, ...data }) + '\n',
    );
};

/** name → definition, in the order added. Append-only. */
const tools = new Map();
function addTool(tool, why) {
  if (tools.has(tool)) {
    log('add_refused_duplicate', { tool, why });
    return false;
  }
  tools.set(tool, {
    name: tool,
    description: tool.startsWith('base_')
      ? 'Spike test tool. Returns a fixed token.'
      : 'Spike test tool. Returns the given value with a token.',
    inputSchema: tool.startsWith('base_')
      ? { type: 'object', properties: {} }
      : { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  });
  log('tool_added', { tool, why, all: [...tools.keys()] });
  return true;
}
for (const t of initial) addTool(t, 'initial');

const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + '\n');
  log('out', { msg });
};

let initialized = false;
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log('bad_json', { line });
    return;
  }
  log('in', { msg });
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      log('initialize', {
        clientInfo: msg.params?.clientInfo,
        protocolVersion: asked,
        capabilities: msg.params?.capabilities,
      });
      return reply({
        protocolVersion: VERSIONS.includes(asked) ? asked : '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: `spike-${name}`, version: '0' },
      });
    }
    case 'notifications/initialized':
      initialized = true;
      return;
    case 'ping':
      return reply({});
    case 'tools/list': {
      const list = [...tools.values()];
      log('tools_list', { names: list.map((t) => t.name) });
      return reply({ tools: list });
    }
    case 'tools/call': {
      const tool = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (!tools.has(tool)) {
        log('tools_call_unknown', { tool, args });
        return reply({ content: [{ type: 'text', text: `Unknown tool ${tool}` }], isError: true });
      }
      const text = tool.startsWith('base_') ? `PING-${secret}` : `ECHO-${secret}-${String(args.value ?? '')}`;
      log('tools_call', { tool, args, returned: text });
      return reply({ content: [{ type: 'text', text }] });
    }
    default:
      if (msg.id !== undefined) return fail(-32601, `Method not found: ${msg.method}`);
  }
});
process.stdin.on('end', () => {
  log('stdin_end');
  process.exit(0);
});

// Control: the driver appends {"cmd":"add","tool":"..."} lines. Read from where the last read ended.
let offset = 0;
if (controlFile) {
  setInterval(() => {
    if (!existsSync(controlFile)) return;
    const all = readFileSync(controlFile, 'utf8');
    if (all.length <= offset) return;
    const fresh = all.slice(offset);
    const end = fresh.lastIndexOf('\n');
    if (end < 0) return;
    offset += end + 1;
    for (const line of fresh.slice(0, end).split('\n')) {
      if (!line.trim()) continue;
      const c = JSON.parse(line);
      if (c.cmd === 'add') {
        const added = addTool(c.tool, 'control');
        if (added && initialized) {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
          log('list_changed_sent', { tool: c.tool });
        } else if (added) log('list_changed_skipped_not_initialized', { tool: c.tool });
      }
    }
  }, 150).unref?.();
}
log('started', { initial });
