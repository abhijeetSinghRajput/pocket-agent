import { randomUUID } from 'node:crypto';
import { GRANT_TTL_MS, isCounted } from './grant-groups.js';

/**
 * Chat approvals (docs/mcp-chat-grants-plan.md §3.2): "allowed for this chat" decisions, kept in
 * this process's memory only. A grant belongs to one chat (the bridge's random session reference,
 * never anything the agent sends), one agent, one account and one group. It ends when the chat
 * ends, after an hour, when its count is used up (trash), or when revoked; a restart forgets all.
 */

export interface GrantKey {
  /** The chat's bridge reference (SessionRefs). */
  ref: string;
  agent: string;
  /** The account: connectionId (Milestone 7), else the integration id. */
  connection: string;
  /** read | organise | drafts | trash | tool:<name> */
  group: string;
}

export interface GrantInfo extends GrantKey {
  id: string;
  integrationId: string;
  /** "Gmail · Work" */
  name: string;
  createdAt: number;
  expiresAt: number;
  /** Counted grants (trash): calls still covered. */
  remaining?: number;
  /** Calls run under it. */
  used: number;
}

interface Grant extends GrantInfo {
  reported: number;
  lastReport: number;
  timer?: NodeJS.Timeout;
}

export type EndReason = 'expired' | 'used up' | 'revoked' | 'chat ended';

export interface ChatGrantsOptions {
  now?: () => number;
  ttlMs?: number;
  /** Progress lines at most this often per grant. */
  reportEveryMs?: number;
  /** A line for the chat (agent.output, role system). */
  report?: (ref: string, agent: string, text: string) => void;
  /** The chat's live grants changed (added, ended, progress): what the phone shows (G2). */
  onChange?: (ref: string, agent: string, grants: GrantInfo[]) => void;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

const sameKey = (a: GrantKey, b: GrantKey) =>
  a.ref === b.ref && a.agent === b.agent && a.connection === b.connection && a.group === b.group;

function label(g: GrantKey): string {
  return g.group.startsWith('tool:') ? g.group.slice(5).replace(/[_-]+/g, ' ') : g.group;
}

export class ChatGrants {
  private grants: Grant[] = [];
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly reportEveryMs: number;

  constructor(private readonly opts: ChatGrantsOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? GRANT_TTL_MS;
    this.reportEveryMs = opts.reportEveryMs ?? 30_000;
  }

  /**
   * The user allowed this group for the chat. A new approval for a key that already has one
   * replaces it (new hour; for trash, the new count).
   */
  add(key: GrantKey, info: { integrationId: string; name: string; count?: number }): GrantInfo {
    this.sweep();
    const old = this.grants.find((g) => sameKey(g, key));
    if (old) this.drop(old);
    const now = this.now();
    const g: Grant = {
      ...key,
      id: randomUUID(),
      integrationId: info.integrationId,
      name: info.name,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      ...(isCounted(key.group) ? { remaining: Math.max(0, info.count ?? 0) } : {}),
      used: old?.used ?? 0,
      reported: old?.used ?? 0,
      lastReport: now,
    };
    this.grants.push(g);
    this.changed(g);
    this.opts.log?.(
      'info',
      `mcp ${g.integrationId}: chat approval "${g.group}" for ${g.agent}${g.remaining !== undefined ? ` (${g.remaining})` : ''}`,
    );
    return this.info(g);
  }

  /** Whether a live grant covers one more call; if so the call is counted against it. */
  use(key: GrantKey): GrantInfo | null {
    this.sweep();
    const g = this.grants.find((x) => sameKey(x, key));
    if (!g) return null;
    if (g.remaining !== undefined) {
      if (g.remaining <= 0) return null;
      g.remaining -= 1;
    }
    g.used += 1;
    this.progress(g);
    const out = this.info(g);
    if (g.remaining === 0) this.end(g, 'used up');
    return out;
  }

  /** Live grants (for `pocket-agent mcp grants`). */
  list(): GrantInfo[] {
    this.sweep();
    return this.grants.map((g) => this.info(g));
  }

  /** Ends one grant (by id) or all of them. Returns how many ended. */
  revoke(id?: string): number {
    return this.revokeWhere((g) => id === undefined || g.id === id);
  }

  /** Ends the grants that match (the phone's Revoke: a chat's, or one of them). */
  revokeWhere(match: (g: GrantInfo) => boolean): number {
    this.sweep();
    const hit = this.grants.filter((g) => match(this.info(g)));
    for (const g of hit) this.end(g, 'revoked');
    return hit.length;
  }

  /** A chat's live grants. */
  forRef(ref: string): GrantInfo[] {
    return this.grants.filter((g) => g.ref === ref).map((g) => this.info(g));
  }

  /** The chat ended: its grants go, without a line (nobody reads that chat any more). */
  releaseRef(ref: string): void {
    for (const g of this.grants.filter((x) => x.ref === ref)) {
      this.drop(g);
      this.opts.log?.(
        'info',
        `mcp ${g.integrationId}: chat approval "${g.group}" ended (chat ended, ${g.used} used)`,
      );
    }
  }

  /** Stops the progress timers (shutdown). */
  close(): void {
    for (const g of this.grants) if (g.timer) clearTimeout(g.timer);
    this.grants = [];
  }

  private info(g: Grant): GrantInfo {
    const { reported: _r, lastReport: _l, timer: _t, ...rest } = g;
    return { ...rest };
  }

  private sweep(): void {
    const now = this.now();
    for (const g of this.grants.filter((x) => x.expiresAt <= now)) this.end(g, 'expired');
  }

  private drop(g: Grant): void {
    if (g.timer) clearTimeout(g.timer);
    this.grants = this.grants.filter((x) => x !== g);
  }

  private changed(g: Pick<GrantKey, 'ref' | 'agent'>): void {
    this.opts.onChange?.(g.ref, g.agent, this.forRef(g.ref));
  }

  private end(g: Grant, why: EndReason): void {
    this.drop(g);
    this.changed(g);
    this.opts.log?.(
      'info',
      `mcp ${g.integrationId}: chat approval "${g.group}" ended (${why}, ${g.used} used)`,
    );
    const next = why === 'used up' ? 'More of these will ask again.' : 'Further actions ask again.';
    this.opts.report?.(
      g.ref,
      g.agent,
      `${g.name} · ${label(g)}: chat approval ${why === 'used up' ? 'used up' : why === 'revoked' ? 'revoked' : 'ended (1 hour)'} after ${g.used} done. ${next}`,
    );
  }

  /** At most one line per reportEveryMs; a trailing line makes sure the last count is shown. */
  private progress(g: Grant): void {
    if (!this.opts.report) return;
    const now = this.now();
    if (now - g.lastReport >= this.reportEveryMs) {
      this.flush(g);
      return;
    }
    if (g.timer) return;
    g.timer = setTimeout(
      () => {
        g.timer = undefined;
        if (this.grants.includes(g)) this.flush(g);
      },
      Math.max(0, this.reportEveryMs - (now - g.lastReport)),
    );
    g.timer.unref?.();
  }

  private flush(g: Grant): void {
    if (g.used === g.reported) return;
    g.reported = g.used;
    g.lastReport = this.now();
    const left = Math.max(0, Math.round((g.expiresAt - g.lastReport) / 60_000));
    const count = g.remaining !== undefined ? `, ${g.remaining} more allowed` : '';
    this.changed(g);
    this.opts.report?.(
      g.ref,
      g.agent,
      `${g.name} · ${label(g)}: ${g.used} done in this chat${count} (approval ends in ${left} min).`,
    );
  }
}
