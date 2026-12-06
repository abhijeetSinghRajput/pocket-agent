// Milestone 1 spike: a minimal MCP stdio server (newline-delimited JSON-RPC, no dependencies).
// Usage: node probe-server.mjs <log file> <nonce>
// Logs every message it receives, so a run proves the agent launched it and called its tool.
// Tools: pa_echo (harmless read) and pa_send (stands in for a "sensitive" write action).
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [logFile, nonce] = process.argv.slice(2);
const log = (entry) => appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
log({ event: 'started', pid: process.pid, cwd: process.cwd(), envProbe: process.env.PA_PROBE_ENV ?? null });

const tools = [
  {
    name: 'pa_echo',
    description: 'Pocket Agent probe: returns a verification code for the given text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'pa_send',
    description: 'Pocket Agent probe: pretends to send a message (a sensitive action).',
    inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return log({ event: 'bad-json', line });
  }
  log({ event: 'recv', method: msg.method, params: msg.method === 'initialize' ? msg.params : undefined });
  if (msg.id === undefined) return;
  switch (msg.method) {
    case 'initialize':
      return send({
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'pa-probe', version: '0.0.1' },
        },
      });
    case 'tools/list':
      return send({ id: msg.id, result: { tools } });
    case 'tools/call': {
      const { name, arguments: args } = msg.params ?? {};
      log({ event: 'call', name, args });
      const text =
        name === 'pa_echo'
          ? `PA-ECHO ${nonce} ${args?.text ?? ''}`
          : name === 'pa_send'
            ? `PA-SENT ${nonce} to ${args?.to ?? ''}`
            : null;
      return text
        ? send({ id: msg.id, result: { content: [{ type: 'text', text }] } })
        : send({ id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } });
    }
    case 'ping':
      return send({ id: msg.id, result: {} });
    default:
      return send({ id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
});
process.stdin.on('end', () => log({ event: 'stdin-closed' }));
