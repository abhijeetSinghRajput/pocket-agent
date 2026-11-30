import { AgentUsage } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { codexUsage } from '../src/providers/codex/detect.js';
import { parseStats } from '../src/providers/opencode/detect.js';

const NOW = Date.parse('2026-11-30T10:00:00Z');

describe('Codex usage (account/rateLimits/read)', () => {
  // The shape Codex 0.172's app-server answers with (GetAccountRateLimitsResponse).
  const window = (usedPercent: number, windowDurationMins: number, resetsAt: number) => ({
    usedPercent,
    windowDurationMins,
    resetsAt,
  });
  const snapshot = (over: object = {}) => ({
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary: window(42, 300, 1_796_040_000),
    secondary: window(7.5, 10_080, 1_796_500_000),
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: 'plus',
    rateLimitReachedType: null,
    ...over,
  });

  it('gives its 5-hour and weekly windows, with when each resets', () => {
    const u = codexUsage(
      {
        ordinaryUsageAllowed: true,
        rateLimits: snapshot(),
        rateLimitsByLimitId: { codex: snapshot() },
        rateLimitResetCredits: null,
        accountId: null,
        rateLimitUpsell: null,
      },
      NOW,
    );
    expect(u).toEqual({
      meters: [
        { label: 'Session (5hr)', percent: 42, resetsAt: new Date(1_796_040_000 * 1000).toISOString() },
        { label: 'Weekly (7 day)', percent: 7.5, resetsAt: new Date(1_796_500_000 * 1000).toISOString() },
      ],
      stats: [],
      updatedAt: new Date(NOW).toISOString(),
    });
    expect(AgentUsage.safeParse(u).success).toBe(true);
  });

  it('adds a limit Codex meters separately, by its name', () => {
    const u = codexUsage(
      {
        rateLimits: snapshot({ secondary: null }),
        rateLimitsByLimitId: {
          codex: snapshot({ secondary: null }),
          codex_other: snapshot({ limitId: 'codex_other', limitName: 'GPT-5.5', secondary: null }),
        },
      },
      NOW,
    );
    expect(u?.meters.map((m) => m.label)).toEqual(['Session (5hr)', 'GPT-5.5 · Session (5hr)']);
  });

  it('nothing when it reports no windows', () => {
    expect(codexUsage({ rateLimits: snapshot({ primary: null, secondary: null }) }, NOW)).toBeNull();
    expect(codexUsage({}, NOW)).toBeNull();
  });
});

describe('OpenCode usage (opencode stats --days 7)', () => {
  // As OpenCode 1.x prints it.
  const OUT = [
    '┌────────────────────────────────────────────────────────┐',
    '│                       OVERVIEW                         │',
    '├────────────────────────────────────────────────────────┤',
    '│Sessions                                              3 │',
    '│Messages                                             13 │',
    '│Days                                                  7 │',
    '└────────────────────────────────────────────────────────┘',
    '',
    '┌────────────────────────────────────────────────────────┐',
    '│                    COST & TOKENS                       │',
    '├────────────────────────────────────────────────────────┤',
    '│Total Cost                                        $1.24 │',
    '│Input                                             65.2K │',
    '│Output                                              167 │',
    '└────────────────────────────────────────────────────────┘',
  ].join('\r\n');

  it('keeps the week’s cost, tokens and sessions as OpenCode prints them', () => {
    const u = parseStats(OUT, NOW);
    expect(u).toEqual({
      meters: [],
      stats: [
        { label: 'Cost (7 days)', value: '$1.24' },
        { label: 'Tokens (7 days)', value: '65.2K in · 167 out' },
        { label: 'Sessions (7 days)', value: '3' },
      ],
      updatedAt: new Date(NOW).toISOString(),
    });
    expect(AgentUsage.safeParse(u).success).toBe(true);
  });

  it('nothing from output it doesn’t recognise', () => {
    expect(parseStats('Error: no database\n', NOW)).toBeNull();
  });
});
