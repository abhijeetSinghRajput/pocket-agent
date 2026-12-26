import { versionBelow, type CommandDto, type CommandStatus, type TurnMode } from '@pocket-agent/protocol';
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
  // PC agents from 3.16.2: the message that was running when the chat ended (older PCs send the plain code for it too).
  session_ended_during_turn: 'The chat ended while this was running; it may have done part of it.',
  session_stopped_during_turn: 'The chat was stopped while this was running; it may have done part of it.',
  session_completed_during_turn: 'The chat ended while this was running; it may have done part of it.',
  session_error_during_turn: 'The chat failed while this was running; it may have done part of it.',
  ended_during_turn: 'The chat ended while this was running; it may have done part of it.',
  stopped_during_turn: 'The chat was stopped while this was running; it may have done part of it.',
  completed_during_turn: 'The chat ended while this was running; it may have done part of it.',
  error_during_turn: 'The chat failed while this was running; it may have done part of it.',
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
  'expired',
  'provider_signed_out',
]);

/**
 * The chat ended before the message ran. PC agents before 3.16.2 sent the same code for the message that was running
 * at that moment (it may have done part of its work): from 3.16.2 that one gets `session_<reason>_during_turn`, and
 * only then does the plain code mean "never ran".
 */
const NEVER_RAN_ON_SESSION_END = new Set([
  'session_ended',
  'session_stopped',
  'session_completed',
  'session_error',
]);
export const SESSION_END_CODES_AGENT_VERSION = '3.16.2';

/**
 * True when the PC never ran the message: expired, or refused before it started (NEVER_RAN). `agentVersion` is the
 * PC's (unknown: the chat-ended codes count as "may have run", the safe side).
 */
export const neverRan = (c: Pick<CommandDto, 'status' | 'error'>, agentVersion?: string | null): boolean => {
  if (c.status === 'Expired') return true;
  if (c.status !== 'Failed' || !c.error) return false;
  if (NEVER_RAN.has(c.error)) return true;
  return (
    NEVER_RAN_ON_SESSION_END.has(c.error) &&
    !!agentVersion &&
    !versionBelow(agentVersion, SESSION_END_CODES_AGENT_VERSION)
  );
};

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
