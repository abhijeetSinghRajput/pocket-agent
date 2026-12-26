import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * What the user wants this PC's agent to be doing, kept on disk so the supervisor can tell a
 * crash (start it again) from a deliberate stop (leave it stopped).
 *
 * - `running`: keep the agent running; restart it whenever it is not.
 * - `stopped`: the user stopped it, disconnected or uninstalled this PC, or the device was
 *   revoked. Only an explicit start/connect makes it `running` again.
 *
 * A missing file means `running`: PCs set up before this file existed had the agent running.
 */
export type DesiredRun = 'running' | 'stopped';
export type StopReason = 'user_stop' | 'disconnect' | 'uninstall' | 'revoked';

export interface DesiredState {
  state: DesiredRun;
  reason?: StopReason | 'start' | 'restart' | 'update';
  at: string;
  /** A restart someone asked for; the supervisor performs each id once. */
  restart?: { id: string; at: string };
  /** Don't start the agent until then (an update replacing its files). */
  pauseUntil?: string;
  /**
   * Stopped, but chats in session hosts keep running (a "stop" from the app: only the runtime
   * stops). Without it, a stop ends them too ("stop all", `pocket-agent stop`). Disconnect,
   * uninstall and revocation always end them.
   */
  keepChats?: boolean;
}

export const desiredStateFile = (home: string) => path.join(home, 'desired-state.json');

export function readDesiredState(home: string): DesiredState {
  try {
    const raw = JSON.parse(readFileSync(desiredStateFile(home), 'utf8')) as Partial<DesiredState>;
    if (raw.state === 'running' || raw.state === 'stopped') return raw as DesiredState;
  } catch {
    /* missing or unreadable */
  }
  return { state: 'running', at: new Date(0).toISOString() };
}

function write(home: string, s: DesiredState): void {
  mkdirSync(home, { recursive: true });
  const file = desiredStateFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

export function setDesiredRunning(home: string, reason: DesiredState['reason'] = 'start'): DesiredState {
  const prev = readDesiredState(home);
  const next: DesiredState = {
    state: 'running',
    reason,
    at: new Date().toISOString(),
    ...(prev.restart ? { restart: prev.restart } : {}),
  };
  write(home, next);
  return next;
}

export function setDesiredStopped(
  home: string,
  reason: StopReason,
  opts: { keepChats?: boolean } = {},
): DesiredState {
  const keep = opts.keepChats && reason === 'user_stop';
  const next: DesiredState = {
    state: 'stopped',
    reason,
    at: new Date().toISOString(),
    ...(keep ? { keepChats: true } : {}),
  };
  write(home, next);
  return next;
}

/** Asks for a restart (and running). Returns the request id. */
export function requestRestart(home: string): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  write(home, { state: 'running', reason: 'restart', at: now, restart: { id, at: now } });
  return id;
}

/** Holds automatic starts for a while (an update is replacing the agent's files). */
export function pauseStarts(home: string, ms: number): void {
  const prev = readDesiredState(home);
  write(home, { ...prev, pauseUntil: new Date(Date.now() + ms).toISOString() });
}

export function resumeStarts(home: string): void {
  const prev = readDesiredState(home);
  delete prev.pauseUntil;
  write(home, prev);
}

export function startsPaused(s: DesiredState, now = Date.now()): boolean {
  return !!s.pauseUntil && Date.parse(s.pauseUntil) > now;
}
