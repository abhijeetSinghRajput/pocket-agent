import {
  BackendToAgent,
  createEvent,
  deviceAuthHeader,
  HEARTBEAT_INTERVAL_MS,
  MAX_FRAME_BYTES,
  WS_CLOSE,
  type Platform,
} from '@pocket-agent/protocol';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import WebSocket from 'ws';
import { wsUrlFor } from './config.js';

export interface LinkOptions {
  apiUrl: string;
  deviceId: string;
  secret: string;
  agentVersion: string;
  platform: Platform;
  heartbeatMs?: number;
  /** Live session count reported with each heartbeat. */
  activeSessions?: () => number;
  backoff?: { baseMs: number; maxMs: number };
  /** Reads the device secret again before retrying after a rejection (it may have been rotated). */
  reloadSecret?: () => Promise<string | null>;
  /** Waits after the n-th rejected sign-in in a row (default 5 s, 30 s, 2 min, 5 min, then 15 min). */
  authBackoffMs?: number[];
  /** Waits after the n-th "replaced by another connection" in a row (default 30 s … 15 min). */
  replacedBackoffMs?: number[];
}

const AUTH_BACKOFF = [5_000, 30_000, 120_000, 300_000, 900_000];
const REPLACED_BACKOFF = [30_000, 60_000, 120_000, 300_000, 900_000];
/** A connection that lasted this long resets the "replaced" backoff. */
const REPLACED_RESET_MS = 10 * 60_000;

const step = (list: number[], n: number, rand = Math.random) => {
  const base = list[Math.min(n, list.length - 1)]!;
  // ±20 % so many PCs don't come back in lockstep.
  return Math.round(base * (0.8 + rand() * 0.4));
};

/** Exponential backoff with full jitter: random in [0, min(max, base·2^attempt)]. */
export function backoffDelay(attempt: number, baseMs = 1_000, maxMs = 30_000, rand = Math.random): number {
  return Math.floor(rand() * Math.min(maxMs, baseMs * 2 ** attempt));
}

/**
 * Why the link stopped for good. Only an explicit revocation (or the agent stopping) ends it: a
 * rejected sign-in or another connection taking over is retried with a growing wait, since the
 * cause is often temporary (a server deploy, a rotated secret, a stale connection).
 */
type StopReason = 'revoked' | 'stopped';

export interface LinkEvents {
  connected: [];
  disconnected: [code: number, willRetry: boolean, retryInMs: number];
  stopped: [reason: StopReason];
  /** The server rejected the credentials (not a revocation); retrying after `retryInMs`. */
  authRejected: [failures: number, retryInMs: number];
  /** Another connection for this device took over; retrying after `retryInMs`. */
  replaced: [times: number, retryInMs: number];
  message: [msg: BackendToAgent];
  log: [level: 'info' | 'warn' | 'error', msg: string];
}

/**
 * Outbound, authenticated WebSocket to the Pocket Agent API. Reconnects forever with backoff,
 * except when the server says this device was revoked. Rejected credentials and "replaced by
 * another connection" are retried with a growing wait (never a tight loop, never giving up).
 */
export class AgentLink extends EventEmitter<LinkEvents> {
  private ws: WebSocket | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;
  private authFailures = 0;
  private replacedTimes = 0;
  private openedAt = 0;
  private secret: string;

  constructor(private readonly opts: LinkOptions) {
    super();
    this.secret = opts.secret;
  }

  /** Last sign-in was rejected (and not yet accepted again). */
  get authProblem(): boolean {
    return this.authFailures > 0;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.finish('stopped');
    this.ws?.close(1000, 'agent stopping');
  }

  private finish(reason: StopReason): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.clearHeartbeat();
    this.emit('stopped', reason);
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Sends now if connected; returns false otherwise (callers keep their own retry queue). */
  send(msg: unknown): boolean {
    if (!this.isOpen) return false;
    this.ws!.send(JSON.stringify(msg));
    return true;
  }

  private connect(): void {
    const { apiUrl, deviceId } = this.opts;
    const ws = new WebSocket(wsUrlFor(apiUrl), {
      headers: { authorization: deviceAuthHeader(deviceId, this.secret) },
      maxPayload: MAX_FRAME_BYTES,
      handshakeTimeout: 15_000,
    });
    this.ws = ws;
    let authRejected = false;

    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode !== 401) {
        res.resume();
        ws.terminate();
        return;
      }
      let body = '';
      let decided = false;
      const decide = () => {
        if (decided) return;
        decided = true;
        clearTimeout(giveUp);
        if (body.includes('device_revoked')) this.finish('revoked');
        else authRejected = true;
        ws.terminate();
      };
      // A body that never ends must not leave the link waiting forever.
      const giveUp = setTimeout(decide, 5_000);
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', decide);
      res.on('error', decide);
    });

    ws.on('open', () => {
      this.attempt = 0;
      this.authFailures = 0;
      this.openedAt = Date.now();
      this.emit('connected');
      this.send(
        createEvent(
          'device.connected',
          { agentVersion: this.opts.agentVersion, platform: this.opts.platform, hostname: os.hostname() },
          { deviceId },
        ),
      );
      const every = this.opts.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
      lastHeard = Date.now();
      let lastTick = Date.now();
      this.heartbeat = setInterval(() => {
        // The timer fired far too late: the PC was asleep. The connection is almost certainly
        // gone; reconnect now instead of waiting for three silent intervals.
        const late = Date.now() - lastTick > every * 2 + 5_000;
        lastTick = Date.now();
        if (late) {
          this.emit('log', 'warn', 'woke from sleep; reconnecting');
          ws.terminate();
          return;
        }
        // Half-open connection (e.g. Wi-Fi dropped silently): the server acks every heartbeat and
        // pings every 15s, so silence for 3 intervals means the link is dead. Reconnect.
        if (Date.now() - lastHeard > every * 3) {
          this.emit('log', 'warn', 'no response from server; reconnecting');
          ws.terminate();
          return;
        }
        this.send(
          createEvent(
            'device.heartbeat',
            { activeSessions: this.opts.activeSessions?.() ?? 0 },
            { deviceId },
          ),
        );
      }, every);
    });

    let lastHeard = Date.now();
    ws.on('ping', () => (lastHeard = Date.now()));
    ws.on('pong', () => (lastHeard = Date.now()));

    ws.on('message', (data) => {
      lastHeard = Date.now();
      let parsed;
      try {
        parsed = BackendToAgent.safeParse(JSON.parse(data.toString()));
      } catch {
        return this.emit('log', 'warn', 'ignored non-JSON message from server');
      }
      if (!parsed.success) return this.emit('log', 'warn', 'ignored off-contract message from server');
      this.emit('message', parsed.data);
    });

    ws.on('error', (err) => this.emit('log', 'warn', `connection error: ${err.message}`));

    ws.on('close', (code) => {
      this.clearHeartbeat();
      if (code === WS_CLOSE.REVOKED) this.finish('revoked');
      if (this.stopped) {
        this.emit('disconnected', code, false, 0);
        return;
      }
      let delay: number;
      if (authRejected) {
        delay = step(this.opts.authBackoffMs ?? AUTH_BACKOFF, this.authFailures++);
        this.emit('authRejected', this.authFailures, delay);
      } else if (code === WS_CLOSE.REPLACED) {
        if (this.openedAt && Date.now() - this.openedAt > REPLACED_RESET_MS) this.replacedTimes = 0;
        delay = step(this.opts.replacedBackoffMs ?? REPLACED_BACKOFF, this.replacedTimes++);
        this.emit('replaced', this.replacedTimes, delay);
      } else {
        const { baseMs, maxMs } = this.opts.backoff ?? { baseMs: 1_000, maxMs: 30_000 };
        // Never retry instantly in a tight loop: at least 250ms.
        delay = Math.max(250, backoffDelay(this.attempt++, baseMs, maxMs));
      }
      this.openedAt = 0;
      this.emit('disconnected', code, true, delay);
      this.retry = setTimeout(() => {
        if (!authRejected || !this.opts.reloadSecret) return this.connect();
        void this.opts
          .reloadSecret()
          .then((s) => {
            if (s) this.secret = s;
          })
          .catch(() => undefined)
          .finally(() => {
            if (!this.stopped) this.connect();
          });
      }, delay);
    });
  }
}
