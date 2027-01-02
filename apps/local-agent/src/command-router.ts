import { findConversation } from './providers/claude-code/conversation.js';
import type { BackendToAgent, ProviderId, TurnEffort, TurnMode } from '@pocket-agent/protocol';
import { filesNote, type AttachmentClient, type LocalFile } from './attachments.js';
import { allowedFolder } from './folder-access.js';
import type { Policy } from './policy.js';
import type { CommandAck } from './providers/claude-code/instructions.js';
import type { ObservedInstructions } from './providers/claude-code/instructions.js';
import type { ManagedSessions } from './providers/claude-code/managed.js';
import type { IdleWake } from './providers/claude-code/wake.js';
import type { ManagedRuntime, OtherRuntimes } from './providers/types.js';
import type { Handover, HandedOver } from './sessions/handover.js';
import type { SessionRegistry } from './sessions/registry.js';

type CommandExecute = Extract<BackendToAgent, { eventType: 'command.execute' }>;

/**
 * An instruction that reached this PC waits in its session's queue until Claude is free, however
 * long the current task takes: the user expects it to run next, not to be dropped after a timeout.
 * (It still never runs if the session ends first; that is reported as failed.)
 */
const QUEUED_UNTIL_RUN = Number.POSITIVE_INFINITY;
export type FullAck = (
  commandId: string,
  status: 'Delivered' | Parameters<CommandAck>[1],
  extra?: Parameters<CommandAck>[2],
) => void;

const MAX_REMEMBERED = 5_000;

/** Files of a message could not be fetched (the command was already failed). */
class FilesFailed extends Error {}

/**
 * Executes commands from the backend, after the PC's own checks. The PC is the last line of
 * defence: even a compromised backend can only do what the local policy allows.
 */
export class CommandRouter {
  private readonly seen = new Set<string>();

  constructor(
    private readonly deps: {
      registry: SessionRegistry;
      managed: ManagedSessions;
      /** The coding agents besides Claude Code this PC runs chats with (by provider). */
      others?: OtherRuntimes;
      /** An ended session's conversation on this PC, with its folder (tests replace it). */
      findConversation?: (sessionId: string) => Promise<{ cwd: string } | null>;
      observed: ObservedInstructions;
      wake?: IdleWake;
      /** The mode picked for a session running in the editor, applied with its next remote Allow. */
      wantMode?: (sessionId: string, mode: TurnMode) => void;
      /** Models Claude Code offers on this PC ([] = unknown: any well-formed id is passed on). */
      models?: () => Array<{ id: string }>;
      /** Downloads the files sent with a message. */
      attachments?: Pick<AttachmentClient, 'download'>;
      /** Ends a process (tests inject this). */
      kill?: (pid: number) => void;
      policy: () => Policy;
      ack: FullAck;
      log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
      now?: () => number;
      /**
       * Commands earlier runs of this PC agent took (persisted). 'leftover': it is being handled
       * again on purpose (an undelivered message, or an interrupted turn); 'seen': it was taken
       * and its outcome is unknown, so it must never run a second time.
       */
      takenBefore?: (commandId: string) => 'leftover' | 'seen' | null;
      /** Remembers a command id across restarts. */
      remember?: (commandId: string) => void;
      /** Chats the last run of this PC agent left behind, waiting for their next message. */
      handover?: Pick<Handover, 'dormantChat' | 'take'>;
      /** Ends a chat's MCP chat approvals (one, or all); how many ended. */
      revokeGrants?: (sessionId: string, grantId?: string) => number;
      /** Installs a coding agent (its installer, then its detection): null error when it's there. */
      install?: (provider: ProviderId) => Promise<{ ok: true } | { ok: false; error: string }>;
    },
  ) {}

  /**
   * A command for a chat the last run left behind (the PC agent restarted): its next message
   * continues the same conversation; a stop ends it; nothing else is running to interrupt.
   */
  private async wakeDormant(
    msg: CommandExecute,
    chat: HandedOver,
    model: string | undefined,
    turn: { permissionMode?: TurnMode; effort?: TurnEffort },
    fail: (error: string) => void,
  ): Promise<void> {
    const p = msg.payload;
    const sid = msg.sessionId!;
    const { ack } = this.deps;
    switch (p.commandType) {
      case 'instruction': {
        const runtime = chat.provider === 'claude-code' ? this.deps.managed : this.other(chat.provider);
        if (!runtime) return fail('provider_not_available');
        let files: LocalFile[] = [];
        if (p.attachments?.length) {
          if (!this.deps.attachments) return fail('attachments_not_supported');
          try {
            files = await this.deps.attachments.download(p.commandId, p.attachments);
          } catch (err) {
            this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
            return fail('attachment_download_failed');
          }
        }
        this.deps.handover!.take(sid);
        const id = await runtime.start({
          projectPath: chat.projectPath,
          prompt: p.text,
          commandId: p.commandId,
          resumeSessionId: sid,
          ...(model ? { model } : {}),
          ...turn,
          ...(files.length ? { files } : {}),
        });
        return ack(p.commandId, 'Executing', { externalSessionId: id });
      }
      case 'interrupt':
      case 'session.configure':
        // Nothing runs until the next message (which takes its own model and mode).
        return ack(p.commandId, 'Completed');
      case 'session.stop':
        this.deps.handover!.take(sid);
        this.deps.registry.end(sid, 'stopped');
        return ack(p.commandId, 'Completed');
      default:
        return fail('not_supported');
    }
  }

  /**
   * The files sent with a message, downloaded ({} when none). On failure the command is failed and
   * this throws FilesFailed (caught by execute()).
   */
  private async filesOf(
    p: { commandId: string; attachments?: Parameters<AttachmentClient['download']>[1] },
    fail: (error: string) => void,
  ): Promise<{ files?: LocalFile[] }> {
    if (!p.attachments?.length) return {};
    if (!this.deps.attachments) {
      fail('attachments_not_supported');
      throw new FilesFailed();
    }
    try {
      const files = await this.deps.attachments.download(p.commandId, p.attachments);
      return files.length ? { files } : {};
    } catch (err) {
      this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
      fail('attachment_download_failed');
      throw new FilesFailed();
    }
  }

  /**
   * The runtime of a provider other than Claude Code, or null when this PC hasn't got it (a
   * command for it fails instead of ever reaching Claude). undefined: Claude Code itself.
   */
  private other(provider: ProviderId): ManagedRuntime | null | undefined {
    if (provider === 'claude-code') return undefined;
    return this.deps.others?.[provider] ?? null;
  }

  /** `replay`: a message an earlier run received but never handed to an agent (safe to run now). */
  async handle(msg: CommandExecute, opts: { replay?: boolean } = {}): Promise<void> {
    const p = msg.payload;
    const { ack } = this.deps;
    // Re-sent after a reconnect, or duplicated: execute at most once.
    if (this.seen.has(p.commandId)) return;
    if (!opts.replay) {
      const before = this.deps.takenBefore?.(p.commandId) ?? null;
      if (before === 'leftover') return; // handled by the restart replay / interruption report
      if (before === 'seen') {
        // An earlier run took it and its acknowledgement was lost with that process: whether it
        // ran is unknown, so it is not run again.
        this.seen.add(p.commandId);
        return ack(p.commandId, 'Failed', { error: 'outcome_unknown_after_restart' });
      }
    }
    this.seen.add(p.commandId);
    this.deps.remember?.(p.commandId);
    if (this.seen.size > MAX_REMEMBERED) this.seen.delete(this.seen.values().next().value!);

    ack(p.commandId, 'Delivered');
    const expiresAt = Date.parse(p.expiresAt);
    if (expiresAt <= (this.deps.now ?? Date.now)()) return ack(p.commandId, 'Expired');

    const fail = (error: string) => ack(p.commandId, 'Failed', { error });
    // Installing an agent touches no session: the PC's own installer adapter does it.
    if (p.commandType === 'agent.install') {
      if (!this.deps.install) return fail('not_supported');
      ack(p.commandId, 'Executing');
      try {
        const r = await this.deps.install(p.provider);
        return r.ok ? ack(p.commandId, 'Completed') : fail(r.error);
      } catch (err) {
        return fail(`install_failed: ${(err as Error).message}`.slice(0, 300));
      }
    }
    // Chat approvals live in this PC's MCP gateway, whichever agent runs the chat (and a restart
    // forgot them all). Only takes access away: done whether or not anything was left.
    if (p.commandType === 'grants.revoke') {
      if (!msg.sessionId) return fail('session_not_found');
      const n = this.deps.revokeGrants?.(msg.sessionId, p.grantId) ?? 0;
      this.deps.log?.('info', `chat approvals of ${msg.sessionId}: ${n} revoked from the phone`);
      return ack(p.commandId, 'Completed');
    }
    try {
      // Only models this PC's Claude Code lists itself.
      const model = 'model' in p ? p.model : undefined;
      // Mode and effort for turns Pocket Agent runs (a turn in the editor keeps its own).
      const turn = {
        ...('permissionMode' in p && p.permissionMode ? { permissionMode: p.permissionMode } : {}),
        ...('effort' in p && p.effort ? { effort: p.effort } : {}),
      };
      // A session-scoped command goes to the agent that runs the session.
      const running = msg.sessionId ? this.deps.registry.get(msg.sessionId) : undefined;
      const provider: ProviderId =
        p.commandType === 'session.start'
          ? (p.provider ?? 'claude-code')
          : (running?.provider ?? 'claude-code');
      const other = this.other(provider);
      if (other === null) return fail('provider_not_available');
      // A chat the last run left behind wakes up with its next message. One that is running here
      // again (its agent kept going in a session host) is not dormant: its messages go to it.
      const live =
        !!msg.sessionId &&
        (provider === 'claude-code'
          ? this.deps.managed.isManaged(msg.sessionId)
          : !!other?.isManaged(msg.sessionId));
      if (live) this.deps.handover?.take(msg.sessionId!);
      const dormant =
        !live && p.commandType !== 'session.start' && msg.sessionId
          ? this.deps.handover?.dormantChat(msg.sessionId)
          : undefined;
      if (dormant) return await this.wakeDormant(msg, dormant, model, turn, fail);
      // Claude's models are checked here; another agent checks its own.
      const known = other ? [] : (this.deps.models?.() ?? []);
      if (model && known.length && !known.some((m) => m.id === model)) return fail('model_not_available');
      if (other) return await this.forOther(other, msg, model, turn, fail);
      switch (p.commandType) {
        case 'session.start': {
          // Continue an ended session: any one whose conversation is still on this PC and that isn't
          // running right now. It runs in the folder the conversation recorded (the PC owner already
          // ran it there), so the project list, which is for starting new chats, doesn't apply.
          const resume = p.resume ? msg.sessionId : undefined;
          if (p.resume && !resume) return fail('session_not_found');
          // Still running here (the server thought it ended: its "busy" is stale, incident 27 Dec
          // 2026): the message goes to the running chat, queued and run once, and the chat is
          // announced again. Nothing is started a second time.
          if (resume && this.deps.managed.isOwned(resume)) {
            const delivered = await this.deps.managed.deliverToLive(resume, p.text, {
              commandId: p.commandId,
              expiresAt: QUEUED_UNTIL_RUN,
              ...(model ? { model } : {}),
              ...turn,
              ...(await this.filesOf(p, fail)),
            });
            if (delivered) return;
            return fail('session_running');
          }
          if (resume && this.deps.registry.get(resume)) return fail('session_running');
          let projectPath: string;
          if (resume) {
            const saved = await (this.deps.findConversation ?? findConversation)(resume);
            if (!saved) return fail('conversation_not_found');
            projectPath = saved.cwd;
          } else {
            const allowed = await allowedFolder(this.deps.policy(), p.projectPath);
            if (!allowed) return fail('project_not_allowed');
            projectPath = allowed.path;
          }
          // Files sent with the first message are fetched first: Claude gets all of it or nothing.
          let startFiles: LocalFile[] = [];
          if (p.attachments?.length) {
            if (!this.deps.attachments) return fail('attachments_not_supported');
            try {
              startFiles = await this.deps.attachments.download(p.commandId, p.attachments);
            } catch (err) {
              this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
              return fail('attachment_download_failed');
            }
          }
          const id = await this.deps.managed.start({
            projectPath,
            prompt: p.text,
            commandId: p.commandId,
            ...(startFiles.length ? { files: startFiles } : {}),
            ...(resume ? { resumeSessionId: resume } : {}),
            ...(model ? { model } : {}),
            ...turn,
          });
          return ack(p.commandId, 'Executing', { externalSessionId: id });
        }

        case 'instruction': {
          const sid = msg.sessionId;
          if (sid && !this.deps.registry.get(sid) && this.deps.managed.isOwned(sid)) {
            // Running here but missing from the live sessions (it must not be): delivered, and
            // the chat announced again, instead of "not found".
            const delivered = await this.deps.managed.deliverToLive(sid, p.text, {
              commandId: p.commandId,
              expiresAt: QUEUED_UNTIL_RUN,
              ...(model ? { model } : {}),
              ...turn,
              ...(await this.filesOf(p, fail)),
            });
            return delivered ? undefined : fail('session_not_found');
          }
          const s = sid ? this.deps.registry.get(sid) : undefined;
          if (!sid || !s) return fail('session_not_found');
          const allowed = s.mode === 'managed' || this.deps.policy().observedInstructions;
          // Files sent with the message are fetched first: Claude gets all of it or nothing.
          let files: LocalFile[] = [];
          if (allowed && p.attachments?.length) {
            if (!this.deps.attachments) return fail('attachments_not_supported');
            try {
              files = await this.deps.attachments.download(p.commandId, p.attachments);
            } catch (err) {
              this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
              return fail('attachment_download_failed');
            }
          }
          const withFiles = files.length ? { files } : {};
          if (s.mode === 'managed') {
            return void (
              this.deps.managed.send(sid, p.text, {
                commandId: p.commandId,
                expiresAt: QUEUED_UNTIL_RUN,
                ...(model ? { model } : {}),
                ...turn,
                ...withFiles,
              }) || fail('session_not_found')
            );
          }
          if (!this.deps.policy().observedInstructions) return fail('instructions_disabled_on_pc');
          if (!s.sources.has('hooks')) return fail('hooks_not_connected');
          const item = { commandId: p.commandId, text: p.text, expiresAt: QUEUED_UNTIL_RUN };
          // Idle (or already woken): run it now instead of waiting for the next turn on the PC. A turn
          // that ended badly (Failed, Completed, Stopped) is idle too: queued for the next Stop, the
          // message would wait for a turn that never comes.
          const wake = this.deps.wake;
          const busy =
            s.status === 'Running' || s.status === 'WaitingForPermission' || s.status === 'Starting';
          if (wake && (wake.isRunning(sid) || !busy)) {
            return wake.run(sid, s.projectPath, {
              ...item,
              ...(model ? { model } : {}),
              ...turn,
              ...withFiles,
            });
          }
          // Delivered into the editor's own turn: its model can't be changed from here, and the mode
          // picked with it reaches Claude Code with the next request allowed from Pocket Agent.
          if (turn.permissionMode) this.deps.wantMode?.(sid, turn.permissionMode);
          // A hook can only carry text, so Claude is told where the files were saved.
          this.deps.observed.enqueue(sid, {
            ...item,
            ...(files.length ? { deliver: p.text + filesNote(files) } : {}),
          });
          return;
        }

        case 'session.configure': {
          // A session this PC runs for Pocket Agent, or an editor session a message from the app
          // woke (its process is ours). A turn running in the editor keeps the editor's settings.
          const sid = msg.sessionId;
          if (!sid) return fail('not_a_managed_session');
          const change = {
            ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
            ...(p.model ? { model: p.model } : {}),
          };
          const managed = this.deps.managed.isManaged(sid);
          if (!managed && !this.deps.wake?.isRunning(sid)) return fail('not_a_managed_session');
          try {
            const ok = managed
              ? await this.deps.managed.configure(sid, change)
              : await this.deps.wake!.configure(sid, change);
            return ok ? ack(p.commandId, 'Completed') : fail('session_not_found');
          } catch (err) {
            this.deps.log?.('warn', `configure ${sid}: ${(err as Error).message}`);
            return fail('configure_failed');
          }
        }

        case 'interrupt':
        case 'session.stop': {
          const sid = msg.sessionId;
          if (!sid) return fail('session_not_found');
          if (this.deps.managed.isManaged(sid)) {
            const ok =
              p.commandType === 'interrupt'
                ? await this.deps.managed.interrupt(sid)
                : await this.deps.managed.stop(sid);
            return ok ? ack(p.commandId, 'Completed') : fail('session_not_found');
          }
          // A session the user started: only with the PC owner's opt-in.
          const s = this.deps.registry.get(sid);
          if (!s) return fail('session_not_found');
          if (!this.deps.policy().observedInstructions) return fail('instructions_disabled_on_pc');
          const woken = this.deps.wake?.interrupt(sid) ?? false; // a turn we run: stops at once

          if (p.commandType === 'interrupt') {
            if (woken) return ack(p.commandId, 'Completed');
            if (!s.sources.has('hooks')) return fail('hooks_not_connected');
            // Idle: nothing to stop. Working: Claude stops at its next step (the next tool hook).
            if (s.status !== 'Running' && s.status !== 'WaitingForPermission')
              return ack(p.commandId, 'Completed');
            return this.deps.observed.requestStop(sid, p.commandId, expiresAt);
          }

          // End the session: close its Claude Code process on this PC. The conversation stays on
          // disk and can be resumed in the editor.
          if (s.pid === undefined) return fail('process_not_found');
          try {
            (this.deps.kill ?? ((pid) => process.kill(pid)))(s.pid);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; // already gone is fine
          }
          this.deps.observed.onSessionEnd(sid);
          this.deps.registry.end(sid, 'stopped_remotely');
          return ack(p.commandId, 'Completed');
        }
      }
    } catch (err) {
      if (err instanceof FilesFailed) return; // already reported failed
      this.deps.log?.('error', `command ${p.commandType} failed: ${(err as Error).message}`);
      fail((err as Error).message.slice(0, 300));
    }
  }

  /** A command for a chat another agent runs here (only chats started from Pocket Agent). */
  private async forOther(
    runtime: ManagedRuntime,
    msg: CommandExecute,
    model: string | undefined,
    turn: { permissionMode?: TurnMode; effort?: TurnEffort },
    fail: (error: string) => void,
  ): Promise<void> {
    const p = msg.payload;
    const { ack } = this.deps;
    const sid = msg.sessionId;
    switch (p.commandType) {
      case 'session.start': {
        // Continue an ended chat: like Claude's, in the folder its conversation ran in (the agent
        // keeps it with the conversation); the project list is for new chats.
        const resume = p.resume ? sid : undefined;
        if (p.resume && !resume) return fail('session_not_found');
        if (resume && runtime.isManaged(resume)) {
          // Still running here: a stale "busy" on the server. Delivered to the running chat.
          const files = await this.filesOf(p, fail);
          this.deps.registry.reannounce(resume);
          const sent = runtime.send(resume, p.text, {
            commandId: p.commandId,
            expiresAt: QUEUED_UNTIL_RUN,
            ...(model ? { model } : {}),
            ...turn,
            ...files,
          });
          return sent ? undefined : fail('session_running');
        }
        if (resume && this.deps.registry.get(resume)) return fail('session_running');
        const allowed = resume
          ? { path: p.projectPath }
          : await allowedFolder(this.deps.policy(), p.projectPath);
        if (!allowed) return fail('project_not_allowed');
        let files: LocalFile[] = [];
        if (p.attachments?.length) {
          if (!this.deps.attachments) return fail('attachments_not_supported');
          try {
            files = await this.deps.attachments.download(p.commandId, p.attachments);
          } catch (err) {
            this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
            return fail('attachment_download_failed');
          }
        }
        const id = await runtime.start({
          projectPath: allowed.path,
          prompt: p.text,
          commandId: p.commandId,
          ...(resume ? { resumeSessionId: resume } : {}),
          ...(files.length ? { files } : {}),
          ...(model ? { model } : {}),
          ...turn,
        });
        return ack(p.commandId, 'Executing', { externalSessionId: id });
      }
      case 'instruction': {
        if (!sid || !runtime.isManaged(sid)) return fail('session_not_found');
        let files: LocalFile[] = [];
        if (p.attachments?.length) {
          if (!this.deps.attachments) return fail('attachments_not_supported');
          try {
            files = await this.deps.attachments.download(p.commandId, p.attachments);
          } catch (err) {
            this.deps.log?.('warn', `attachments of ${p.commandId}: ${(err as Error).message}`);
            return fail('attachment_download_failed');
          }
        }
        const sent = runtime.send(sid, p.text, {
          commandId: p.commandId,
          expiresAt: QUEUED_UNTIL_RUN,
          ...(model ? { model } : {}),
          ...turn,
          ...(files.length ? { files } : {}),
        });
        return sent ? undefined : fail('session_not_found');
      }
      case 'session.configure': {
        if (!sid || !runtime.isManaged(sid)) return fail('not_a_managed_session');
        const change = {
          ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
          ...(p.model ? { model: p.model } : {}),
        };
        try {
          return (await runtime.configure(sid, change))
            ? ack(p.commandId, 'Completed')
            : fail('session_not_found');
        } catch (err) {
          this.deps.log?.('warn', `configure ${sid}: ${(err as Error).message}`);
          return fail('configure_failed');
        }
      }
      case 'interrupt':
      case 'session.stop': {
        if (!sid || !runtime.isManaged(sid)) return fail('session_not_found');
        const ok = p.commandType === 'interrupt' ? await runtime.interrupt(sid) : await runtime.stop(sid);
        return ok ? ack(p.commandId, 'Completed') : fail('session_not_found');
      }
    }
  }
}
