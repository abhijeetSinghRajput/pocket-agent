import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * What survives a restart of the agent about commands from the phone, besides
 * inflight-commands.json (messages received but not yet handed to an agent):
 *
 * - ExecutingCommands: commands an agent started on ("Executing") whose outcome isn't known yet.
 *   If the agent process goes away (crash, restart, update) while one runs, the next run reports
 *   it as interrupted, and never runs it again: whatever it did is uncertain.
 * - SeenCommands: every command id a run took, for a week, so a command the server re-sends after
 *   a restart (its acknowledgement was lost with the old process) is never executed twice.
 */

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), 'utf8');
    renameSync(tmp, file);
  } catch {
    // Best effort: losing this only loses the "interrupted" note or the duplicate guard.
  }
}

export interface ExecutingEntry {
  commandId: string;
  sessionId?: string;
  at: string;
}

export class ExecutingCommands {
  private readonly file: string;
  private entries: Record<string, ExecutingEntry>;

  constructor(home: string) {
    this.file = path.join(home, 'executing-commands.json');
    this.entries = readJson<Record<string, ExecutingEntry>>(this.file, {});
  }

  start(commandId: string, sessionId?: string): void {
    this.entries[commandId] = {
      commandId,
      ...(sessionId ? { sessionId } : {}),
      at: new Date().toISOString(),
    };
    writeJson(this.file, this.entries);
  }

  finish(commandId: string): void {
    if (!(commandId in this.entries)) return;
    delete this.entries[commandId];
    writeJson(this.file, this.entries);
  }

  has(commandId: string): boolean {
    return commandId in this.entries;
  }

  /** The commands still running, by chat (to pick up chats that outlived the last runtime). */
  bySession(): Map<string, string> {
    const out = new Map<string, string>();
    for (const e of Object.values(this.entries)) if (e.sessionId) out.set(e.sessionId, e.commandId);
    return out;
  }

  /** What the last run left running (oldest first); the list is emptied. */
  takeLeftovers(): ExecutingEntry[] {
    const left = Object.values(this.entries).sort((a, b) => a.at.localeCompare(b.at));
    this.entries = {};
    writeJson(this.file, this.entries);
    return left;
  }
}

const WEEK = 7 * 24 * 60 * 60_000;

export class SeenCommands {
  private readonly file: string;
  private readonly entries: Map<string, number>;
  /** Ids taken by earlier runs of the agent (not this one). */
  private readonly before: Set<string>;

  constructor(
    home: string,
    private readonly max = 2000,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(home, 'seen-commands.json');
    const cutoff = this.now() - WEEK;
    const raw = readJson<Array<[string, number]>>(this.file, []);
    this.entries = new Map(Array.isArray(raw) ? raw.filter(([, t]) => t > cutoff) : []);
    this.before = new Set(this.entries.keys());
  }

  takenBefore(commandId: string): boolean {
    return this.before.has(commandId);
  }

  add(commandId: string): void {
    this.entries.set(commandId, this.now());
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    writeJson(this.file, [...this.entries]);
  }
}
