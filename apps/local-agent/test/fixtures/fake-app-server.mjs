// A stand-in for `codex app-server` (line JSON-RPC): one thread; a turn runs until the file named
// by FAKE_RELEASE exists. Counts initialize and turn/start calls in FAKE_COUNTS (JSON).
import { existsSync, writeFileSync } from 'node:fs';
const release = process.env.FAKE_RELEASE;
const countsFile = process.env.FAKE_COUNTS;
const counts = { initialize: 0, turnStart: 0 };
// One file per process (the agent also starts short-lived app-servers of its own, to check Codex).
const save = () => countsFile && writeFileSync(`${countsFile}.${process.pid}`, JSON.stringify(counts));
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let buf = '';
let turnN = 0;
process.stdin.setEncoding('utf8');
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
    } else if (m.method === 'turn/start') {
      counts.turnStart++;
      save();
      const turn = `turn-${++turnN}`;
      out({ id: m.id, result: { turn: { id: turn } } });
      out({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: turn } } });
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
    } else if (m.id !== undefined && m.method) {
      out({ id: m.id, result: {} });
    }
  }
});
