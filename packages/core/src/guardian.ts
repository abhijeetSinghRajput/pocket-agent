import type { GuardianView } from '@pocket-agent/protocol';

/**
 * The Guardian is a separate process on the PC that keeps Pocket Agent recoverable (it restores the
 * supervisor, rolls a broken version back) and reports its own signed heartbeats, so the app can see
 * the PC even when Pocket Agent itself is down. What the app says about it, from its report.
 */

/** The Guardian's `condition` as a sentence. Unknown conditions read as their words. */
const CONDITION_TEXT: Record<string, string> = {
  ok: 'Pocket Agent is running normally.',
  'stopped-on-purpose': 'Pocket Agent is stopped on purpose on this PC.',
  'not-paired': 'This PC is not paired with the account.',
  'supervision-off': 'Supervision is off: Pocket Agent will not be restarted by itself.',
  'supervisor-down': 'The supervisor is not running; the Guardian is bringing it back.',
  'supervisor-task-missing': 'The supervisor’s scheduled task is missing; the Guardian is restoring it.',
  'supervisor-task-disabled': 'The supervisor’s scheduled task is disabled; the Guardian is restoring it.',
  'update-running': 'An update is being installed.',
  'update-interrupted': 'An update was interrupted; the Guardian is going back to the last good version.',
  'agent-starting': 'Pocket Agent is starting.',
  'agent-down': 'Pocket Agent is down; the supervisor is restarting it.',
  'crash-loop': 'Pocket Agent keeps crashing; the Guardian is going back to the last good version.',
  'needs-repair': 'Pocket Agent needs a repair on the PC.',
  recovering: 'The Guardian is recovering Pocket Agent.',
  'runtime-too-old': 'Pocket Agent on this PC is too old for the Guardian: update it on the PC.',
  'node-missing': 'Node.js is missing or broken on this PC; the Guardian is bringing back a private copy.',
};

export function guardianConditionText(condition: string): string {
  const known = CONDITION_TEXT[condition];
  if (known) return known;
  const words = condition.replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) + '.' : 'Unknown condition.';
}

export type GuardianTone = 'success' | 'warning' | 'muted';

/** The one-line state of a PC's Guardian: its tone, and its words (the time, if any, is added by the screen). */
export function guardianStatus(view: Pick<GuardianView, 'status'>): {
  tone: GuardianTone;
  label: string;
  withTime: boolean;
} {
  switch (view.status) {
    case 'reachable':
      return { tone: 'success', label: 'Guardian active', withTime: true };
    case 'stale':
      return { tone: 'warning', label: 'Last heard', withTime: true };
    case 'never-seen':
      return { tone: 'muted', label: 'Guardian set up, no report yet', withTime: false };
    case 'off':
      // Also a PC whose Guardian reports nothing yet (PC agents before 3.17.1): nothing is wrong.
      return { tone: 'muted', label: 'No Guardian reports from this PC', withTime: false };
    case 'revoked':
      return { tone: 'muted', label: 'Guardian turned off from the app', withTime: false };
    case 'device-revoked':
      return { tone: 'muted', label: 'This PC was removed', withTime: false };
    default:
      return { tone: 'muted', label: 'Guardian', withTime: false };
  }
}

/**
 * The key case: Pocket Agent itself is not connected, but the Guardian is, so the PC can be seen (and,
 * later, repaired) from here. Null when that is not the situation.
 */
export function guardianOfflineNotice(
  view: Pick<GuardianView, 'status' | 'runtime' | 'health'>,
): string | null {
  if (view.runtime.online || view.status !== 'reachable') return null;
  const condition = view.health ? guardianConditionText(view.health.condition) : 'no report yet.';
  return `PC agent offline, but the Guardian is reachable: ${condition.charAt(0).toLowerCase()}${condition.slice(1)}`;
}

/** What the Guardian's report says beyond its condition, as short facts for a details list. */
export function guardianFacts(view: Pick<GuardianView, 'health' | 'version'>): Array<[string, string]> {
  const h = view.health;
  if (!h) return view.version ? [['Guardian', view.version]] : [];
  const facts: Array<[string, string]> = [];
  facts.push(['Guardian', h.guardian.version]);
  facts.push([
    'Pocket Agent',
    h.agent.state === 'held'
      ? `running${h.agent.version ? ` (${h.agent.version})` : ''}`
      : h.agent.state === 'unresponsive'
        ? 'not responding'
        : 'not running',
  ]);
  facts.push([
    'Supervisor',
    h.supervisor.state === 'held'
      ? 'running'
      : h.supervisor.state === 'unresponsive'
        ? 'not responding'
        : 'not running',
  ]);
  if (h.installed.version) facts.push(['Installed', h.installed.version]);
  if (h.lastKnownGood) facts.push(['Last known good', h.lastKnownGood.version]);
  if (h.desired.state === 'stopped')
    facts.push([
      'Wanted',
      `stopped${h.desired.reason ? ` (${h.desired.reason.replace(/[-_]+/g, ' ')})` : ''}`,
    ]);
  if (h.sessionHosts > 0) facts.push(['Session hosts', String(h.sessionHosts)]);
  if (h.diskFreeMb !== null)
    facts.push([
      'Disk free',
      h.diskFreeMb >= 1024 ? `${(h.diskFreeMb / 1024).toFixed(1)} GB` : `${h.diskFreeMb} MB`,
    ]);
  return facts;
}
