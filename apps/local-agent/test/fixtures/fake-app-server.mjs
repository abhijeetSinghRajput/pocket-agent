// A stand-in for `codex app-server` (line JSON-RPC): one thread. A turn whose input contains
// APPROVE first asks for a command approval (a server request); a turn runs until the file named
// by FAKE_RELEASE exists (at once when it isn't set).
// Counts per process in FAKE_COUNTS.<pid> (JSON): initialize, turnStart, answers.
// FAKE_CODEX_SIGNED_IN=1: account/read answers with an account (else {}: signed out).
import { existsSync, writeFileSync } from 'node:fs';

const release = process.env.FAKE_RELEASE;
const countsFile = process.env.FAKE_COUNTS;
const counts = { initialize: 0, turnStart: 0, answers: [], unexpectedAnswers: 0 };
// One file per process (the agent also starts short-lived app-servers of its own, to check Codex).
const save = () => countsFile && writeFileSync(`${countsFile}.${process.pid}`, JSON.stringify(counts));
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const pendingAnswers = new Map();
let buf = '';
let turnN = 0;

function runTurn(turn, input) {
  let approved = Promise.resolve();
  if (JSON.stringify(input ?? '').includes('APPROVE')) {
    const reqId = 900 + turnN;
    approved = new Promise((r) => pendingAnswers.set(reqId, r));
    out({
      id: reqId,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thr-1',
        turnId: turn,
        itemId: `item-${turn}`,
        command: 'echo approved',
        reason: 'test',
      },
    });
  }
  void approved.then(() => {
    const t = setInterval(() => {
      if (!release || existsSync(release)) {
        clearInterval(t);
        out({
          method: 'item/completed',
          params: {
            threadId: 'thr-1',
            item: { type: 'agentMessage', id: `msg-${turn}`, text: `done ${turn}` },
          },
        });
        out({
          method: 'turn/completed',
          params: { threadId: 'thr-1', turn: { id: turn, status: 'completed' } },
        });
      }
    }, 100);
  });
}

process.stdin.setEncoding('utf8');
// Its client is gone (stdin closed): it ends, like the real app-server, even with a turn still
// waiting for FAKE_RELEASE (else it ran on forever, orphaned, its cwd keeping the test root).
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (c) => {
  buf += c;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      counts.initialize++;
      save();
      if (counts.initialize > 1) out({ id: m.id, error: { code: -32600, message: 'Already initialized' } });
      else out({ id: m.id, result: { userAgent: 'fake' } });
    } else if (m.method === 'thread/start' || m.method === 'thread/resume') {
      out({ id: m.id, result: { thread: { id: 'thr-1' }, model: 'fake-model', cwd: m.params?.cwd } });
    } else if (m.method === 'account/read' && process.env.FAKE_CODEX_SIGNED_IN === '1') {
      // Signed in (the API only starts a Codex chat on a PC whose Codex reports an account).
      out({ id: m.id, result: { account: { type: 'apiKey' } } });
    } else if (m.method === 'turn/start') {
      counts.turnStart++;
      save();
      const turn = `turn-${++turnN}`;
      out({ id: m.id, result: { turn: { id: turn } } });
      out({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: turn } } });
      runTurn(turn, m.params?.input);
    } else if (m.id !== undefined && !m.method && pendingAnswers.has(m.id)) {
      // An answer to our approval request: recorded once per request.
      counts.answers.push({ id: m.id, decision: m.result?.decision ?? m.result });
      save();
      const r = pendingAnswers.get(m.id);
      pendingAnswers.delete(m.id);
      r();
    } else if (m.id !== undefined && !m.method) {
      counts.unexpectedAnswers++;
      save();
    } else if (m.id !== undefined && m.method) {
      out({ id: m.id, result: {} });
    }
  }
});
