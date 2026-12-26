import type { CommandDto, CommandStatus, TurnMode } from '@pocket-agent/protocol';
import { agentName } from './providers.js';

export const STATUS_LABEL: Record<CommandStatus, string> = {
  Pending: 'Sending…',
  Delivered: 'Received by your PC',
  Accepted: 'Queued',
  Executing: 'Claude is working on it',
  Completed: 'Done',
  Failed: 'Failed',
  Expired: 'Expired',
};

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
export const STATUS_TONE: Record<CommandStatus, Tone> = {
  Pending: 'neutral',
  Delivered: 'neutral',
  Accepted: 'accent',
  Executing: 'accent',
  Completed: 'success',
  Failed: 'danger',
  Expired: 'warning',
};

const ERRORS: Record<string, string> = {
  device_offline: 'Your PC is offline. Nothing was sent.',
  session_not_found: 'The session is no longer running on your PC.',
  session_running: 'Your PC was still busy with the message before this one, so this one was not run.',
  provider_not_available: 'That agent is not available on your PC, so the message was not run.',
  instructions_disabled_on_pc: 'Instructions to this session are turned off on your PC.',
  hooks_not_connected:
    'This session started before Pocket Agent hooks were installed; restart it on your PC.',
  project_not_allowed:
    'That folder can’t be opened from here (a system or hidden folder, or not allowed on the PC).',
  not_a_managed_session: 'Only sessions started by Pocket Agent can be controlled this way.',
  interrupted: 'Interrupted before it finished.',
  // PC agents from 3.16.0: the agent restarted (update, restart, crash) while this ran or waited.
  interrupted_by_restart:
    'Stopped part-way because Pocket Agent restarted on your PC. It was not run again: check what it did, then send a message to continue.',
  outcome_unknown_after_restart:
    'Pocket Agent restarted on your PC after taking this, so whether it ran is unknown. It was not run again.',
  attachment_download_failed: 'Your PC could not download the attached file, so the message was not run.',
  attachments_not_supported: 'Update Pocket Agent on your PC to send it files.',
  model_not_available: 'That model is not available on your PC.',
  configure_failed: 'Your PC could not switch this session. Your choice applies to the next message.',
  process_not_found:
    'Pocket Agent could not find this session’s process on your PC. Close it in your editor instead.',
  session_ended: 'The session ended before this ran.',
  session_stopped: 'The session was stopped before this ran.',
  session_completed: 'The session ended before this ran.',
  session_error: 'The session failed before this ran.',
  expired: 'Not delivered in time, so it was never run.',
  provider_signed_out: 'This agent isn’t signed in on your PC. Sign in to it there, then send again.',
  // What Copilot says itself (PC agents before 2.19.0 passed it on as it was).
  'Authentication required':
    'This agent isn’t signed in on your PC. Sign in to it there (for Copilot: copilot login), then send again.',
};

export function commandError(c: Pick<CommandDto, 'status' | 'error'>): string | null {
  if (c.status === 'Expired') return ERRORS['expired']!;
  if (c.status !== 'Failed') return null;
  return (c.error && ERRORS[c.error]) || c.error || 'Failed';
}

/** Refusals that mean the PC never started on the message (so it was never echoed, and can simply be sent again). */
const NEVER_RAN = new Set([
  'device_offline',
  'session_running',
  'session_not_found',
  'instructions_disabled_on_pc',
  'hooks_not_connected',
  'project_not_allowed',
  'not_a_managed_session',
  'provider_not_available',
  'model_not_available',
  'attachment_download_failed',
  'attachments_not_supported',
  'session_ended',
  'session_stopped',
  'session_completed',
  'session_error',
  'expired',
  'provider_signed_out',
]);

/** True when the PC never ran the message: expired, or refused before it started (NEVER_RAN). */
export const neverRan = (c: Pick<CommandDto, 'status' | 'error'>): boolean =>
  c.status === 'Expired' || (c.status === 'Failed' && !!c.error && NEVER_RAN.has(c.error));

/** Commands shown as a small line in the chat rather than as a message. */
export const isControl = (c: Pick<CommandDto, 'commandType'>) =>
  c.commandType === 'interrupt' || c.commandType === 'session.stop' || c.commandType === 'session.configure';

/** Mode names, as the pickers and the chat show them. */
export const MODE_NAME: Record<TurnMode, string> = {
  default: 'Manual',
  acceptEdits: 'Edit automatically',
  plan: 'Plan',
  auto: 'Auto',
};

/** A control sent to a session (interrupt, end, a new mode or model), as the chat shows it. */
export function controlText(c: CommandDto, agent = agentName(c.provider)): string {
  let what = 'You ended the session';
  if (c.commandType === 'interrupt') what = `You interrupted ${agent}`;
  else if (c.commandType === 'session.configure') {
    const mode = c.permissionMode ? `${MODE_NAME[c.permissionMode]} mode` : null;
    what = `You switched to ${[mode, c.model].filter(Boolean).join(' and ')}`;
  }
  const status = c.status === 'Executing' ? 'In progress' : STATUS_LABEL[c.status];
  return `${what} · ${commandError(c) ?? status}`;
}

export function commandTitle(c: CommandDto): string {
  switch (c.commandType) {
    case 'interrupt':
      return 'Interrupt';
    case 'session.stop':
      return 'End session';
    case 'session.configure':
      return controlText(c);
    case 'session.start':
      return c.text ?? 'Start session';
    default:
      return c.text ?? 'Instruction';
  }
}

export const isOpen = (s: CommandStatus) => !['Completed', 'Failed', 'Expired'].includes(s);

/**
 * Waits (up to a minute) for the PC to start Claude for a `session.start` command and report the
 * new session, checking every second with `refetch`. Stops early when `keepGoing` says so (the
 * screen was left). Returns the command as last seen: with a `sessionId`, or failed / expired.
 */
export async function waitForSession(
  command: CommandDto,
  refetch: (id: string) => Promise<CommandDto>,
  keepGoing: () => boolean = () => true,
): Promise<CommandDto> {
  const deadline = Date.now() + 60_000;
  while (keepGoing() && !command.sessionId && isOpen(command.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    command = await refetch(command.id);
  }
  return command;
}
