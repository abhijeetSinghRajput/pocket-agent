// Guardian G2: secure remote actions. The Guardian asks for work (a signed long-poll, never an
// inbound connection), runs only actions signed by a pinned API key, for this PC, unexpired and
// never seen before, and reports a signed result. A fixed list, no shell, no file access. Node
// built-ins only (types from the protocol): it is part of the Guardian's frozen bundle.
import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type {
  GuardianActionEnvelope,
  GuardianActionType,
  GuardianHealth,
  GuardianRepairType,
} from '@pocket-agent/protocol';
import { readDesiredState, requestRestart, setDesiredRunning, setDesiredStopped } from '../desired-state.js';
import { queryLock, type LockRole, type LockState } from '../instance-lock.js';
import { readIntent } from '../intent.js';
import { callLocalAgent } from '../local-client.js';
import { ScheduledTask, type Run } from '../scheduled-task.js';
import { readSupervisorConfig, supervisorScript } from '../supervisor-config.js';
import { actionKeys } from './action-keys.js';
import type { GuardianConfig } from './config.js';
import { buildDiagnostics, diagnosticsText, type DiagnosticsContext } from './diagnostics.js';
import {
  newNonce,
  readJsonCapped,
  signingTime,
  signPayload,
  unauthorizedOutcome,
  type HeartbeatOutcome,
} from './identity.js';
import { checkTaskAction, taskTrust } from './trust.js';
import { guardianSlotDir, guardianStateDir, packagePaths } from './paths.js';
import {
  checkRepairFields,
  isRepairType,
  REPAIR_TYPES,
  Repairs,
  type RepairContext,
  type RollbackTarget,
} from './repairs.js';

// The protocol's constants, repeated (the bundle can't import it at run time; a test pins them).
export const GUARDIAN_ACTIONS_POLL_PATH = '/guardian/actions/poll';
export const GUARDIAN_ACTIONS_RESULT_PATH = (actionId: string) => `/guardian/actions/${actionId}/result`;
export const GUARDIAN_DIAGNOSTICS_PATH = (actionId: string) => `/guardian/actions/${actionId}/diagnostics`;
export const GUARDIAN_POLL_HOLD_MS = 25_000;
/** The diagnostics upload is raw signed bytes; these headers carry the device and the signature. */
export const GUARDIAN_DEVICE_HEADER = 'x-pocket-device';
export const GUARDIAN_SIGNATURE_HEADER = 'x-pocket-signature';
export const GUARDIAN_ACTION_TTL_MS = 2 * 60_000;
export const ACTION_TYPES: readonly GuardianActionType[] = [
  'status',
  'diagnostics',
  'restart',
  'start',
  'stop',
  'stop-all',
  'repair-supervision',
];

export const actionsJournalFile = (home: string) => path.join(guardianStateDir(home), 'actions.jsonl');

export const ACTIONS_OFF = 'remote actions are off on this PC';
export const STOPPED_MID_ACTION = 'the Guardian stopped during this action; not run again';
export const UPDATE_RUNNING = 'an update was running';
export const EXPIRED_BEFORE_RUN = 'expired before it could run';
export const STOPPED_ON_PURPOSE = 'Pocket Agent is stopped on purpose; use Start';
/** An action dated this far ahead of this PC's clock is refused. */
export const FUTURE_SKEW_MS = 5 * 60_000;
/** A result not acknowledged within a day is given up. */
export const RESULT_RETRY_MS = 24 * 60 * 60_000;
const GONE_FOR_GOOD = new Set(['disconnect', 'uninstall', 'revoked']);
/** Every repair (G3) changes the install or its state too: never while an update holds its lock. */
const MUTATING = new Set<GuardianActionType | GuardianRepairType>([
  'restart',
  'start',
  'stop',
  'stop-all',
  'repair-supervision',
  ...REPAIR_TYPES,
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID = /^[A-Za-z0-9_-]{4,64}$/;
const SIGNATURE = /^[A-Za-z0-9+/=]{40,200}$/;

export type Outcome = 'done' | 'failed' | 'refused';
/** The protocol's GuardianPollPayload. */
interface PollPayload {
  deviceId: string;
  ts: string;
  nonce: string;
  kind: 'poll';
}
export interface ActionResult {
  outcome: Outcome;
  detail: string;
}

// ── The journal: what was received, started and finished, and which results are acknowledged ──

type JournalEntry =
  | { kind: 'started'; actionId: string; type: string; at: number }
  | { kind: 'outcome'; actionId: string; outcome: Outcome; detail: string; at: number }
  | { kind: 'acked'; actionId: string; at: number }
  | { kind: 'dropped'; actionId: string; at: number; why: string };

interface JournalRecord {
  type?: string;
  started?: number;
  outcome?: { outcome: Outcome; detail: string; at: number };
  done?: boolean; // acknowledged or given up
  last: number;
}

/**
 * Append-only, fsynced: 'started' is on disk before an action runs, so a Guardian killed during
 * one never runs it again (the next one reports it failed). Kept for 30 days (actions live 2 min).
 */
export class ActionJournal {
  private readonly records = new Map<string, JournalRecord>();
  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
    /** Only reads (the CLI's status): never rewrites the file under the Guardian. */
    readOnly = false,
  ) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      /* none yet */
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        this.apply(JSON.parse(line) as JournalEntry);
      } catch {
        /* a torn last line */
      }
    }
    try {
      if (!readOnly && statSync(file).size > 256 * 1024) this.compact();
    } catch {
      /* no file */
    }
  }

  private apply(e: JournalEntry): void {
    if (!e || typeof e.actionId !== 'string') return;
    const r = this.records.get(e.actionId) ?? { last: e.at };
    r.last = Math.max(r.last, e.at);
    if (e.kind === 'started') [r.type, r.started] = [e.type, e.at];
    else if (e.kind === 'outcome') {
      r.outcome = { outcome: e.outcome, detail: e.detail, at: e.at };
      delete r.done; // (a re-sent result is pending again)
    } else if (e.kind === 'acked' || e.kind === 'dropped') r.done = true;
    this.records.set(e.actionId, r);
  }

  private write(e: JournalEntry): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const fd = openSync(this.file, 'a', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(e)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.apply(e);
  }

  private compact(): void {
    const keep = this.now() - 30 * 24 * 60 * 60_000;
    const lines: string[] = [];
    for (const [actionId, r] of this.records) {
      if (r.last < keep) {
        this.records.delete(actionId);
        continue;
      }
      if (r.started !== undefined)
        lines.push(JSON.stringify({ kind: 'started', actionId, type: r.type ?? '', at: r.started }));
      if (r.outcome) lines.push(JSON.stringify({ kind: 'outcome', actionId, ...r.outcome }));
      if (r.done) lines.push(JSON.stringify({ kind: 'acked', actionId, at: r.last }));
    }
    writeFileSync(`${this.file}.tmp`, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  seen(actionId: string): boolean {
    return this.records.has(actionId);
  }
  get(actionId: string): Readonly<JournalRecord> | undefined {
    return this.records.get(actionId);
  }
  started(actionId: string, type: string): void {
    this.write({ kind: 'started', actionId, type, at: this.now() });
  }
  outcome(actionId: string, r: ActionResult): void {
    this.write({
      kind: 'outcome',
      actionId,
      outcome: r.outcome,
      detail: r.detail.slice(0, 500),
      at: this.now(),
    });
  }
  acked(actionId: string): void {
    this.write({ kind: 'acked', actionId, at: this.now() });
  }
  dropped(actionId: string, why: string): void {
    this.write({ kind: 'dropped', actionId, at: this.now(), why });
  }
  /** A repeat of a finished action: its recorded result goes out again. */
  resend(actionId: string): void {
    const r = this.records.get(actionId);
    if (r?.outcome && r.done) this.write({ kind: 'outcome', actionId, ...r.outcome, at: this.now() });
  }
  /** Actions started by a Guardian that died before finishing: failed, never run again. */
  recoverInterrupted(): string[] {
    const ids: string[] = [];
    for (const [actionId, r] of this.records)
      if (r.started !== undefined && !r.outcome) {
        this.outcome(actionId, { outcome: 'failed', detail: STOPPED_MID_ACTION });
        ids.push(actionId);
      }
    return ids;
  }
  /** Results to send (not acknowledged yet), oldest first. */
  pending(): Array<{ actionId: string; outcome: Outcome; detail: string; at: number }> {
    return [...this.records.entries()]
      .filter(([, r]) => r.outcome && !r.done)
      .map(([actionId, r]) => ({ actionId, ...r.outcome! }))
      .sort((a, b) => a.at - b.at);
  }
  recent(n = 10): Array<{ actionId: string } & JournalRecord> {
    return [...this.records.entries()]
      .map(([actionId, r]) => ({ actionId, ...r }))
      .sort((a, b) => b.last - a.last)
      .slice(0, n);
  }
}

// ── Verification ──

/** A G2 action or a G3 repair (the protocol's GuardianActionEnvelope | GuardianRepairEnvelope). */
export type ActionEnvelope = Omit<GuardianActionEnvelope, 'type'> & {
  type: GuardianActionType | GuardianRepairType;
  /** Repairs only: when the owner signed in again for this. */
  stepUpAt?: string;
};

export type Verified =
  | { ok: true; action: ActionEnvelope }
  /** trusted: signed by a pinned key (its actionId can be journalled and answered). */
  | { ok: false; trusted: boolean; reason: string; actionId?: string; forThisDevice?: boolean };

const isIso = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));

/**
 * Checks one signed action. Nothing in it is believed before its signature verifies against a
 * pinned key; then: version, this PC's deviceId, the action list, and its time window.
 */
export function verifyAction(
  signed: unknown,
  deviceId: string,
  keys: Map<string, KeyObject>,
  now: number,
): Verified {
  const s = signed as { action?: unknown; signature?: unknown } | null;
  if (
    !s ||
    typeof s.action !== 'string' ||
    s.action.length > 4096 ||
    typeof s.signature !== 'string' ||
    !SIGNATURE.test(s.signature)
  )
    return { ok: false, trusted: false, reason: 'malformed' };
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(s.action) as Record<string, unknown>;
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('not an object');
  } catch {
    return { ok: false, trusted: false, reason: 'malformed' };
  }
  const keyId = typeof a['keyId'] === 'string' && KEY_ID.test(a['keyId']) ? a['keyId'] : null;
  const key = keyId ? keys.get(keyId) : undefined;
  if (!key) return { ok: false, trusted: false, reason: `unknown key ${keyId ? `"${keyId}"` : '(none)'}` };
  let good: boolean;
  try {
    good = verify(null, Buffer.from(s.action, 'utf8'), key, Buffer.from(s.signature, 'base64'));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, trusted: false, reason: 'bad signature' };

  const actionId = typeof a['actionId'] === 'string' && UUID.test(a['actionId']) ? a['actionId'] : undefined;
  const fail = (reason: string, forThisDevice = true): Verified => ({
    ok: false,
    trusted: true,
    reason,
    ...(actionId ? { actionId } : {}),
    forThisDevice,
  });
  if (!actionId) return fail('malformed');
  if (typeof a['deviceId'] !== 'string' || a['deviceId'].toLowerCase() !== deviceId.toLowerCase())
    return fail('for another PC', false);
  if (a['v'] !== 1) return fail(`unsupported version ${String(a['v'])}`);
  const type = a['type'];
  if (typeof type !== 'string' || !(ACTION_TYPES.includes(type as GuardianActionType) || isRepairType(type)))
    return fail(`unknown action "${String(type).slice(0, 40)}"`);
  const params = a['params'] ?? {};
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return fail('malformed');
  if (typeof a['requestedBy'] !== 'string' || !UUID.test(a['requestedBy'])) return fail('malformed');
  if (!isIso(a['issuedAt']) || !isIso(a['expiresAt'])) return fail('malformed');
  const issued = Date.parse(a['issuedAt']);
  const expires = Date.parse(a['expiresAt']);
  if (expires <= now) return fail('expired');
  if (issued > now + FUTURE_SKEW_MS) return fail("issued in the future (check this PC's clock)");
  if (expires - issued > GUARDIAN_ACTION_TTL_MS + 5_000 || expires < issued) return fail('lifetime too long');
  // A repair (G3): the owner's fresh sign-in recorded, and its parameters as the contract says.
  if (isRepairType(type)) {
    const bad = checkRepairFields({ ...a, params }, issued);
    if (bad) return fail(bad);
  }
  return {
    ok: true,
    action: {
      v: 1,
      actionId,
      deviceId: a['deviceId'],
      type: type as GuardianActionType | GuardianRepairType,
      params: params as Record<string, unknown>,
      requestedBy: a['requestedBy'],
      issuedAt: a['issuedAt'],
      expiresAt: a['expiresAt'],
      keyId: keyId!,
      ...(typeof a['stepUpAt'] === 'string' ? { stepUpAt: a['stepUpAt'] } : {}),
    },
  };
}

// ── Running actions ──

export interface Identity {
  apiUrl: string;
  deviceId: string;
  key: KeyObject;
}

export interface ActionContext {
  home: string;
  guardianVersion: string;
  cfg: () => GuardianConfig | null;
  /** This PC's identity, or null when the Guardian can't use the API (not paired, key not registered). */
  identity: () => Promise<Identity | null>;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  event?: (kind: string, detail?: Record<string, unknown>) => void;
  /** Every 401 a Guardian route answers goes to the same revocation latch as heartbeats. */
  onAuth?: (o: HeartbeatOutcome) => void | Promise<void>;
  /** A fresh health (as the tick builds it). */
  freshHealth?: () => Promise<GuardianHealth | null>;
  /** Sends a heartbeat now (after a status action). */
  heartbeatNow?: () => void;
  /** Supervision was just repaired (so the tick doesn't do it again at once). */
  onSupervisorRepair?: () => void;
  lastKnownGood?: () => string | null;
  diagnostics?: Pick<DiagnosticsContext, 'processTable' | 'dnsLookup' | 'userNames' | 'maxBytes'>;
  // Repairs (G3).
  /** The backup that is exactly the verified last known good install (the Guardian's memory). */
  rollbackTarget?: () => Promise<RollbackTarget | null>;
  onRollback?: RepairContext['onRollback'];
  onInstallChanged?: () => void;
  /** Each poll answer: 409 (replayed) or not; many in a row mean the key must be reset (main.ts). */
  onReplayed?: (replayed: boolean) => void;
  /** Where reinstall/update downloads from (guardian.json's npmRegistry, else npmjs). */
  npmRegistry?: string;
  npmCli?: string;
  // Seams for tests.
  fetchFn?: typeof fetch;
  run?: Run;
  lockOf?: (role: LockRole) => Promise<LockState>;
  /** Asks the running agent to shut down cleanly, chats in session hosts kept. */
  askAgentToStop?: (keepChats: boolean) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * How long to wait for an effect (default 60 s), the supervisor (30 s), between looks (1 s), a
   * reinstalled version to run (120 s), and a rollback's starting agent to let go (45 s).
   */
  waits?: {
    effectMs?: number;
    supervisorMs?: number;
    stepMs?: number;
    onlineMs?: number;
    rollbackMs?: number;
  };
}

const lockText = (l: LockState) =>
  l.state === 'held'
    ? `running (PID ${l.info.pid}${l.info.version ? `, ${l.info.version}` : ''})`
    : l.state === 'free'
      ? 'not running'
      : 'not responding';

export class GuardianActions {
  readonly journal: ActionJournal;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly lockOf: (role: LockRole) => Promise<LockState>;
  private readonly fetchFn: typeof fetch;
  /** The G3 repairs, on the same channel, journal and results. */
  readonly repairs: Repairs;
  private backoff = 0;
  private stopped = false;

  constructor(private readonly ctx: ActionContext) {
    this.now = ctx.now ?? Date.now;
    this.sleep = ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lockOf = ctx.lockOf ?? ((role) => queryLock(ctx.home, role));
    this.fetchFn = ctx.fetchFn ?? fetch;
    this.journal = new ActionJournal(actionsJournalFile(ctx.home), this.now);
    for (const id of this.journal.recoverInterrupted()) {
      ctx.log('warn', `action ${id} was running when the Guardian stopped: reported failed, not run again`);
      ctx.event?.('action-interrupted', { actionId: id });
    }
    this.repairs = new Repairs({
      home: ctx.home,
      cfg: ctx.cfg,
      log: ctx.log,
      ...(ctx.event ? { event: ctx.event } : {}),
      fetchFn: this.fetchFn,
      lockOf: this.lockOf,
      sleep: this.sleep,
      now: this.now,
      askAgentToStop: ctx.askAgentToStop ?? ((keep) => askAgentToStop(ctx.home, keep)),
      restart: () => this.restart(),
      ...(ctx.rollbackTarget ? { rollbackTarget: ctx.rollbackTarget } : {}),
      ...(ctx.onRollback ? { onRollback: ctx.onRollback } : {}),
      ...(ctx.onInstallChanged ? { onInstallChanged: ctx.onInstallChanged } : {}),
      ...(ctx.npmRegistry ? { npmRegistry: ctx.npmRegistry } : {}),
      ...(ctx.npmCli ? { npmCli: ctx.npmCli } : {}),
      waits: {
        effectMs: this.waits.effectMs,
        stepMs: this.waits.stepMs,
        onlineMs: this.waits.onlineMs,
        rollbackMs: this.waits.rollbackMs,
      },
    });
  }

  private get waits() {
    return {
      effectMs: this.ctx.waits?.effectMs ?? 60_000,
      supervisorMs: this.ctx.waits?.supervisorMs ?? 30_000,
      stepMs: this.ctx.waits?.stepMs ?? 1_000,
      onlineMs: this.ctx.waits?.onlineMs ?? 120_000,
      rollbackMs: this.ctx.waits?.rollbackMs ?? 45_000,
    };
  }

  actionsOn(): boolean {
    return readIntent(this.ctx.home).guardianActions === 'on';
  }

  private async post(id: Identity, pathname: string, payload: object, timeoutMs: number): Promise<Response> {
    return this.fetchFn(new URL(pathname, id.apiUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signPayload(id.key, payload)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /**
   * The one raw upload (diagnostics): the payload's exact JSON text as the body, the device id and
   * the Ed25519 signature over those bytes in headers, so the API checks it before parsing.
   */
  private async postRaw(
    id: Identity,
    pathname: string,
    payload: object,
    timeoutMs: number,
  ): Promise<Response> {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    return this.fetchFn(new URL(pathname, id.apiUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        [GUARDIAN_DEVICE_HEADER]: id.deviceId,
        [GUARDIAN_SIGNATURE_HEADER]: sign(null, bytes, id.key).toString('base64'),
      },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** A 401 to a request this Guardian signed: a revocation counts only when the API proves it. */
  private authOutcome(res: Response, id: Identity, payload: { nonce: string }): Promise<HeartbeatOutcome> {
    return unauthorizedOutcome(res, {
      deviceId: id.deviceId,
      nonce: payload.nonce,
      keys: actionKeys(this.ctx.home, (m) => this.ctx.log('warn', m)),
    });
  }

  // ── One poll ──

  /**
   * Asks for actions once (the API holds it up to 25 s) and handles what comes. Returns how long
   * to wait before the next poll. Never throws: a failure only lengthens the wait (5 s → 60 s).
   */
  async pollOnce(): Promise<number> {
    try {
      const id = await this.ctx.identity();
      if (!id) return 15_000;
      await this.flushResults(id);
      if (!this.actionsOn()) return 15_000;
      const payload: PollPayload = {
        deviceId: id.deviceId,
        ts: signingTime(),
        nonce: newNonce(),
        kind: 'poll',
      };
      const t0 = this.now();
      const res = await this.post(id, GUARDIAN_ACTIONS_POLL_PATH, payload, GUARDIAN_POLL_HOLD_MS + 15_000);
      if (res.status === 401) {
        const o = await this.authOutcome(res, id, payload);
        await this.ctx.onAuth?.(o);
        return this.fail(o === 'revoked' || o === 'guardian-revoked' ? 70_000 : 60_000);
      }
      if (res.status === 409) {
        this.ctx.onReplayed?.(true);
        return this.fail(undefined, 'the API refused the poll as replayed');
      }
      if (!res.ok) return this.fail();
      // At most 64 KB of JSON (ten signed actions of 4 KB fit many times over).
      const body = (await readJsonCapped(res)) as { actions?: unknown[] } | undefined;
      await this.ctx.onAuth?.('sent');
      this.ctx.onReplayed?.(false);
      this.backoff = 0;
      const list = Array.isArray(body?.actions) ? body.actions.slice(0, 10) : [];
      if (list.length) {
        await this.handle(id, list);
        return 0;
      }
      // Answered at once with nothing (an API that doesn't hold): don't spin.
      return this.now() - t0 < 5_000 ? 5_000 : 0;
    } catch (e) {
      return this.fail(undefined, (e as Error).message);
    }
  }

  private lastFailure = '';
  private fail(atLeast = 0, why?: string): number {
    this.backoff = this.backoff ? Math.min(60_000, this.backoff * 2) : 5_000;
    if (why && why !== this.lastFailure) this.ctx.log('warn', `action poll: ${why}`);
    this.lastFailure = why ?? '';
    return Math.max(this.backoff, atLeast);
  }

  /** The loop: independent of the tick and of heartbeats. */
  async run(): Promise<void> {
    while (!this.stopped) {
      const wait = await this.pollOnce();
      if (wait > 0) await this.sleep(wait);
    }
  }
  stop(): void {
    this.stopped = true;
  }

  // ── Results ──

  /** Sends results not yet acknowledged (persisted, so a restarted Guardian sends them too). */
  async flushResults(id: Identity): Promise<void> {
    for (const p of this.journal.pending()) {
      if (this.now() - p.at > RESULT_RETRY_MS) {
        this.journal.dropped(p.actionId, 'a day old');
        continue;
      }
      const r = await this.sendResult(id, p.actionId, { outcome: p.outcome, detail: p.detail });
      if (r === 'acked') this.journal.acked(p.actionId);
      else if (r === 'dropped') this.journal.dropped(p.actionId, 'the API does not know it');
      else return; // the API is unreachable: later
    }
  }

  private async sendResult(
    id: Identity,
    actionId: string,
    r: ActionResult,
  ): Promise<'acked' | 'dropped' | 'retry'> {
    try {
      const payload = {
        deviceId: id.deviceId,
        actionId,
        ts: signingTime(),
        nonce: newNonce(),
        outcome: r.outcome,
        detail: r.detail.slice(0, 500),
      };
      const res = await this.post(id, GUARDIAN_ACTIONS_RESULT_PATH(actionId), payload, 15_000);
      if (res.ok || res.status === 409) return 'acked'; // 409: it already has this result
      if (res.status === 404 || res.status === 410) return 'dropped';
      if (res.status === 401) await this.ctx.onAuth?.(await this.authOutcome(res, id, payload));
      return 'retry';
    } catch {
      return 'retry';
    }
  }

  private async finish(id: Identity, actionId: string, r: ActionResult): Promise<void> {
    this.journal.outcome(actionId, r);
    this.ctx.log(r.outcome === 'done' ? 'info' : 'warn', `action ${actionId}: ${r.outcome} (${r.detail})`);
    this.ctx.event?.('action-result', { actionId, outcome: r.outcome });
    await this.flushResults(id);
  }

  // ── Handling what the API sent ──

  async handle(id: Identity, list: unknown[]): Promise<void> {
    const keys = actionKeys(this.ctx.home, (m) => this.ctx.log('warn', m));
    const checked = list.map((x) => verifyAction(x, id.deviceId, keys, this.now()));
    const ok = checked
      .filter((c): c is Extract<Verified, { ok: true }> => c.ok)
      .sort((x, y) => Date.parse(x.action.issuedAt) - Date.parse(y.action.issuedAt));
    for (const c of checked) {
      if (c.ok) continue;
      if (!c.trusted) {
        // Not from the API's key: never run, never journalled (nothing in it is believed).
        this.ctx.log('warn', `refused an action that is not signed by a trusted key: ${c.reason}`);
        this.ctx.event?.('action-forged', { reason: c.reason });
        continue;
      }
      if (!c.actionId || !c.forThisDevice) {
        this.ctx.log('warn', `refused an action: ${c.reason}`);
        continue;
      }
      if (this.journal.seen(c.actionId)) {
        this.journal.resend(c.actionId);
        await this.flushResults(id);
        continue;
      }
      await this.finish(id, c.actionId, { outcome: 'refused', detail: c.reason });
    }
    for (const { action } of ok) await this.execute(id, action);
  }

  private async execute(id: Identity, a: ActionEnvelope): Promise<void> {
    if (this.journal.seen(a.actionId)) {
      // A repeat: never run again; the first result goes out again.
      this.ctx.log('info', `action ${a.actionId} (${a.type}) seen before: not run again`);
      this.journal.resend(a.actionId);
      return void (await this.flushResults(id));
    }
    if (!this.actionsOn())
      return void (await this.finish(id, a.actionId, { outcome: 'refused', detail: ACTIONS_OFF }));
    if (MUTATING.has(a.type)) {
      // Never while an update (or a rollback) changes the install: wait, while the action is valid.
      const expires = Date.parse(a.expiresAt);
      while ((await this.lockOf('update')).state !== 'free') {
        if (this.now() >= expires)
          return void (await this.finish(id, a.actionId, { outcome: 'failed', detail: UPDATE_RUNNING }));
        await this.sleep(this.waits.stepMs * 2);
      }
    }
    // Checked again right before it runs: a slow poll or the wait above may have outlived it.
    if (this.now() >= Date.parse(a.expiresAt))
      return void (await this.finish(id, a.actionId, { outcome: 'refused', detail: EXPIRED_BEFORE_RUN }));
    this.journal.started(a.actionId, a.type);
    this.ctx.log(
      'info',
      `action ${a.actionId}: ${a.type} (asked by ${a.requestedBy}${a.stepUpAt ? `, signed in again at ${a.stepUpAt}` : ''})`,
    );
    this.ctx.event?.('action-started', { actionId: a.actionId, type: a.type });
    let r: ActionResult;
    try {
      r = await this.perform(id, a);
    } catch (e) {
      r = { outcome: 'failed', detail: `error: ${(e as Error).message}`.slice(0, 300) };
    }
    await this.finish(id, a.actionId, r);
  }

  /** Runs one verified action of this PC. */
  async perform(
    id: Identity,
    a: Pick<ActionEnvelope, 'actionId' | 'type'> & Partial<Pick<ActionEnvelope, 'params'>>,
  ): Promise<ActionResult> {
    const params = a.params ?? {};
    switch (a.type) {
      case 'status':
        return this.status();
      case 'restart':
        return this.restart();
      case 'start':
        return this.start();
      case 'stop':
        return this.stopAgent(false);
      case 'stop-all':
        return this.stopAgent(true);
      case 'repair-supervision':
        return this.repairSupervision();
      case 'diagnostics':
        return this.diagnostics(id, a.actionId);
      // Repairs (G3): the API required a fresh sign-in; the envelope carried it (verified above).
      case 'rollback':
        return this.repairs.rollback();
      case 'reinstall':
      case 'update':
        return this.repairs.reinstall(a.type, String(params['version'] ?? ''), id.apiUrl);
      case 'reset-state-file':
        return this.repairs.resetStateFile(String(params['file'] ?? ''));
      case 'fix-api-url':
        return this.repairs.fixApiUrl();
      case 'provision-runtime':
        return this.repairs.provisionRuntime(String(params['node'] ?? ''));
    }
  }

  private gone(): string | null {
    const d = readDesiredState(this.ctx.home);
    if (d.state !== 'stopped' || !d.reason || !GONE_FOR_GOOD.has(d.reason)) return null;
    const what =
      d.reason === 'revoked'
        ? 'removed from its account'
        : d.reason === 'uninstall'
          ? 'uninstalled'
          : 'disconnected';
    return `Pocket Agent was ${what} on this PC; only the PC itself can bring it back`;
  }

  private async waitFor<T>(ms: number, probe: () => Promise<T | null>): Promise<T | null> {
    const until = this.now() + ms;
    for (;;) {
      const v = await probe();
      if (v !== null) return v;
      if (this.now() >= until) return null;
      await this.sleep(this.waits.stepMs);
    }
  }

  private async status(): Promise<ActionResult> {
    const h = await this.ctx.freshHealth?.().catch(() => null);
    this.ctx.heartbeatNow?.();
    if (h) {
      const lock = (l: GuardianHealth['agent']) =>
        l.state === 'held'
          ? `running${l.pid ? ` (PID ${l.pid})` : ''}`
          : l.state === 'free'
            ? 'not running'
            : 'not responding';
      return {
        outcome: 'done',
        detail: `${h.condition}${h.note ? ` (${h.note})` : ''}; agent ${lock(h.agent)}; supervisor ${lock(h.supervisor)}; installed ${h.installed.version ?? 'unknown'}; desired ${h.desired.state}${h.desired.reason ? ` (${h.desired.reason})` : ''}`,
      };
    }
    const [agent, sup] = await Promise.all([this.lockOf('agent'), this.lockOf('supervisor')]);
    return { outcome: 'done', detail: `agent ${lockText(agent)}; supervisor ${lockText(sup)}` };
  }

  /** Refused when the supervisor is down and supervision is not on (the Guardian never starts the agent itself). */
  private async needSupervision(): Promise<ActionResult | 'running' | 'repair'> {
    if ((await this.lockOf('supervisor')).state !== 'free') return 'running';
    const sup = readIntent(this.ctx.home).supervision;
    if (sup !== 'on')
      return {
        outcome: 'refused',
        detail:
          sup === 'off'
            ? 'supervision is off on this PC (autostart disabled); turn it on there'
            : 'no supervision choice is recorded on this PC; run pocket-agent autostart enable there',
      };
    return 'repair';
  }

  private async restart(): Promise<ActionResult> {
    const gone = this.gone();
    if (gone) return { outcome: 'refused', detail: gone };
    // Stopped by the user (here or from the app): a restart would undo that choice; start does, by design.
    const d = readDesiredState(this.ctx.home);
    if (d.state === 'stopped' && d.reason === 'user_stop')
      return { outcome: 'refused', detail: STOPPED_ON_PURPOSE };
    const need = await this.needSupervision();
    if (typeof need === 'object') return need;
    const before = await this.lockOf('agent');
    const beforePid = before.state === 'held' ? before.info.pid : null;
    // The supervisor carries it out (chats in session hosts keep running through it).
    requestRestart(this.ctx.home);
    if (need === 'repair') {
      const r = await this.repairSupervision();
      if (r.outcome !== 'done') return { outcome: r.outcome, detail: `restart requested, but: ${r.detail}` };
    }
    const pid = await this.waitFor(this.waits.effectMs, async () => {
      const l = await this.lockOf('agent');
      return l.state === 'held' && l.info.pid !== beforePid ? l.info.pid : null;
    });
    if (pid !== null)
      return {
        outcome: 'done',
        detail: `restarted: agent ${beforePid ? `PID ${beforePid} → ` : 'started, PID '}${pid}`,
      };
    const [agent, sup] = await Promise.all([this.lockOf('agent'), this.lockOf('supervisor')]);
    return {
      outcome: 'failed',
      detail: `restart requested; after ${Math.round(this.waits.effectMs / 1000)} s the agent is ${lockText(agent)}${beforePid && agent.state === 'held' && agent.info.pid === beforePid ? ' (the same process)' : ''}, the supervisor ${lockText(sup)}`,
    };
  }

  private async start(): Promise<ActionResult> {
    const gone = this.gone();
    if (gone) return { outcome: 'refused', detail: gone };
    const agent = await this.lockOf('agent');
    const desired = readDesiredState(this.ctx.home);
    if (agent.state === 'held' && desired.state === 'running')
      return { outcome: 'done', detail: `already running (PID ${agent.info.pid})` };
    const need = await this.needSupervision();
    if (typeof need === 'object') return need;
    // A user start (from the app): overrides an earlier user stop, as `pocket-agent start` does.
    setDesiredRunning(this.ctx.home, 'start');
    if (need === 'repair') {
      const r = await this.repairSupervision();
      if (r.outcome !== 'done') return { outcome: r.outcome, detail: `start recorded, but: ${r.detail}` };
    }
    const pid = await this.waitFor(this.waits.effectMs, async () => {
      const l = await this.lockOf('agent');
      return l.state === 'held' ? l.info.pid : null;
    });
    if (pid !== null) return { outcome: 'done', detail: `started (PID ${pid})` };
    const sup = await this.lockOf('supervisor');
    return {
      outcome: 'failed',
      detail: `start recorded; the agent has not started within ${Math.round(this.waits.effectMs / 1000)} s (supervisor ${lockText(sup)})`,
    };
  }

  /**
   * stop: only the runtime stops; chats in session hosts keep running (picked up when it starts
   * again). stop-all (explicitly confirmed in the app): the chats end too.
   */
  private async stopAgent(all: boolean): Promise<ActionResult> {
    const d = readDesiredState(this.ctx.home);
    const gone = this.gone();
    if (gone) return { outcome: 'refused', detail: gone };
    // A user stop (from the app): it stays stopped, through sign-ins, until started again.
    setDesiredStopped(this.ctx.home, 'user_stop', { keepChats: !all });
    const agent = await this.lockOf('agent');
    if (agent.state === 'free')
      return {
        outcome: 'done',
        detail: d.state === 'stopped' ? 'already stopped' : 'stopped (it was not running)',
      };
    // The agent is asked to shut down cleanly through its own local endpoint; chats in session
    // hosts keep running. Never killed.
    const asked = await (this.ctx.askAgentToStop ?? ((keep: boolean) => askAgentToStop(this.ctx.home, keep)))(
      !all,
    ).catch(() => false);
    const freed = await this.waitFor(this.waits.effectMs, async () =>
      (await this.lockOf('agent')).state === 'free' ? true : null,
    );
    if (freed)
      return {
        outcome: 'done',
        detail: all
          ? 'stopped, and its chats ended; it stays stopped until started again'
          : 'stopped (its chats keep running); it stays stopped until started again',
      };
    return {
      outcome: 'failed',
      detail: `stop recorded (it will not be started again), but the agent is still running after ${Math.round(this.waits.effectMs / 1000)} s${asked ? '' : ' (it did not answer)'}`,
    };
  }

  /**
   * What the tick does for a missing supervisor task, a dead supervisor or a corrupt supervisor
   * script, now (no grace period): the script restored if needed, the task registered from
   * guardian.json, started through Task Scheduler. Never the agent itself.
   */
  async repairSupervision(): Promise<ActionResult> {
    const { home } = this.ctx;
    const cfg = this.ctx.cfg();
    if (!cfg) return { outcome: 'failed', detail: 'the Guardian has no configuration (guardian.json)' };
    const sup = readIntent(home).supervision;
    if (sup !== 'on')
      return {
        outcome: 'refused',
        detail:
          sup === 'off'
            ? 'supervision is off on this PC (autostart disabled); turn it on there'
            : 'no supervision choice is recorded on this PC',
      };
    if (!readSupervisorConfig(home))
      return { outcome: 'failed', detail: 'no supervisor.json to start the agent with' };
    const task = new ScheduledTask(cfg.supervisorTask, this.ctx.run);
    const did: string[] = [];
    const st = await task.status();
    if (st.installed && /disabled/i.test(st.status ?? ''))
      return {
        outcome: 'refused',
        detail: 'the supervisor task is disabled in Task Scheduler (a choice made on this PC)',
      };
    // The script: a supervisor we know (the package's or the Guardian's own copy), else restored.
    const sha = (f: string) => {
      try {
        return createHash('sha256').update(readFileSync(f)).digest('hex');
      } catch {
        return null;
      }
    };
    const fromPkg = path.join(packagePaths(cfg.prefix).pkgDir, 'dist', 'supervisor.js');
    const ours = path.join(guardianSlotDir(home, cfg.slot), 'supervisor.js');
    const known = [sha(fromPkg), sha(ours)].filter(Boolean);
    const target = supervisorScript(home);
    const current = sha(target);
    if (!current || !known.includes(current)) {
      const source = existsSync(fromPkg) ? fromPkg : existsSync(ours) ? ours : null;
      if (!source) return { outcome: 'failed', detail: 'no good supervisor code to restore' };
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(source, `${target}.tmp`);
      renameSync(`${target}.tmp`, target);
      did.push(
        `restored the supervisor's code from ${source === ours ? "the Guardian's copy" : 'the installed package'}`,
      );
    }
    if (!st.installed) {
      // Only an action the runtime itself would write: a tampered guardian.json registers nothing.
      const chk = checkTaskAction(cfg.supervisorAction, taskTrust(cfg));
      if (!chk.ok)
        return {
          outcome: 'refused',
          detail: `the supervisor task in guardian.json is not one the Guardian may register: ${chk.reason}`,
        };
      await task.install({
        userId: cfg.userId,
        command: cfg.supervisorAction.command,
        args: cfg.supervisorAction.args,
      });
      did.push(`re-registered the "${cfg.supervisorTask}" task`);
    }
    if ((await this.lockOf('supervisor')).state !== 'free') {
      this.ctx.onSupervisorRepair?.();
      return {
        outcome: 'done',
        detail: did.length ? did.join('; ') : 'supervision is fine: the supervisor is running',
      };
    }
    if (!(await task.runNow()))
      return {
        outcome: 'failed',
        detail: [...did, 'Task Scheduler did not start the supervisor'].join('; '),
      };
    this.ctx.onSupervisorRepair?.();
    did.push('started the supervisor through Task Scheduler');
    const up = await this.waitFor(this.waits.supervisorMs, async () => {
      const l = await this.lockOf('supervisor');
      return l.state === 'held' ? l.info.pid : null;
    });
    if (up === null)
      return {
        outcome: 'failed',
        detail: [
          ...did,
          `the supervisor has not started within ${Math.round(this.waits.supervisorMs / 1000)} s`,
        ].join('; '),
      };
    return { outcome: 'done', detail: `${did.join('; ')} (PID ${up})` };
  }

  private async diagnostics(id: Identity, actionId: string): Promise<ActionResult> {
    const { bundle, bytes } = await buildDiagnostics({
      home: this.ctx.home,
      cfg: this.ctx.cfg(),
      apiUrl: id.apiUrl,
      guardianVersion: this.ctx.guardianVersion,
      lastKnownGood: this.ctx.lastKnownGood?.() ?? null,
      ...(this.ctx.fetchFn ? { fetchFn: this.ctx.fetchFn } : {}),
      ...this.ctx.diagnostics,
    });
    let last = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await this.sleep(5_000 * attempt);
      try {
        // As text: what the API stores and the app shows (the bundle is ≤ 1 MB as JSON).
        const payload = {
          deviceId: id.deviceId,
          actionId,
          ts: signingTime(),
          nonce: newNonce(),
          bundle: diagnosticsText(bundle),
        };
        const res = await this.postRaw(id, GUARDIAN_DIAGNOSTICS_PATH(actionId), payload, 60_000);
        if (res.ok) {
          const kb = Math.round(bytes / 1024);
          const cut = Object.values(bundle.truncated).reduce((n, x) => n + x, 0);
          return {
            outcome: 'done',
            detail: `diagnostics uploaded (${kb} KB${cut ? `, ${cut} old log lines left out` : ''})`,
          };
        }
        if (res.status === 401) await this.ctx.onAuth?.(await this.authOutcome(res, id, payload));
        last = `the API answered ${res.status}`;
        if (res.status === 413 || res.status === 400 || res.status === 404 || res.status === 409) break;
      } catch (e) {
        last = (e as Error).message;
      }
    }
    return { outcome: 'failed', detail: `could not upload diagnostics: ${last}`.slice(0, 300) };
  }
}

/** Asks the running agent to shut down through its local endpoint (keeping chats). */
export async function askAgentToStop(home: string, keepChats = true): Promise<boolean> {
  try {
    const r = await callLocalAgent(home, 'POST', '/shutdown', { keepChats });
    return r.status >= 200 && r.status < 300;
  } catch {
    return false;
  }
}
