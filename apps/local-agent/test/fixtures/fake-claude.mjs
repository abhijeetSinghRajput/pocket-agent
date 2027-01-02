// A stand-in for the Claude Code CLI speaking stream-json with the Agent SDK (session-host tests).
// A message containing APPROVE asks for a tool approval first; one containing WAIT runs until the
// file named by FAKE_RELEASE exists. Everything it does goes to FAKE_CLAUDE_LOG.<pid> (JSON lines).
import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const release = process.env.FAKE_RELEASE;
const logBase = process.env.FAKE_CLAUDE_LOG;
const log = (o) => logBase && appendFileSync(`${logBase}.${process.pid}`, `${JSON.stringify(o)}\n`);
const argv = process.argv;
const after = (f) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1] : undefined);
const sessionId = after('--session-id') ?? after('--resume') ?? randomUUID();
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const pending = new Map();
let n = 0;
log({ start: true, sessionId });

async function turn(text) {
  const t = ++n;
  log({ turn: text });
  out({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    tools: [],
    model: 'fake',
    cwd: process.cwd(),
    permissionMode: 'default',
    apiKeySource: 'none',
    mcp_servers: [],
    slash_commands: [],
    output_style: 'default',
    uuid: randomUUID(),
  });
  let note = '';
  if (text.includes('APPROVE') || text.includes('ASK')) {
    const request_id = `cli_${t}`;
    const ask = text.includes('ASK');
    const decided = new Promise((r) => pending.set(request_id, r));
    out({
      type: 'control_request',
      request_id,
      request: ask
        ? {
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question: 'Which color?',
                  header: 'Color',
                  options: [{ label: 'Red' }, { label: 'Blue' }],
                  multiSelect: false,
                },
              ],
            },
            tool_use_id: `toolu_${sessionId.slice(0, 8)}_${t}`,
            permission_suggestions: [],
          }
        : {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: `echo ${t}` },
            tool_use_id: `toolu_${sessionId.slice(0, 8)}_${t}`,
            // What "Allow for this session" may add.
            permission_suggestions: [
              {
                type: 'addRules',
                behavior: 'allow',
                destination: 'session',
                rules: [{ toolName: 'Bash', ruleContent: `echo ${t}` }],
              },
            ],
          },
    });
    const d = await decided;
    log({
      decision: d?.behavior ?? 'none',
      request_id,
      ...(d?.updatedInput?.answers ? { answers: d.updatedInput.answers } : {}),
      ...(d?.updatedPermissions ? { remembered: d.updatedPermissions.length } : {}),
    });
    note = ` (tool ${d?.behavior})`;
  }
  if (text.includes('WAIT')) {
    await new Promise((r) => {
      const i = setInterval(() => {
        if (!release || existsSync(release)) {
          clearInterval(i);
          r();
        }
      }, 100);
    });
  }
  out({
    type: 'assistant',
    message: {
      id: `msg_${t}`,
      type: 'message',
      role: 'assistant',
      model: 'fake',
      content: [{ type: 'text', text: `done ${t}${note}` }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: randomUUID(),
  });
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: `done ${t}`,
    session_id: sessionId,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    uuid: randomUUID(),
  });
  log({ done: t });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === 'control_request') {
      const sub = m.request?.subtype;
      log({ control: sub });
      const response =
        sub === 'initialize'
          ? {
              commands: [],
              output_style: 'default',
              available_output_styles: ['default'],
              models: [],
              account: {},
            }
          : {};
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    } else if (m.type === 'control_response') {
      const r = pending.get(m.response?.request_id);
      if (r) {
        pending.delete(m.response.request_id);
        r(m.response.response);
      } else log({ unexpected_response: m.response?.request_id });
    } else if (m.type === 'user') {
      const c = m.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text ?? '').join('') : '';
      void turn(text);
    }
  }
});
process.stdin.on('end', () => {
  log({ stdin_end: true });
  process.exit(0);
});
