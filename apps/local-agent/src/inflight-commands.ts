import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CommandExecute as CommandExecuteSchema } from '@pocket-agent/protocol';
import type { z } from 'zod';

type CommandExecute = z.infer<typeof CommandExecuteSchema>;

/**
 * Messages from the phone that this PC has received but not yet handed to the agent (phone test 2026-12-18: a
 * message sent while Pocket Agent restarted for an update was marked delivered, then lost with the old process,
 * and the cloud never sent it again).
 *
 * A chat message is written here when it arrives and removed once it has an outcome (the agent took it, or it
 * failed or expired). Whatever is left after a restart is handled again, once the PC is back online: the chat it
 * belongs to wakes up with it, like with any next message. The command id keeps it from running twice.
 */
export class InflightCommands {
  private readonly file: string;
  private entries: Record<string, CommandExecute>;

  constructor(home: string) {
    this.file = path.join(home, 'inflight-commands.json');
    this.entries = this.read();
  }

  private read(): Record<string, CommandExecute> {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      const out: Record<string, CommandExecute> = {};
      for (const [id, v] of Object.entries(raw)) {
        const parsed = CommandExecuteSchema.safeParse(v);
        if (parsed.success) out[id] = parsed.data;
      }
      return out;
    } catch {
      return {};
    }
  }

  private write(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries), 'utf8');
      renameSync(tmp, this.file);
    } catch {
      // Best effort: losing this list only loses the replay, never a message that already reached the agent.
    }
  }

  /** A chat message arrived (before it is acknowledged as delivered). */
  add(msg: CommandExecute): void {
    if (msg.payload.commandType !== 'instruction') return;
    this.entries[msg.payload.commandId] = msg;
    this.write();
  }

  /** The command has an outcome: it no longer needs a replay. */
  settle(commandId: string, status: string): void {
    if (!(commandId in this.entries)) return;
    if (status === 'Delivered' || status === 'Accepted') return;
    delete this.entries[commandId];
    this.write();
  }

  /** Ids waiting (from this run or one before). */
  ids(): string[] {
    return Object.keys(this.entries);
  }

  /** The chat a waiting message belongs to. */
  sessionOf(commandId: string): string | undefined {
    return this.entries[commandId]?.sessionId ?? undefined;
  }

  /** What a previous run left behind, oldest first; the list is emptied (each is added again as it is handled). */
  takeLeftovers(): CommandExecute[] {
    const left = Object.values(this.entries).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    this.entries = {};
    this.write();
    return left;
  }
}
