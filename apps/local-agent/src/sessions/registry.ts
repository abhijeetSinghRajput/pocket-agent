import {
  createEvent,
  DRAFT_TEXT_MAX,
  MAX_MESSAGE_TEXT,
  MAX_TEXT_FIELD,
  type AgentStatus,
  type ProviderId,
  type SessionCapabilities,
  type SessionMode,
  type ShellOwner,
} from '@pocket-agent/protocol';
import path from 'node:path';
import { durableId } from '../session-host/acks.js';

export interface SessionInfo {
  externalSessionId: string;
  provider: ProviderId;
  mode: SessionMode;
  projectPath: string;
  status: AgentStatus;
  capabilities: SessionCapabilities;
  metadata?: Record<string, string>;
}

export interface TrackedSession extends SessionInfo {
  projectName: string;
  /** How we learned about it. Hook data is authoritative over discovery. */
  sources: Set<'hooks' | 'discovery' | 'managed'>;
  pid?: number;
}

/** Any session event the registry emits (envelope carries sessionId = externalSessionId). */
export type SessionEventOut = ReturnType<typeof createEvent> & { sessionId?: string };

export function truncate(text: string, max = MAX_TEXT_FIELD): string {
  if (text.length <= max) return text;
  const marker = `… [${text.length - max + 20} more characters truncated]`;
  return text.slice(0, max - marker.length) + marker;
}

/** A chat message (the user's or a reply): cut only when far longer than any real one. */
export const truncateMessage = (text: string): string => truncate(text, MAX_MESSAGE_TEXT);

/** A reply being written: its text so far, what the app was last sent, and when. */
interface Draft {
  text: string;
  sent: string;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** How often a reply's draft is sent: a few times a second, less often once it is long. */
export function draftGap(length: number): number {
  return length > 16_000 ? 1000 : length > 4000 ? 400 : 150;
}

/**
 * The PC's view of live sessions. Every change becomes a protocol event for the outbox.
 * Guarantees the API hears `agent.session.started` before any other event of a session.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, TrackedSession>();
  /** Chat persistence still requires raw IDs to be unique on a device. Fail closed on collisions. */
  private readonly ambiguousShellSessions = new Set<string>();

  private readonly drafts = new Map<string, Draft>();

  /**
   * `emit` goes through the reliable outbox; `sendLive` (optional) sends straight away or not at all,
   * for reply drafts, which are only worth anything while they are new.
   */
  constructor(
    private readonly sink: (event: SessionEventOut) => void,
    private readonly sendLive?: (event: SessionEventOut) => void,
  ) {}

  /** The host line being handled (session hosts): events made meanwhile get durable ids. */
  private eventKey: string | null = null;
  private eventN = 0;
  /** Told of every event made under a key (to acknowledge host lines once the server has them). */
  onKeyedEvent?: (key: string, eventId: string) => void;

  /**
   * Runs `fn` with events getting ids derived from `key` (a host line, an approval), so handling
   * the same thing again after a restart makes the same ids and the server keeps one copy.
   */
  withEventKey<T>(key: string | null | undefined, fn: () => T): T {
    if (!key) return fn();
    const prev = this.eventKey;
    const prevN = this.eventN;
    this.eventKey = key;
    this.eventN = 0;
    try {
      return fn();
    } finally {
      this.eventKey = prev;
      this.eventN = prevN;
    }
  }

  /** The key being handled (null outside withEventKey). */
  get currentKey(): string | null {
    return this.eventKey;
  }

  private emit(event: SessionEventOut): void {
    if (this.eventKey) {
      const key = this.eventKey;
      const eventId = durableId(`${key}/${this.eventN++}`);
      this.sink({ ...event, eventId });
      this.onKeyedEvent?.(key, eventId);
      return;
    }
    this.sink(event);
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  get(id: string): TrackedSession | undefined {
    return this.sessions.get(id);
  }

  live(): TrackedSession[] {
    return [...this.sessions.values()];
  }

  ownsShell(owner: ShellOwner): boolean {
    return (
      !this.ambiguousShellSessions.has(owner.sessionId) &&
      this.sessions.get(owner.sessionId)?.provider === owner.providerId
    );
  }

  /** Announces a new session, or re-announces (upsert) when its description changed. */
  announce(info: SessionInfo, source: 'hooks' | 'discovery' | 'managed', extra: { pid?: number } = {}): void {
    const existing = this.sessions.get(info.externalSessionId);
    if (existing && existing.provider !== info.provider)
      this.ambiguousShellSessions.add(info.externalSessionId);
    const metadata = { ...existing?.metadata, ...info.metadata };
    const next: TrackedSession = {
      ...info,
      metadata,
      projectName: path.basename(info.projectPath.replace(/[\\/]+$/, '')) || info.projectPath,
      sources: new Set([...(existing?.sources ?? []), source]),
      pid: extra.pid ?? existing?.pid,
    };
    this.sessions.set(info.externalSessionId, next);
    const changed =
      !existing ||
      existing.status !== next.status ||
      existing.mode !== next.mode ||
      existing.projectPath !== next.projectPath ||
      JSON.stringify(existing.capabilities) !== JSON.stringify(next.capabilities) ||
      JSON.stringify(existing.metadata) !== JSON.stringify(next.metadata);
    if (!changed) return;
    this.emit(
      createEvent(
        'agent.session.started',
        {
          provider: next.provider,
          mode: next.mode,
          externalSessionId: next.externalSessionId,
          projectPath: truncate(next.projectPath, 1024),
          projectName: truncate(next.projectName, 200),
          status: next.status,
          capabilities: next.capabilities,
          ...(Object.keys(metadata).length ? { metadata } : {}),
        },
        { sessionId: next.externalSessionId },
      ),
    );
  }

  setStatus(id: string, status: AgentStatus, currentTask?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    // The turn stopped (or waits) with a reply never finished: the app drops what it showed of it.
    if (status !== 'Running' && status !== 'Starting') this.dropDraft(id);
    if (s.status === status && currentTask === undefined) return;
    s.status = status;
    this.emit(
      createEvent(
        'agent.session.updated',
        {
          externalSessionId: id,
          status,
          ...(currentTask !== undefined ? { currentTask: truncate(currentTask, 500) } : {}),
        },
        { sessionId: id },
      ),
    );
  }

  /** Changes a session's metadata (re-announced only when a value actually changed). */
  setMetadata(id: string, patch: Record<string, string>): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const { projectName: _name, sources, pid, ...info } = s;
    const source = sources.has('hooks') ? 'hooks' : sources.has('managed') ? 'managed' : 'discovery';
    this.announce({ ...info, metadata: { ...s.metadata, ...patch } }, source, pid ? { pid } : {});
  }

  /** Emits a session-scoped event (tool, permission, output, error). */
  event(id: string, eventType: string, payload: Record<string, unknown>): void {
    if (!this.sessions.has(id)) return;
    // The reply is final: it takes the draft's place in the app (no clear, so nothing blinks).
    if (eventType === 'agent.output' && payload['role'] === 'assistant') this.settleDraft(id);
    this.emit(createEvent(eventType, payload, { sessionId: id }));
  }

  /** The reply being written, as all its text so far: sent to the app a few times a second. */
  draft(id: string, text: string): void {
    if (!this.sendLive || !this.sessions.has(id)) return;
    let d = this.drafts.get(id);
    if (!d) this.drafts.set(id, (d = { text: '', sent: '', at: 0 }));
    d.text = text;
    if (d.timer) return; // already due: it sends the newest text
    const wait = Math.max(0, d.at + draftGap(text.length) - Date.now());
    d.timer = setTimeout(() => this.sendDraft(id), wait);
    d.timer.unref?.();
  }

  /** More words of the reply being written. */
  appendDraft(id: string, chunk: string): void {
    this.draft(id, (this.drafts.get(id)?.text ?? '') + chunk);
  }

  /** A new reply starts (the last one became final, or never had words). */
  resetDraft(id: string): void {
    const d = this.drafts.get(id);
    if (!d) return;
    clearTimeout(d.timer);
    d.timer = undefined;
    d.text = '';
  }

  private sendDraft(id: string): void {
    const d = this.drafts.get(id);
    if (!d) return;
    d.timer = undefined;
    const text = d.text.slice(0, DRAFT_TEXT_MAX);
    if (!text.trim() || text === d.sent) return;
    d.sent = text;
    d.at = Date.now();
    this.sendLive?.(createEvent('agent.output.draft', { text }, { sessionId: id }));
  }

  private settleDraft(id: string): void {
    const d = this.drafts.get(id);
    if (!d) return;
    clearTimeout(d.timer);
    this.drafts.delete(id);
  }

  /** Forgets the draft; if the app was shown some of it, tells it to drop that. */
  private dropDraft(id: string): void {
    const d = this.drafts.get(id);
    if (!d) return;
    this.settleDraft(id);
    if (d.sent) this.sendLive?.(createEvent('agent.output.draft', { text: '' }, { sessionId: id }));
  }

  end(id: string, reason: string): void {
    this.dropDraft(id);
    if (!this.sessions.delete(id)) return;
    this.emit(
      createEvent(
        'agent.session.ended',
        { externalSessionId: id, reason: truncate(reason, 200) },
        { sessionId: id },
      ),
    );
  }

  /** State for the post-connect snapshot. */
  snapshot() {
    return createEvent('agent.sessions.snapshot', {
      sessions: this.live()
        .slice(0, 500)
        .map((s) => ({ externalSessionId: s.externalSessionId, status: s.status })),
    });
  }
}
