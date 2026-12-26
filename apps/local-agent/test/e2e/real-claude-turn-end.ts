// Pocket Agent's ManagedSessions driving the REAL Claude Code CLI (uses the PC's Claude sign-in,
// a cheap model, a throwaway folder). A background task finishes and Claude Code runs a turn of its
// own; a message is sent just as that happens. The message must be reported Completed only once
// its own answer is there (the premature "completed" of 26 Dec 2026).
//
//   POCKET_AGENT_CLAUDE_PATH=<claude.exe> npx tsx test/e2e/real-claude-turn-end.ts <project dir>
//   E2E_TIMING=fast|real: accepted for uniformity; the waits here follow the real background task
//   (sleep 12) and are the same in both tiers.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ManagedSessions, type QueryFn } from '../../src/providers/claude-code/managed.js';
import { SessionRegistry, type SessionEventOut } from '../../src/sessions/registry.js';
import { describeTiming } from './timing.js';

const project = process.argv[2]!;
if (!project) throw new Error('usage: real-claude-turn-end.ts <project dir>');
console.log(describeTiming());
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const events: Array<SessionEventOut & { seenAt: number }> = [];
const registry = new SessionRegistry((e) => events.push({ ...e, seenAt: Date.now() }));
const acks: Array<{ id: string; status: string; at: number }> = [];
const managed = new ManagedSessions(
  registry,
  query as unknown as QueryFn,
  (l, m) => console.log(T(), l, m),
  ((id: string, status: string) => {
    acks.push({ id, status, at: Date.now() });
    console.log(T(), 'ack', id, status);
  }) as never,
);
const replies = () =>
  events
    .filter((e) => e.eventType === 'agent.output' && (e.payload as { role: string }).role === 'assistant')
    .map((e) => ({ text: (e.payload as { text: string }).text, at: e.seenAt }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, c: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!c()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
};

const id = await managed.start({
  projectPath: project,
  model: 'haiku',
  prompt:
    'Use the Bash tool with run_in_background set to true to run exactly: sleep 12. Then reply with only the word STARTED.',
  commandId: 'c1',
});
await until('c1 completed', () => acks.some((a) => a.id === 'c1' && a.status === 'Completed'), 90_000);
const c1Done = Date.now();
// The background task ends ~12 s after it started: send just before, so the message lands as Claude
// Code starts its own turn for the task.
await sleep(Math.max(0, 11_500 - (Date.now() - c1Done)));
managed.send(id, 'Reply with only the word SECOND.', { commandId: 'c2', expiresAt: Date.now() + 120_000 });
await until(
  'c2 ended',
  () => acks.some((a) => a.id === 'c2' && (a.status === 'Completed' || a.status.startsWith('Failed'))),
  120_000,
);
await sleep(4_000);
const done = acks.find((a) => a.id === 'c2' && a.status === 'Completed');
const second = replies().find((r) => /SECOND/.test(r.text));
const ownTurns = replies().filter((r) => !/STARTED|SECOND/.test(r.text)).length;
console.log(
  '\nreplies:',
  replies().map((r) => r.text.slice(0, 60)),
);
const ok = !!done && !!second && done.at >= second.at;
console.log(
  `${ok ? 'PASS' : 'FAIL'}  c2 Completed ${done ? `${done.at - (second?.at ?? 0)} ms after its answer` : 'never'}; ` +
    `Claude Code's own turns for the task: ${ownTurns}; c2 completed acks: ${acks.filter((a) => a.id === 'c2' && a.status === 'Completed').length}`,
);
await managed.stopAll();
setTimeout(() => process.exit(ok ? 0 : 1), 1_000);
