import { TURN_TOKENS_MAX } from '@pocket-agent/protocol';
import type { SessionRegistry } from './registry.js';

/** The tokens one turn used: input newly sent (cache reads left out) and output written. */
export interface TurnTokens {
  inputTokens: number;
  outputTokens: number;
}

const count = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), TURN_TOKENS_MAX) : 0;

/** Adds two counts (either may be missing). */
export function addTokens(
  a: TurnTokens | null | undefined,
  b: TurnTokens | null | undefined,
): TurnTokens | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens };
}

/**
 * An Anthropic usage object (Claude Code's SDK result, or a transcript line): input is what was
 * sent fresh, including what was written to the cache; cache reads (context re-read) are left out.
 */
export function anthropicTokens(usage: unknown): TurnTokens | null {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const t = {
    inputTokens: count(u['input_tokens']) + count(u['cache_creation_input_tokens']),
    outputTokens: count(u['output_tokens']),
  };
  return t.inputTokens || t.outputTokens ? t : null;
}

/** Reports a finished turn's tokens (nothing when the agent said nothing). Call before the status changes. */
export function reportTurnUsage(
  registry: SessionRegistry,
  id: string,
  t: TurnTokens | null | undefined,
): void {
  if (!t) return;
  const inputTokens = count(t.inputTokens);
  const outputTokens = count(t.outputTokens);
  if (!inputTokens && !outputTokens) return;
  registry.event(id, 'agent.turn.usage', { inputTokens, outputTokens });
}
