import type { GuardianView } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import {
  guardianConditionText,
  guardianFacts,
  guardianOfflineNotice,
  guardianStatus,
} from '../src/guardian.js';

const health: NonNullable<GuardianView['health']> = {
  schema: 1,
  at: '2026-12-26T05:00:00.000Z',
  guardian: { version: '3.17.1', pid: 4 },
  condition: 'agent-down',
  desired: { state: 'running' },
  agent: { state: 'free' },
  supervisor: { state: 'held', pid: 9 },
  installed: { version: '3.17.1' },
  lastKnownGood: { version: '3.16.2', at: '2026-12-26T04:00:00.000Z' },
  sessionHosts: 2,
  diskFreeMb: 20480,
};
const view = (over: Partial<GuardianView>): GuardianView => ({
  enabled: true,
  status: 'reachable',
  reachable: true,
  seenAt: '2026-12-26T05:00:00.000Z',
  version: '3.17.1',
  health,
  runtime: { online: true, lastSeenAt: '2026-12-26T05:00:00.000Z' },
  ...over,
});

describe('the Guardian, as the app describes it', () => {
  it('reads every condition as a sentence, unknown ones as their words', () => {
    expect(guardianConditionText('ok')).toBe('Pocket Agent is running normally.');
    expect(guardianConditionText('crash-loop')).toMatch(/keeps crashing/);
    expect(guardianConditionText('some-new-thing')).toBe('Some new thing.');
  });

  it('tells the status by tone', () => {
    expect(guardianStatus({ status: 'reachable' })).toEqual({
      tone: 'success',
      label: 'Guardian active',
      withTime: true,
    });
    expect(guardianStatus({ status: 'stale' }).tone).toBe('warning');
    for (const status of ['never-seen', 'off', 'revoked', 'device-revoked'] as const)
      expect(guardianStatus({ status }).tone).toBe('muted');
  });

  it('points out a PC whose agent is offline while the Guardian answers', () => {
    expect(guardianOfflineNotice(view({ runtime: { online: false, lastSeenAt: null } }))).toBe(
      'PC agent offline, but the Guardian is reachable: pocket Agent is down; the supervisor is restarting it.',
    );
    expect(guardianOfflineNotice(view({}))).toBeNull();
    expect(
      guardianOfflineNotice(view({ status: 'stale', runtime: { online: false, lastSeenAt: null } })),
    ).toBeNull();
  });

  it('lists the facts of a report', () => {
    expect(guardianFacts(view({}))).toEqual([
      ['Guardian', '3.17.1'],
      ['Pocket Agent', 'not running'],
      ['Supervisor', 'running'],
      ['Installed', '3.17.1'],
      ['Last known good', '3.16.2'],
      ['Session hosts', '2'],
      ['Disk free', '20.0 GB'],
    ]);
    expect(guardianFacts(view({ health: null, version: null }))).toEqual([]);
  });
});
