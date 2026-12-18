// A small MCP stdio server for the gateway tests (2025-era, newline-delimited JSON-RPC, no deps).
// Env: CALL_LOG = file to append each tools/call name to; PA_SECRET / PA_PLAIN are reported by env_check;
// FIXTURE_EMAIL=1 adds send_message.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const tools = [
  {
    name: 'echo',
    description: 'Echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'send_note',
    description: 'Sends a note',
    inputSchema: { type: 'object', properties: { to: { type: 'string' } } },
  },
  {
    name: 'tidy',
    description: 'Destructive',
    inputSchema: { type: 'object' },
    annotations: { destructiveHint: true },
  },
  {
    name: 'env_check',
    description: 'Env',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  },
  { name: 'crash', description: 'Exits mid-call', inputSchema: { type: 'object' } },
  {
    name: 'ask_server',
    description: 'Asks the client to confirm (2025-style elicitation)',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'slow',
    description: 'Answers after 300 ms',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  },
];
// FIXTURE_EMAIL=1: also a Gmail-like send_message (for the workflow approval preview tests).
if (process.env.FIXTURE_EMAIL === '1')
  tools.push({
    name: 'send_message',
    description: 'Sends an email',
    inputSchema: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' } } },
  });
// FIXTURE_CALENDAR=1: a Calendar-like create_event (for the private-write tests).
if (process.env.FIXTURE_CALENDAR === '1')
  tools.push({
    name: 'create_event',
    description: 'Creates an event',
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string' }, attendees: { type: 'array' } },
    },
  });
process.stderr.write('fixture server started\n');

const waiting = new Map();
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  // A response to our own elicitation request.
  if (msg.method === undefined && waiting.has(msg.id)) {
    const callId = waiting.get(msg.id);
    waiting.delete(msg.id);
    return send({
      id: callId,
      result: { content: [{ type: 'text', text: 'answer:' + JSON.stringify(msg.result ?? msg.error) }] },
    });
  }
  if (msg.id === undefined) return;
  switch (msg.method) {
    case 'initialize':
      return send({
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.2.3' },
        },
      });
    case 'tools/list':
      return send({ id: msg.id, result: { tools } });
    case 'tools/call': {
      const { name, arguments: args } = msg.params;
      if (process.env.CALL_LOG) appendFileSync(process.env.CALL_LOG, name + '\n');
      if (name === 'ask_server') {
        const eid = 'elicit-' + msg.id;
        waiting.set(eid, msg.id);
        return send({
          id: eid,
          method: 'elicitation/create',
          params: {
            message: 'Confirm?',
            requestedSchema: {
              type: 'object',
              properties: {
                approval_choice: {
                  type: 'string',
                  enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
                  enumNames: ['Allow once', 'Always', 'Deny'],
                },
              },
            },
          },
        });
      }
      if (name === 'crash') {
        process.stderr.write('fixture server: crashing on purpose\n');
        process.exit(3);
      }
      const text =
        name === 'echo'
          ? `echo:${args?.text ?? ''}`
          : name === 'env_check'
            ? JSON.stringify({
                secret: process.env.PA_SECRET ?? null,
                plain: process.env.PA_PLAIN ?? null,
                home: Boolean(process.env.POCKET_AGENT_HOME),
              })
            : `${name}:done`;
      const reply = () => send({ id: msg.id, result: { content: [{ type: 'text', text }] } });
      return name === 'slow' ? setTimeout(reply, 300) : reply();
    }
    case 'ping':
      return send({ id: msg.id, result: {} });
    default:
      return send({ id: msg.id, error: { code: -32601, message: 'not found' } });
  }
});
