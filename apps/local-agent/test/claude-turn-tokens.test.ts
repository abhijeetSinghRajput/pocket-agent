import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TranscriptTail } from '../src/providers/claude-code/transcript.js';
import {
  findTranscript,
  modelUsageTotal,
  SdkTurnTokens,
  TokenLedger,
} from '../src/providers/claude-code/turn-tokens.js';

const reply = (id: string, usage: Record<string, number>, sidechain = false) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain: sidechain,
    message: { id, content: [{ type: 'text', text: `part of ${id}` }], usage },
  }) + '\n';

/** A Claude Code project folder with one session's transcript (and its sub-agents' folder). */
function session(initial = '') {
  const projects = mkdtempSync(path.join(tmpdir(), 'pa-claude-projects-'));
  const dir = path.join(projects, 'C--work-app');
  mkdirSync(dir);
  const main = path.join(dir, 's1.jsonl');
  writeFileSync(main, initial);
  const subs = path.join(dir, 's1', 'subagents');
  const sub = (name: string, text: string) => {
    mkdirSync(subs, { recursive: true });
    appendFileSync(path.join(subs, `agent-${name}.jsonl`), text);
  };
  return { projects, main, sub, locate: (id: string) => findTranscript(id, projects) };
}

describe('TokenLedger', () => {
  it('counts each reply once, and only what grew since it was reported', () => {
    const l = new TokenLedger();
    l.note('m1', { inputTokens: 100, outputTokens: 5 });
    l.note('m1', { inputTokens: 100, outputTokens: 40 }); // a later line of the same reply
    expect(l.take()).toEqual({ inputTokens: 100, outputTokens: 40 });
    expect(l.take()).toBeNull();
    l.note('m1', { inputTokens: 100, outputTokens: 60 }); // it went on writing
    l.note('m2', { inputTokens: 7, outputTokens: 1 });
    expect(l.take()).toEqual({ inputTokens: 7, outputTokens: 21 });
  });
});

describe('editor chats (transcripts)', () => {
  it('add the sub-agents’ tokens, a background one finishing later in the next turn', () => {
    const s = session(reply('old', { input_tokens: 999, output_tokens: 999 }));
    s.sub('old', reply('old-sub', { input_tokens: 999, output_tokens: 999 }, true)); // before we came
    const t = new TranscriptTail();
    t.attach('s1', s.main);
    appendFileSync(s.main, reply('m1', { input_tokens: 10, output_tokens: 20 }));
    s.sub(
      'a1',
      reply('sub1', { input_tokens: 2, cache_creation_input_tokens: 300, output_tokens: 30 }, true),
    );
    t.read('s1');
    expect(t.takeTokens('s1')).toEqual({ inputTokens: 312, outputTokens: 50 });
    // The background sub-agent goes on after the turn ended: its new reply counts next time.
    s.sub('a1', reply('sub2', { input_tokens: 1, output_tokens: 9 }, true));
    appendFileSync(s.main, reply('m2', { input_tokens: 5, output_tokens: 5 }));
    t.read('s1');
    expect(t.takeTokens('s1')).toEqual({ inputTokens: 6, outputTokens: 14 });
    expect(t.takeTokens('s1')).toBeNull();
  });
});

describe('SDK chats', () => {
  const mu = (input: number, cacheWrite: number, output: number, cacheRead = 0) => ({
    'claude-opus-5-5': {
      inputTokens: input,
      cacheCreationInputTokens: cacheWrite,
      cacheReadInputTokens: cacheRead,
      outputTokens: output,
    },
  });

  it('a new chat: each turn is the growth of the SDK’s total (sub-agents and side calls in it)', () => {
    const s = session();
    const t = new SdkTurnTokens('s1', false, s.locate);
    appendFileSync(s.main, reply('m1', { input_tokens: 1, output_tokens: 1 })); // also seen, never added
    expect(t.turn(mu(10, 5_000, 300, 90_000), { input_tokens: 1 })).toEqual({
      inputTokens: 5_010,
      outputTokens: 300,
    });
    expect(t.turn(mu(20, 6_000, 500), {})).toEqual({ inputTokens: 1_010, outputTokens: 200 });
    // The total went down (/clear): all of it is the turn's.
    expect(t.turn(mu(3, 100, 9), {})).toEqual({ inputTokens: 103, outputTokens: 9 });
  });

  it('a resumed chat: its first turn from the transcripts (the total holds old turns), then the total', () => {
    const s = session(reply('history', { input_tokens: 9_999, output_tokens: 9_999 }));
    const t = new SdkTurnTokens('s1', true, s.locate);
    appendFileSync(
      s.main,
      reply('m1', { input_tokens: 4, cache_creation_input_tokens: 96, output_tokens: 10 }),
    );
    s.sub('a1', reply('sub1', { input_tokens: 50, output_tokens: 5 }, true));
    expect(t.turn(mu(80_000, 20_000, 9_000), {})).toEqual({ inputTokens: 150, outputTokens: 15 });
    expect(t.turn(mu(80_100, 20_400, 9_050), {})).toEqual({ inputTokens: 500, outputTokens: 50 });
  });

  it('modelUsage: input without cache reads, summed over models', () => {
    expect(
      modelUsageTotal({
        a: { inputTokens: 1, cacheCreationInputTokens: 10, cacheReadInputTokens: 500, outputTokens: 3 },
        b: { inputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 4 },
      }),
    ).toEqual({ inputTokens: 13, outputTokens: 7 });
    expect(modelUsageTotal(undefined)).toBeNull();
  });
});
