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
 *
 * On disk, a "stop" that keeps chats (only the runtime stops; see `keepChats`) is written as
 * `state: "stopped-keep-chats"`, not `"stopped"`. Session hosts keep the code they were started
 * with, and hosts from before 3.18 end their chats when they read `state: "stopped"` (they don't
 * know `keepChats`): a keep-chats stop ended their running turns (26 Dec 2026). Every reader here
 * gets it back as `{ state: 'stopped', reason: 'user_stop', keepChats: true }` (readDesiredState),
 * so nothing in this version can mistake it for running. A runtime older than this encoding reads
 * an unknown state as `running` and would start the agent: before an older version is put back
 * (a rollback), it is rewritten in the older form (`forOlderRuntime`).
 */
export type DesiredRun = 'running' | 'stopped';
/** The on-disk state of a stop that keeps chats (see above). */
export const KEEP_CHATS_STATE = 'stopped-keep-chats';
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
    const raw = JSON.parse(readFileSync(desiredStateFile(home), 'utf8')) as Omit<
      Partial<DesiredState>,
      'state'
    > & { state?: string };
    if (raw.state === KEEP_CHATS_STATE)
      return { ...raw, state: 'stopped', reason: 'user_stop', keepChats: true } as DesiredState;
    if (raw.state === 'running' || raw.state === 'stopped') return raw as DesiredState;
  } catch {
    /* missing or unreadable */
  }
  return { state: 'running', at: new Date(0).toISOString() };
}

/** A stop that keeps chats (only a user stop does). */
export const keepsChats = (s: DesiredState): boolean =>
  s.state === 'stopped' && s.reason === 'user_stop' && s.keepChats === true;

/** What goes on disk: a keep-chats stop under its own state (see the top of this file). */
function encode(s: DesiredState, legacy = false): Record<string, unknown> {
  if (!keepsChats(s) || legacy) return { ...s };
  return { ...s, state: KEEP_CHATS_STATE };
}

function write(home: string, s: DesiredState, legacy = false): void {
  mkdirSync(home, { recursive: true });
  const file = desiredStateFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(encode(s, legacy), null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/** The state as written on disk (`stopped-keep-chats` included), or null when missing or unreadable. */
export function rawDesiredState(home: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(desiredStateFile(home), 'utf8')) as { state?: unknown };
    return typeof raw.state === 'string' ? raw.state : null;
  } catch {
    return null;
  }
}

/**
 * Before an older runtime is put back (a rollback): a keep-chats stop is rewritten as 3.18.x wrote
 * it (`stopped` + `keepChats`), which every runtime reads as stopped. A runtime from before this
 * encoding reads `stopped-keep-chats` as `running` and would start the agent against the user's
 * stop. The price: session hosts from before 3.18 (which only check `state === 'stopped'`) end
 * their chats; hosts from 3.18 on keep them. Returns whether it rewrote anything.
 *
 * Done before the installed package changes while such a stop is recorded: a rollback (unless the
 * version put back reads the new value), an update or reinstall (the version is only known once
 * installed, and an older runtime's supervisor may already act on it then). Also, an older
 * runtime's own update (pauseStarts) would read the new value as running and write it so.
 */
export function forOlderRuntime(home: string): boolean {
  if (rawDesiredState(home) !== KEEP_CHATS_STATE) return false;
  write(home, readDesiredState(home), true);
  return true;
}

/**
 * Whether the runtime installed in `pkgDir` reads `stopped-keep-chats` (its bundles carry the
 * value). Anything else, or a package that can't be read, counts as older.
 */
export function packageKnowsKeepChatsState(pkgDir: string): boolean {
  try {
    return ['cli.js', 'supervisor.js', 'guardian.js'].every((f) =>
      readFileSync(path.join(pkgDir, 'dist', f), 'utf8').includes(KEEP_CHATS_STATE),
    );
  } catch {
    return false;
  }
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
  write(home, { ...prev, pauseUntil: new Date(Date.now() + ms).toISOString() }, keptLegacy(home));
}

/** A keep-chats stop in the older form stays in it (a rollback put it so: see forOlderRuntime). */
const keptLegacy = (home: string) => rawDesiredState(home) === 'stopped';

export function resumeStarts(home: string): void {
  const prev = readDesiredState(home);
  delete prev.pauseUntil;
  write(home, prev, keptLegacy(home));
}

export function startsPaused(s: DesiredState, now = Date.now()): boolean {
  return !!s.pauseUntil && Date.parse(s.pauseUntil) > now;
}
