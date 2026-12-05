import { AgentToBackend } from '@pocket-agent/protocol';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { acpTokens } from '../src/providers/antigravity/sessions.js';
import { TranscriptTail } from '../src/providers/claude-code/transcript.js';
import { SessionRegistry, type SessionEventOut } from '../src/sessions/registry.js';
import { anthropicTokens, reportTurnUsage } from '../src/sessions/turn-usage.js';

describe('turn tokens', () => {
  it('Claude: new input counts what was written to the cache, never what was read from it', () => {
    expect(
      anthropicTokens({
        input_tokens: 12,
        cache_creation_input_tokens: 3_000,
        cache_read_input_tokens: 90_000,
        output_tokens: 450,
      }),
    ).toEqual({ inputTokens: 3_012, outputTokens: 450 });
    expect(anthropicTokens({ input_tokens: 0, output_tokens: 0 })).toBeNull();
    expect(anthropicTokens(undefined)).toBeNull();
  });

  // session/prompt answers recorded from the real agents (2026-12-05).
  it('ACP: reads each agent’s parts against its own total', () => {
    // OpenCode 1.19.6: total = input + output + cache reads.
    expect(
      acpTokens({ inputTokens: 11262, outputTokens: 3, totalTokens: 13057, cachedReadTokens: 1792 }),
    ).toEqual({ inputTokens: 11262, outputTokens: 3 });
    // Antigravity 1.5.12: total = input + output (thinking inside the output).
    expect(
      acpTokens({
        inputTokens: 9922,
        outputTokens: 20,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 18,
        totalTokens: 9942,
      }),
    ).toEqual({ inputTokens: 9922, outputTokens: 20 });
    // Copilot 1.0.116: total = input + output (cache reads inside the input).
    expect(
      acpTokens({
        inputTokens: 16428,
        outputTokens: 5,
        totalTokens: 16433,
        thoughtTokens: 0,
        cachedReadTokens: 1536,
        cachedWriteTokens: 0,
      }),
    ).toEqual({ inputTokens: 14892, outputTokens: 5 });
    // Every part apart: thinking is output, cache writes are input.
    expect(
      acpTokens({
        inputTokens: 100,
        outputTokens: 10,
        thoughtTokens: 5,
        cachedWriteTokens: 20,
        cachedReadTokens: 50,
        totalTokens: 185,
      }),
    ).toEqual({ inputTokens: 120, outputTokens: 15 });
    expect(acpTokens(undefined)).toBeNull();
  });

  it('is reported as a valid agent.turn.usage event, and not at all when there is nothing', () => {
    const out: SessionEventOut[] = [];
    const registry = new SessionRegistry((e) => out.push(e));
    registry.announce(
      {
        externalSessionId: 's1',
        provider: 'claude-code',
        mode: 'managed',
        projectPath: 'C:/p',
        status: 'Running',
        capabilities: {} as never,
      },
      'managed',
    );
    out.length = 0;
    reportTurnUsage(registry, 's1', { inputTokens: 1200.4, outputTokens: 80 });
    reportTurnUsage(registry, 's1', { inputTokens: 0, outputTokens: 0 });
    reportTurnUsage(registry, 's1', null);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      eventType: 'agent.turn.usage',
      sessionId: 's1',
      payload: { inputTokens: 1200, outputTokens: 80 },
    });
    expect(AgentToBackend.safeParse(out[0]).success).toBe(true);
  });
});

describe('TranscriptTail tokens', () => {
  const reply = (id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'assistant',
      message: { id, content: [{ type: 'text', text: `part of ${id}` }], usage },
      ...extra,
    }) + '\n';

  it('sums the turn’s replies (the last line of each wins), main thread only', () => {
    const p = path.join(mkdtempSync(path.join(tmpdir(), 'pa-tokens-')), 's.jsonl');
    writeFileSync(p, reply('old', { input_tokens: 999, output_tokens: 999 }));
    const t = new TranscriptTail();
    t.attach('s', p);
    appendFileSync(
      p,
      reply('m1', { input_tokens: 5, cache_creation_input_tokens: 100, output_tokens: 1 }) +
        reply('m1', { input_tokens: 5, cache_creation_input_tokens: 100, output_tokens: 40 }) +
        reply('sub', { input_tokens: 7, output_tokens: 7 }, { isSidechain: true }) +
        reply('m2', { input_tokens: 2, cache_read_input_tokens: 50_000, output_tokens: 10 }),
    );
    t.read('s');
    expect(t.takeTokens('s')).toEqual({ inputTokens: 107, outputTokens: 50 });
    expect(t.takeTokens('s')).toBeNull();
  });

  it('forgets what a turn Pocket Agent ran itself used', () => {
    const p = path.join(mkdtempSync(path.join(tmpdir(), 'pa-tokens-')), 's.jsonl');
    writeFileSync(p, '');
    const t = new TranscriptTail();
    t.attach('s', p);
    appendFileSync(p, reply('m1', { input_tokens: 5, output_tokens: 1 }));
    t.read('s');
    t.skipToEnd('s');
    expect(t.takeTokens('s')).toBeNull();
  });
});
