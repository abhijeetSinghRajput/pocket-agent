import type { GuardianActionType, GuardianActionView } from '@pocket-agent/protocol';

type GuardianActionStatus = GuardianActionView['status'];

/**
 * Guardian G2: the remote actions a PC's Guardian runs on Pocket Agent *without the runtime*
 * (restart, start, stop, …). What the app shows for them: button words, the confirmation each needs
 * (the user decided: Stop and Stop All are separate buttons; Restart, Stop and Stop All ask first;
 * Stop All says plainly that running AI sessions end too), and an action's status in words.
 */

export interface GuardianActionWords {
  type: GuardianActionType;
  label: string;
  /** What it does, under the button or in its confirmation. */
  description: string;
  /** Asked before sending (a sentence to confirm); null: sent at once. */
  confirm: { title: string; body: string; button: string } | null;
  destructive: boolean;
}

export const GUARDIAN_ACTIONS: readonly GuardianActionWords[] = [
  {
    type: 'status',
    label: 'Status',
    description: 'A fresh report from the Guardian.',
    confirm: null,
    destructive: false,
  },
  {
    type: 'restart',
    label: 'Restart',
    description: 'Stops and starts Pocket Agent on the PC. Its chats keep running.',
    confirm: {
      title: 'Restart Pocket Agent on this PC?',
      body: 'Pocket Agent stops and starts again. Chats in session hosts keep running; a message being sent may be delayed.',
      button: 'Restart',
    },
    destructive: false,
  },
  {
    type: 'start',
    label: 'Start',
    description: 'Starts Pocket Agent on the PC.',
    confirm: null,
    destructive: false,
  },
  {
    type: 'stop',
    label: 'Stop',
    description:
      'Stops only Pocket Agent. Chats in session hosts keep running. It stays stopped until started again.',
    confirm: {
      title: 'Stop Pocket Agent on this PC?',
      body: 'Only Pocket Agent stops; chats in session hosts keep running. It stays stopped until you start it again from here or on the PC.',
      button: 'Stop',
    },
    destructive: false,
  },
  {
    type: 'stop-all',
    label: 'Stop All',
    description: 'Stops Pocket Agent and ends every AI session running on the PC.',
    confirm: {
      title: 'Stop everything on this PC?',
      body: 'Pocket Agent stops AND every AI session running on this PC ends: unfinished work in those chats is cut off. It stays stopped until started again.',
      button: 'Stop all',
    },
    destructive: true,
  },
  {
    type: 'repair-supervision',
    label: 'Repair supervision',
    description: 'Restores the supervisor task that keeps Pocket Agent running.',
    confirm: null,
    destructive: false,
  },
  {
    type: 'diagnostics',
    label: 'Diagnostics',
    description: 'Uploads a redacted bundle of logs and state to read here.',
    confirm: null,
    destructive: false,
  },
];

export const guardianActionWords = (type: GuardianActionType | string): GuardianActionWords =>
  GUARDIAN_ACTIONS.find((a) => a.type === type) ?? {
    type: type as GuardianActionType,
    label: String(type).replace(/-/g, ' '),
    description: '',
    confirm: null,
    destructive: false,
  };

/**
 * The buttons to offer for a PC right now: Start or Stop by what the Guardian wants the runtime to be
 * (`health.desired.state`), the rest always. Only while the Guardian is reachable (the caller checks).
 */
export function guardianActionButtons(
  desiredState: 'running' | 'stopped' | null | undefined,
): GuardianActionWords[] {
  const hide: GuardianActionType = desiredState === 'stopped' ? 'stop' : 'start';
  return GUARDIAN_ACTIONS.filter((a) => a.type !== hide);
}

const STATUS_WORDS: Record<GuardianActionStatus, string> = {
  pending: 'Waiting for the Guardian',
  delivered: 'Running on the PC',
  done: 'Done',
  failed: 'Failed',
  refused: 'Refused',
  expired: 'Not picked up in time',
};

export const guardianActionStatusText = (status: GuardianActionStatus | string): string =>
  STATUS_WORDS[status as GuardianActionStatus] ?? String(status);

/** Still in flight: the list is polled while one is. */
export const guardianActionOpen = (a: Pick<GuardianActionView, 'status'>): boolean =>
  a.status === 'pending' || a.status === 'delivered';

/** The words the app shows when the API refuses to make an action, by its error code. */
export const GUARDIAN_ACTION_ERRORS: Record<string, string> = {
  confirmation_required: 'Stop All needs your confirmation first.',
  device_revoked: 'This PC was removed.',
  guardian_revoked: 'The Guardian is turned off from the app. Allow it again first.',
  guardian_off: 'This PC has no Guardian reporting.',
  guardian_unreachable: 'The Guardian is not reachable right now (no report in the last 3 minutes).',
  idempotency_conflict: 'That request was already sent with different contents.',
  guardian_rate_limited: 'Too many actions for this PC in the last hour. Try again later.',
  guardian_restart_rate_limited: 'One restart or stop a minute. Try again in a moment.',
};

export const guardianActionError = (code: string | null | undefined, fallback: string): string =>
  (code && GUARDIAN_ACTION_ERRORS[code]) || fallback;
