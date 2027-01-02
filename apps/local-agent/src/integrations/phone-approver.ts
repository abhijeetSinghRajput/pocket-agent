import { randomBytes, randomUUID } from 'node:crypto';
import { APPROVAL_WAIT_MS, type ProviderId } from '@pocket-agent/protocol';
import type { ApprovalBroker } from '../approvals.js';
import { ALLOW_ONCE, type ApprovalRequest, type Approver } from './gateway.js';
import { onceChoice } from './policy.js';
import { buildPreview } from './preview.js';

/**
 * Integration approvals decided on the phone, through Pocket Agent's existing approval path: the
 * PC reports `agent.permission.requested` on the chat that made the call, the API opens the
 * approval and sends the push (Allow / Deny), and the decision comes back to the ApprovalBroker.
 *
 * Fail closed: unknown chat, remote approval off, nobody deciding in 10 minutes, the agent giving
 * up, or the chat ending all mean "not allowed". An answer that arrives after that finds nothing
 * waiting (reported "stale"), so a cancelled or expired approval can never run anything later.
 */

/**
 * Which chat a bridge belongs to. Each chat's bridges get a random reference when the chat
 * starts; the provider binds it to its session id once the agent reports one.
 */
export class SessionRefs {
  private readonly refs = new Map<string, { provider: ProviderId; sessionId?: string }>();

  /** A new reference for a chat about to start (its session id may not be known yet). */
  create(provider: ProviderId, sessionId?: string): string {
    const ref = randomBytes(18).toString('base64url');
    this.refs.set(ref, { provider, ...(sessionId ? { sessionId } : {}) });
    return ref;
  }

  bind(ref: string, sessionId: string): void {
    const r = this.refs.get(ref);
    if (r) r.sessionId = sessionId;
  }

  /** A reference made by an earlier runtime, for a chat that is still running. */
  restore(ref: string, provider: ProviderId, sessionId: string): void {
    this.refs.set(ref, { provider, sessionId });
  }

  release(ref: string): void {
    this.refs.delete(ref);
  }

  /** The references of a chat (its bridges' chat approvals are keyed by them). */
  refsOf(sessionId: string): string[] {
    return [...this.refs].filter(([, r]) => r.sessionId === sessionId).map(([ref]) => ref);
  }

  /** Forgets every reference of a chat that ended. */
  releaseSession(sessionId: string): void {
    for (const [ref, r] of this.refs) if (r.sessionId === sessionId) this.refs.delete(ref);
  }

  /** The chat a call came from, only if the calling agent is the one the reference was made for. */
  resolve(ref: string | undefined, agent: string | undefined): string | undefined {
    if (!ref) return undefined;
    const r = this.refs.get(ref);
    return r && r.provider === agent ? r.sessionId : undefined;
  }
}

export interface PhoneApproverDeps {
  refs: SessionRefs;
  broker: ApprovalBroker;
  /** The session registry: events on the chat. */
  event: (sessionId: string, eventType: string, payload: Record<string, unknown>) => void;
  /** The PC owner's switch (`pocket-agent approvals enable|disable`). */
  remoteEnabled: () => boolean;
  waitMs?: number;
  now?: () => number;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

export class PhoneApprover implements Approver {
  constructor(private readonly deps: PhoneApproverDeps) {}

  async decide(req: ApprovalRequest): Promise<string | null> {
    const sessionId = this.deps.refs.resolve(req.sessionRef, req.agent);
    if (!sessionId) {
      this.deps.log?.('warn', `mcp ${req.integrationId}/${req.tool ?? '?'}: no chat for this call, refused`);
      req.onRefusal?.('unavailable');
      return null;
    }
    if (req.signal?.aborted) {
      req.onRefusal?.('cancelled');
      return null;
    }
    const what = `${req.integrationName}: ${buildPreview({ ...req, template: req.template ?? 'custom' }).action}`;
    if (!this.deps.remoteEnabled()) {
      this.deps.event(sessionId, 'agent.output', {
        role: 'system',
        text: `${what} needs your approval, but remote approval is turned off on this PC, so it was refused.`,
      });
      req.onRefusal?.('unavailable');
      return null;
    }
    const now = (this.deps.now ?? Date.now)();
    const waitMs = this.deps.waitMs ?? APPROVAL_WAIT_MS.managed;
    const requestId = `mcp-${randomUUID()}`;
    this.deps.event(sessionId, 'agent.permission.requested', {
      toolUseId: requestId,
      toolName: `mcp__pa_${req.integrationId}__${req.tool ?? 'confirm'}`.slice(0, 200),
      // As for any MCP tool: argument names only. What it does is in `preview` (approval only).
      input: JSON.stringify({ arguments: Object.keys(req.args ?? {}).slice(0, 30) }),
      requestId,
      awaitingRemote: true,
      expiresAt: new Date(now + waitMs).toISOString(),
      preview: buildPreview({ ...req, template: req.template ?? 'custom' }),
      // Chat approvals: the phone's "Allow for session" button covers this group in this chat.
      ...(req.grant ? { remember: req.grant.remember } : {}),
    });
    // The agent gave up (its own timeout, chat stopped): stop waiting; a later answer is stale.
    const onAbort = () => this.deps.broker.cancel(requestId);
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const decision = await this.deps.broker.wait(requestId, waitMs);
    req.signal?.removeEventListener('abort', onAbort);
    const aborted = req.signal?.aborted === true;
    this.deps.event(sessionId, 'agent.permission.resolved', {
      requestId,
      outcome: aborted ? 'cancelled' : decision ? 'remote' : 'timeout',
    });
    if (!aborted && !decision) {
      this.deps.event(sessionId, 'agent.output', {
        role: 'system',
        text: `${what} — nobody decided in time, so it was refused.`,
      });
    }
    // Why it is not allowed (the gateway logs it and tells the agent): a "deny" from the phone is
    // the default; nobody answering is not the user saying no.
    if (aborted) req.onRefusal?.('cancelled');
    else if (!decision) req.onRefusal?.('no-answer');
    if (aborted || decision?.behavior !== 'allow') return null;
    // Only when it was offered for this request (the API refuses `remember` otherwise, too).
    if (decision.remember === true && req.grant) req.grant.accept();
    // Allow once only: for the gateway's own ask, and for a server's question (never "always").
    return req.kind === 'tool' ? ALLOW_ONCE : (onceChoice(req.choices)?.value ?? null);
  }
}
