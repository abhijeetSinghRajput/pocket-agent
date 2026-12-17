import { randomUUID } from 'node:crypto';
import {
  createEvent,
  decideRevision,
  eligibleRev,
  type BackendToAgent,
  type IntegrationPreview,
  type JsonValue,
  type WorkflowRequestOp,
} from '@pocket-agent/protocol';
import type { AgentAdapter, RunServerSpec } from './adapters/types.js';
import { checkDraft, type DraftClaim } from './drafts.js';
import { WorkflowRunner, type RunContext, type ToolCallOutcome } from './runner.js';
import { WorkflowStore } from './store.js';
import { SyncOutbox } from './sync.js';
import { WorkflowScheduler } from './triggers.js';

/**
 * The workflow scheduler inside the Local Agent service: store, sync, runner, triggers, drafts,
 * requests from the app and run approvals. The service gives it the link, the gateway and the PC
 * policy; nothing here talks to an agent directly (adapters do, plan §2).
 */

export interface WorkflowsDeps {
  home: string;
  log: (level: 'info' | 'warn', msg: string) => void;
  /** Sends a frame now (false when offline). */
  send: (frame: unknown) => boolean;
  /** Sends through the at-least-once outbox (acknowledged by the API once stored). */
  sendReliable: (frame: { eventId: string }) => void;
  pcPolicy(): Promise<{ workflowsEnabled: boolean; remoteApproval: boolean }>;
  allowedPath(p: string): Promise<boolean>;
  integrationIds(agentId: string | null): Promise<string[]>;
  callTool(
    ctx: RunContext,
    integration: string,
    tool: string,
    args: Record<string, JsonValue>,
  ): Promise<ToolCallOutcome>;
  runServers(ctx: RunContext): Promise<{ servers: RunServerSpec[]; release(): void }>;
  adapters: ReadonlyMap<string, AgentAdapter>;
  agentVersion: string;
  now?: () => Date;
}

export const MAX_WAITING_ASKS_PER_RUN = 3;

interface WaitingAsk {
  resolve: (a: 'allow' | 'deny' | 'timeout') => void;
  timer: NodeJS.Timeout;
}

export class WorkflowsFeature {
  readonly store: WorkflowStore;
  readonly sync: SyncOutbox;
  readonly runner: WorkflowRunner;
  readonly scheduler: WorkflowScheduler;
  private onServer = false;
  private readonly asks = new Map<string, WaitingAsk>();
  private readonly askRuns = new Map<string, string>();
  private requestChain: Promise<unknown> = Promise.resolve();
  private readonly seenRequests = new Set<string>();
  private readonly claims = new Map<string, (c: DraftClaim | null) => void>();
  private draftQueue: Promise<void> = Promise.resolve();
  private readonly queuedDrafts = new Set<string>();

  constructor(private readonly deps: WorkflowsDeps) {
    this.store = new WorkflowStore(deps.home, deps.now);
    this.sync = new SyncOutbox({ home: deps.home, store: this.store, send: deps.send, log: deps.log });
    this.store.onChange = (c) =>
      void this.sync.enqueue(c).catch((err: Error) => deps.log('warn', `sync: ${err.message}`));
    this.runner = new WorkflowRunner({
      store: this.store,
      pcPolicy: deps.pcPolicy,
      allowedPath: deps.allowedPath,
      callTool: deps.callTool,
      askUser: (ctx, req) =>
        this.askUser(
          ctx,
          { kind: 'step', message: req.message, timeoutMs: req.timeoutMs, title: req.title },
          ctx.signal,
        ),
      notify: (c, title, body, kind = 'message') => this.notify(c, kind, title, body),
      progress: (p) => {
        if (this.onServer) this.deps.send(createEvent('workflow.run.progress', p));
      },
      adapters: deps.adapters,
      runServers: deps.runServers,
      log: deps.log,
      agentVersion: deps.agentVersion,
      ...(deps.now ? { now: deps.now } : {}),
    });
    this.scheduler = new WorkflowScheduler({
      home: deps.home,
      store: this.store,
      runner: this.runner,
      log: deps.log,
      ...(deps.now ? { now: deps.now } : {}),
      enabled: async () => (await deps.pcPolicy()).workflowsEnabled,
    });
  }

  async start(): Promise<void> {
    await this.sync.load();
    // Before anything new happens: what was written but not queued when the agent last stopped.
    await this.sync.recover().catch((err: Error) => this.deps.log('warn', `sync recover: ${err.message}`));
    await this.scheduler.start();
  }

  async stop(): Promise<void> {
    await this.scheduler.stop();
    for (const [id, a] of this.asks) {
      clearTimeout(a.timer);
      a.resolve('timeout');
      this.asks.delete(id);
    }
  }

  /** What the server said in server.features (null until the first connect). */
  private serverSupport: boolean | null = null;

  /** The server told us (server.features) whether it supports workflows. */
  setOnServer(on: boolean): void {
    this.onServer = on;
    this.serverSupport = on;
    this.sync.setOnline(on);
  }

  /** The link dropped: nothing is sent until the server says again what it supports. */
  linkDown(): void {
    this.onServer = false;
    this.sync.setOnline(false);
  }

  /**
   * Reliable workflow frames (asks, notifications) are queued unless the server is known NOT to
   * support workflows: an older server would count them as invalid frames and drop the link,
   * and the outbox would replay them on every reconnect.
   */
  private sendWorkflowFrame(frame: { eventId: string }): boolean {
    if (this.serverSupport === false) return false;
    this.deps.sendReliable(frame);
    return true;
  }

  /** Run end / failure notifications (sent reliably; the cloud dedupes). */
  notify(
    c: { runId: string; workflowId: string },
    kind: 'message' | 'failed' | 'succeeded',
    title: string,
    body: string,
  ): void {
    this.sendWorkflowFrame(
      createEvent('workflow.notify', {
        runId: c.runId,
        workflowId: c.workflowId,
        kind,
        title: title.slice(0, 120) || 'Workflow',
        body: body.slice(0, 1000),
      }),
    );
  }

  /**
   * Asks the user on the phone (approval steps, and `ask` tool calls from the gateway). Denied when
   * remote approval is off on this PC; a timeout is a timeout (the policy decides deny or pause).
   */
  async askUser(
    ctx: { runId: string; workflowId: string; stepId?: string },
    req: {
      kind: 'step' | 'tool';
      message: string;
      timeoutMs: number;
      title: string;
      tool?: string;
      /** A sensitive tool's preview: sent with the ask only, never kept on the PC (not journaled). */
      preview?: IntegrationPreview;
    },
    /** The run's (or step's) abort signal: cancel and timeouts stop the wait (answer: deny). */
    signal?: AbortSignal,
  ): Promise<'allow' | 'deny' | 'timeout'> {
    if (!(await this.deps.pcPolicy()).remoteApproval) return 'deny';
    if (signal?.aborted) return 'deny';
    // At most a few questions waiting per run (a run can't flood the phone).
    const waiting = [...this.askRuns.values()].filter((r) => r === ctx.runId).length;
    if (waiting >= MAX_WAITING_ASKS_PER_RUN) return 'deny';
    const requestId = randomUUID();
    const expiresAt = new Date(Date.now() + req.timeoutMs).toISOString();
    const sent = this.sendWorkflowFrame(
      createEvent('workflow.ask', {
        requestId,
        runId: ctx.runId,
        workflowId: ctx.workflowId,
        workflowName: req.title.slice(0, 120) || 'Workflow',
        ...(ctx.stepId ? { stepId: ctx.stepId } : {}),
        kind: req.kind,
        ...(req.tool ? { tool: req.tool } : {}),
        message: req.message.slice(0, 500),
        ...(req.preview ? { preview: req.preview } : {}),
        expiresAt,
      }),
    );
    // A server without workflows can't ask anyone: nobody can approve, so it's a deny.
    if (!sent) return 'deny';
    this.askRuns.set(requestId, ctx.runId);
    let cancelled = false;
    const answer = await new Promise<'allow' | 'deny' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => {
        this.asks.delete(requestId);
        resolve('timeout');
      }, req.timeoutMs);
      timer.unref?.();
      this.asks.set(requestId, { resolve, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.asks.has(requestId)) return;
          clearTimeout(timer);
          this.asks.delete(requestId);
          cancelled = true;
          resolve('deny');
        },
        { once: true },
      );
    }).finally(() => this.askRuns.delete(requestId));
    if (answer === 'timeout' || cancelled)
      this.sendWorkflowFrame(
        createEvent('workflow.ask.closed', { requestId, reason: cancelled ? 'cancelled' : 'timeout' }),
      );
    return answer;
  }

  /** Frames from the API for workflows. Returns true when handled. */
  async handle(msg: BackendToAgent): Promise<boolean> {
    switch (msg.eventType) {
      case 'workflow.sync.ack':
        await this.sync.onAck(msg.payload.seq, msg.payload.rejected);
        return true;
      case 'workflow.sync.state':
        await this.sync.onState(msg.payload.ackedSeq);
        // Which approvals still wait here: the cloud cancels the rest (and deletes their previews).
        this.deps.send(
          createEvent('workflow.asks.live', { requestIds: [...this.asks.keys()].slice(0, 500) }),
        );
        return true;
      case 'workflow.sync.resync':
        await this.sync.onResync();
        return true;
      case 'workflow.ask.decision': {
        const waiting = this.asks.get(msg.payload.requestId);
        if (!waiting) {
          this.deps.sendReliable(
            createEvent('workflow.ask.ack', { requestId: msg.payload.requestId, result: 'stale' }),
          );
          return true;
        }
        clearTimeout(waiting.timer);
        this.asks.delete(msg.payload.requestId);
        waiting.resolve(msg.payload.decision);
        this.deps.sendReliable(
          createEvent('workflow.ask.ack', { requestId: msg.payload.requestId, result: 'applied' }),
        );
        return true;
      }
      case 'workflow.drafts.pending':
        for (const item of msg.payload.items) this.queueDraft(item.draftId, item.version);
        return true;
      case 'workflow.draft.content': {
        const p = msg.payload;
        const waiter = this.claims.get(p.draftId);
        if (!waiter) return true;
        this.claims.delete(p.draftId);
        waiter(
          'claimToken' in p
            ? {
                draftId: p.draftId,
                version: p.version,
                claimToken: p.claimToken,
                workflowId: p.workflowId,
                baseRev: p.baseRev,
                baseRevHash: p.baseRevHash,
                body: p.body,
              }
            : null,
        );
        return true;
      }
      case 'workflow.request': {
        const { requestId, by, request } = msg.payload;
        if (this.seenRequests.has(requestId)) return true;
        this.seenRequests.add(requestId);
        if (this.seenRequests.size > 1000) this.seenRequests.clear();
        // One request at a time: a decision reads the revision states and writes them back, so two
        // at once (approve on one device, reject on another) must not interleave.
        const run = this.requestChain.then(() => this.request(request, by));
        this.requestChain = run.catch(() => undefined);
        const answer = await run.catch((err: Error) => ({
          ok: false,
          error: 'pc_error',
          message: err.message.slice(0, 300),
        }));
        this.deps.send(createEvent('workflow.response', { requestId, ...answer }));
        return true;
      }
      default:
        return false;
    }
  }

  private queueDraft(draftId: string, version: number): void {
    const key = `${draftId}:${version}`;
    if (this.queuedDrafts.has(key)) return;
    this.queuedDrafts.add(key);
    // One draft at a time, in the order the cloud listed them (oldest first).
    this.draftQueue = this.draftQueue
      .then(() => this.processDraft(draftId, version))
      .catch((err: Error) => this.deps.log('warn', `draft ${draftId}: ${err.message}`))
      .finally(() => this.queuedDrafts.delete(key));
  }

  private async processDraft(draftId: string, version: number): Promise<void> {
    const claim = await new Promise<DraftClaim | null>((resolve) => {
      const timer = setTimeout(() => {
        this.claims.delete(draftId);
        resolve(null);
      }, 30_000);
      timer.unref?.();
      this.claims.set(draftId, (c) => {
        clearTimeout(timer);
        resolve(c);
      });
      if (!this.deps.send(createEvent('workflow.draft.claim', { draftId, version }))) {
        clearTimeout(timer);
        this.claims.delete(draftId);
        resolve(null);
      }
    });
    if (!claim) return;
    const result = await checkDraft(
      { store: this.store, allowedPath: this.deps.allowedPath, integrationIds: this.deps.integrationIds },
      claim,
    );
    // After the revision (if any) was queued for sync: the result, under this claim's token.
    await this.sync.enqueue({
      entity: 'draftResult',
      op: 'upsert',
      key: draftId,
      data: { ...result, claimToken: claim.claimToken },
    });
  }

  private async request(
    request: WorkflowRequestOp,
    by: { userId: string; sessionId?: string },
  ): Promise<{ ok: boolean; error?: string; message?: string; eligibleRev?: number | null }> {
    const store = this.store;
    const meta = await store.meta(request.workflowId);
    if (!meta || meta.deleted)
      return { ok: false, error: 'not_found', message: 'No such workflow on this PC.' };
    switch (request.op) {
      case 'approveRevision':
      case 'rejectRevision':
      case 'discardRevision':
      case 'restoreRevision': {
        const kind = (
          {
            approveRevision: 'approve',
            rejectRevision: 'reject',
            discardRevision: 'discard',
            restoreRevision: 'restore',
          } as const
        )[request.op];
        const states = await store.states(request.workflowId);
        const revisions = await store.revisions(request.workflowId);
        const r = decideRevision(
          { states, activeRev: meta.activeRev, revisions },
          {
            kind,
            rev: request.rev,
            revHash: request.revHash,
            ...(request.policyHash ? { policyHash: request.policyHash } : {}),
            by,
            ...(request.reason ? { reason: request.reason } : {}),
            at: new Date().toISOString(),
            agentVersion: this.deps.agentVersion,
          },
        );
        if (!r.ok) return { ok: false, error: r.error, eligibleRev: r.eligibleRev };
        // Re-check the revision against its hash right before it becomes active.
        if (kind === 'approve') await store.revision(request.workflowId, request.rev);
        await store.applyDecision(request.workflowId, r.states, r.activeRev);
        // The schedule starts now: record it before answering, so a PC that sleeps right after an
        // approval still catches up (live-test finding 2026-12-17; the next tick was up to 30 s away).
        if (kind === 'approve') await this.scheduler.tick();
        return { ok: true, eligibleRev: eligibleRev(r.states, r.activeRev) };
      }
      case 'setEnabled':
        await store.updateMeta(request.workflowId, { enabled: request.enabled });
        await this.scheduler.tick();
        return { ok: true };
      case 'delete':
        // A running execution is not cancelled by deleting (plan §3); cancel is its own action.
        await store.deleteWorkflow(request.workflowId);
        return { ok: true };
      case 'deleteHistory':
        await store.deleteHistory(request.workflowId);
        return { ok: true };
      case 'runNow': {
        const r = await this.scheduler.runNow(request.workflowId);
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      }
      case 'cancelRun':
        return this.runner.cancel(request.runId) ? { ok: true } : { ok: false, error: 'not_running' };
    }
  }
}
