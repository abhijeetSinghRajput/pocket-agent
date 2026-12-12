import type { RequestKind } from '@pocket-agent/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type ElicitRequest,
  type ElicitResult,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { builtinFor } from '@pocket-agent/core';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { BUILTIN_SERVERS } from './builtin-servers.js';
import type { IntegrationConfig } from './config.js';
import { NeedsAuthError, type FetchFn } from './google-oauth.js';
import { guardedFetch, type Resolver } from './net-guard.js';

/**
 * One connection from the gateway to one upstream MCP server (stdio, Streamable HTTP or legacy
 * SSE), shared by every chat that uses the integration. Connects on first use, keeps the tool
 * list, reconnects after a drop (with back-off after failures), and closes a stdio server that
 * has been idle a while.
 *
 * A tools/call is never retried after a lost connection: it may already have run (an email sent
 * twice is worse than an error).
 */

export type UpstreamState = 'disabled' | 'idle' | 'connecting' | 'ready' | 'needs_auth' | 'error';

export interface UpstreamStatus {
  state: UpstreamState;
  error?: string;
  /** When the next connection attempt is allowed (after failures). */
  retryAt?: number;
  protocolVersion?: string;
  server?: { name: string; version: string };
  /** The server's own icons (serverInfo.icons), validated later by the gateway before use. */
  serverIcons?: { src: string; mimeType?: string; sizes?: string[]; theme?: 'light' | 'dark' }[];
  tools?: Tool[];
  /**
   * The tools from an earlier connection (this run, or saved on disk), shown while there is no live list.
   * Display only: calls and policies always use a fresh `tools` list.
   */
  lastTools?: Tool[];
  connectedAt?: number;
  /** The last authentication answer from the server (400/401/403): mapped for the app, never shown raw. */
  authSignal?: { status: number; wwwAuthenticate: string | null; body: string };
}

/** What a tool call was for, so a confirmation prompt from the server can be tied to it. */
export interface CallContext {
  tool: string;
  args: Record<string, unknown>;
  /** Set by the gateway when the user already approved this exact call. */
  approvedByUser: boolean;
  /** Who made the call and from which chat, so a server's question reaches the right chat. */
  agent?: string;
  sessionRef?: string;
  pinnedAccessToken?: string;
  signal?: AbortSignal;
}

/** Answers a confirmation (MCP elicitation) the server sends during a call. */
export type ElicitationHandler = (
  prompt: ElicitRequest['params'],
  call: CallContext | undefined,
) => Promise<ElicitResult>;

export interface UpstreamDeps {
  /** Secret values by name (env vars or header values), from the vault. */
  secrets: () => Promise<Record<string, string>>;
  /** Bearer token for Google sign-in and generic sign-in (Milestone 6) integrations. */
  accessToken?: () => Promise<string | null>;
  /** Called when the server rejected the bearer token, before one retry. */
  invalidateToken?: () => Promise<void>;
  onElicitation: ElicitationHandler;
  /** Tests: the DNS resolver of the network guard. */
  resolver?: Resolver;
  /** Every fresh tool list, before it is used (tool fingerprints, plan §9.4). */
  onTools?: (tools: Tool[]) => void;
  /** The connection's state changed in a background check (the app's mirror should follow). */
  onStatus?: () => void;
  /**
   * An authentication challenge (401, or 403) on any request (M8.3): initialize, tools/list, tools/call, the
   * stream. Not awaited: a call never waits for re-discovery.
   */
  onAuthChallenge?: (c: { status: number; wwwAuthenticate: string | null; requestKind: RequestKind }) => void;
  fetch?: FetchFn;
  log?: (level: 'info' | 'warn', msg: string) => void;
  now?: () => number;
  /** Tests: replace the transport. */
  makeTransport?: (config: IntegrationConfig) => Promise<Transport>;
  clientVersion?: string;
  /** Stdio servers unused this long are closed (they start again on the next use). */
  idleMs?: number;
}

const CONNECT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;
/** A call may wait on the user's decision on their phone. */
const CALL_TIMEOUT_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 60_000;
/** Automatic reconnects after failures wait at most this long between attempts. */
const MAX_AUTO_RETRY_MS = 5 * 60_000;

export class Upstream {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private status_: UpstreamStatus;
  private failures = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private inflight = 0;
  private stderrTail = '';
  private readonly calls = new AsyncLocalStorage<CallContext>();
  /** Calls in progress, for prompts that arrive outside the call's async context (2025-era servers). */
  private readonly active = new Set<CallContext>();
  private secretValues: string[] = [];
  private guarded: FetchFn | null = null;
  /** Set when sign-in failed inside the transport (the SDK wraps that error). */
  private authFailure: Error | null = null;
  /** The last 400/401/403 answer (status, challenge, start of the body), cleared by a success. */
  private authSignal: UpstreamStatus['authSignal'] | null = null;
  /** The background check in progress: every caller (sign-in, start-up, Test) shares it. */
  private checking: Promise<UpstreamStatus> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  /** Keep this connection up by itself: connect now, and again after a drop or a failure (with back-off). */
  private auto = false;
  /** Bumped by every close: a connection that finishes after it was closed is thrown away. */
  private generation = 0;

  constructor(
    private config: IntegrationConfig,
    private readonly deps: UpstreamDeps,
  ) {
    this.status_ = { state: config.enabled ? 'idle' : 'disabled' };
  }

  get id(): string {
    return this.config.id;
  }

  /** The server built into the PC agent this connection runs, by its registry template (never by URL alone). */
  private get builtin() {
    const t = this.config.transport;
    if (t.type === 'stdio' || this.config.auth.kind !== 'google') return null;
    return builtinFor({ template: this.config.template ?? null, url: t.url })?.id ?? null;
  }

  status(): UpstreamStatus {
    const s = structuredClone(this.status_);
    if (this.authSignal) s.authSignal = { ...this.authSignal };
    return s;
  }

  /** The tools to show without a live list (an earlier connection's, or saved ones). */
  private kept(): Pick<UpstreamStatus, 'lastTools'> {
    const t = this.status_.tools ?? this.status_.lastTools;
    return t ? { lastTools: t } : {};
  }

  /** Tools saved by an earlier run, shown until the server is listed again. */
  seedTools(tools: Tool[]): void {
    if (!this.status_.tools && !this.status_.lastTools) this.status_ = { ...this.status_, lastTools: tools };
  }

  /** Whether this connection keeps itself up (remote servers in the running PC agent). */
  setAutoConnect(on: boolean): void {
    this.auto = on;
    if (!on) this.clearRetry();
  }

  /**
   * Connects and lists the tools now, in the background. One check at a time: a sign-in, start-up and the Test
   * button all share it. `force` ignores a back-off (the user asked, or the credentials are new).
   */
  check(force = false): Promise<UpstreamStatus> {
    if (force && !this.client && this.status_.retryAt) {
      const { retryAt: _skip, ...rest } = this.status_;
      this.status_ = rest;
    }
    if (this.checking) return this.checking;
    this.clearRetry();
    const p = (async () => {
      try {
        await this.tools(true);
      } catch {
        // the status says what went wrong
      }
      this.scheduleRetry();
      this.deps.onStatus?.();
      return this.status();
    })().finally(() => {
      if (this.checking === p) this.checking = null;
    });
    this.checking = p;
    // "Connecting…" right away.
    this.deps.onStatus?.();
    return p;
  }

  /** Starts a check unless it is turned off; never throws. */
  warm(force = false): void {
    if (!this.config.enabled) return;
    void this.check(force);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** After a failure that may pass (network, server down): try again later, waiting longer each time. */
  private scheduleRetry(delayMs?: number): void {
    if (!this.auto || !this.config.enabled || this.retryTimer) return;
    if (delayMs === undefined) {
      if (this.status_.state !== 'error' || this.client) return;
      const backoff = Math.min(MAX_AUTO_RETRY_MS, 2000 * 2 ** Math.max(0, this.failures - 1));
      delayMs = Math.max(backoff, (this.status_.retryAt ?? 0) - this.now());
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.check();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /** New configuration: drops the connection if anything that matters for it changed. True when it did. */
  async reconfigure(config: IntegrationConfig): Promise<boolean> {
    const reconnect =
      JSON.stringify([config.transport, config.secrets, config.auth]) !==
      JSON.stringify([this.config.transport, this.config.secrets, this.config.auth]);
    this.config = config;
    if (!config.enabled) {
      await this.close();
      this.status_ = { state: 'disabled', ...this.kept() };
      return false;
    }
    if (reconnect) {
      await this.close();
      this.failures = 0;
      this.status_ = { state: 'idle', ...this.kept() };
      return true;
    }
    if (this.status_.state === 'disabled') {
      this.status_ = { state: 'idle', ...this.kept() };
      return true;
    }
    return false;
  }

  /** The server's tools (connecting first if needed). */
  async tools(refresh = false): Promise<Tool[]> {
    const client = await this.ensure();
    if (!refresh && this.status_.tools) return this.status_.tools;
    return this.track(async () => {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      // Servers may page their tool list.
      for (let page = 0; page < 20; page++) {
        const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: LIST_TIMEOUT_MS });
        tools.push(...r.tools);
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      this.status_.tools = tools;
      this.deps.onTools?.(tools);
      return tools;
    });
  }

  /** Runs a tool. Prompts the server sends meanwhile go to `onElicitation` with this call's context. */
  async call(
    tool: string,
    args: Record<string, unknown>,
    approvedByUser: boolean,
    signal?: AbortSignal,
    caller: { agent?: string; sessionRef?: string; pinnedAccessToken?: string } = {},
  ): Promise<CallToolResult> {
    const client = await this.ensure();
    const ctx: CallContext = { tool, args, approvedByUser, ...caller, ...(signal ? { signal } : {}) };
    this.active.add(ctx);
    try {
      const result = await this.track(() =>
        this.calls.run(
          ctx,
          () =>
            client.callTool(
              { name: tool, arguments: args },
              { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
            ) as Promise<CallToolResult>,
        ),
      );
      // A built-in server reports a rejected sign-in as a tool error: the connection needs sign-in all the same.
      if (this.authFailure && this.builtin) throw this.authFailure;
      return result;
    } catch (err) {
      if (this.authFailure) {
        // Signed out since connecting (token revoked, password changed): say so, and start over.
        const failure = this.authFailure;
        await this.close();
        this.status_ = { state: 'needs_auth', error: this.redact(failure.message), ...this.kept() };
        throw new NeedsAuthError(`${this.config.name} needs sign-in: ${this.redact(failure.message)}`);
      }
      // No `cause`: the original error may hold a secret value; only the redacted text goes on.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(this.redact((err as Error).message));
    } finally {
      this.active.delete(ctx);
    }
  }

  /** Forgets earlier failures (new credentials): the next use connects at once. */
  async restart(): Promise<void> {
    await this.close();
    this.failures = 0;
    // What the server said about the old credentials no longer applies.
    this.authSignal = null;
    this.authFailure = null;
    // A check of the old credentials no longer counts: the next one starts fresh.
    this.checking = null;
    this.status_ = { state: this.config.enabled ? 'idle' : 'disabled', ...this.kept() };
  }

  /** Connects now (for `mcp test` and the app's Test button, even during a back-off); resolves with the status. */
  test(): Promise<UpstreamStatus> {
    return this.check(true);
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.clearRetry();
    this.generation++;
    const c = this.client;
    this.client = null;
    this.connecting = null;
    if (c) await c.close().catch(() => undefined);
    if (this.status_.state === 'ready' || this.status_.state === 'connecting') {
      this.status_ = { state: this.config.enabled ? 'idle' : 'disabled', ...this.kept() };
    }
  }

  private async track<T>(fn: () => Promise<T>): Promise<T> {
    this.inflight++;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      return await fn();
    } finally {
      this.inflight--;
      this.armIdle();
    }
  }

  private armIdle(): void {
    if (this.config.transport.type !== 'stdio' || this.inflight > 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => {
        if (this.inflight === 0) void this.close();
      },
      this.deps.idleMs ?? 15 * 60_000,
    );
    this.idleTimer.unref();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ensure(): Promise<Client> {
    if (!this.config.enabled) return Promise.reject(new Error(`${this.config.name} is turned off`));
    if (this.client) return Promise.resolve(this.client);
    if (this.connecting) return this.connecting;
    if (this.status_.retryAt && this.status_.retryAt > this.now()) {
      const secs = Math.ceil((this.status_.retryAt - this.now()) / 1000);
      return Promise.reject(
        new Error(
          `${this.config.name} is unavailable (${this.status_.error ?? 'error'}); retrying in ${secs}s`,
        ),
      );
    }
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<Client> {
    const generation = this.generation;
    this.status_ = { state: 'connecting', ...this.kept() };
    this.stderrTail = '';
    this.authFailure = null;
    const client = new Client(
      { name: 'pocket-agent-gateway', version: this.deps.clientVersion ?? '0' },
      {
        capabilities: { elicitation: { form: {} } },
        // Speaks MCP 2026-07-28 where the server does (Google's approval prompts need it), 2025 otherwise.
        versionNegotiation: { mode: 'auto', probe: { timeoutMs: 15_000 } },
      },
    );
    client.setRequestHandler('elicitation/create', async (req) => {
      const ctx = this.calls.getStore() ?? (this.active.size === 1 ? [...this.active][0] : undefined);
      try {
        return await this.deps.onElicitation(req.params, ctx);
      } catch (err) {
        this.deps.log?.('warn', `${this.config.id}: confirmation failed: ${(err as Error).message}`);
        return { action: 'decline' };
      }
    });
    try {
      const secrets = await this.deps.secrets();
      this.secretValues = Object.values(secrets).filter((v) => v.length >= 4);
      const transport = await (this.deps.makeTransport ?? ((c) => this.makeTransport(c, secrets)))(
        this.config,
      );
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, 'connecting timed out');
    } catch (err) {
      await client.close().catch(() => undefined);
      if (generation !== this.generation) {
        // No `cause`: the original error may hold a secret value.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`${this.config.name}: connection was reset`);
      }
      throw this.fail(err as Error);
    }
    if (generation !== this.generation) {
      // Closed while connecting (new credentials, turned off): this connection is not the current one.
      await client.close().catch(() => undefined);
      throw new Error(`${this.config.name}: connection was reset`);
    }
    client.onclose = () => {
      if (this.client !== client) return;
      this.client = null;
      const { tools, ...rest } = this.status_;
      this.status_ = {
        ...rest,
        ...(tools ? { lastTools: tools } : {}),
        state: this.config.enabled ? 'idle' : 'disabled',
      };
      this.deps.log?.('info', `${this.config.id}: connection closed`);
      // Dropped by the network or the server: connect again shortly.
      this.scheduleRetry(1000);
      this.deps.onStatus?.();
    };
    client.onerror = (err) => {
      this.deps.log?.('warn', `${this.config.id}: ${this.redact(err.message)}`);
    };
    this.client = client;
    this.failures = 0;
    const server = client.getServerVersion();
    this.status_ = {
      state: 'ready',
      ...this.kept(),
      connectedAt: this.now(),
      ...(client.getNegotiatedProtocolVersion()
        ? { protocolVersion: client.getNegotiatedProtocolVersion()! }
        : {}),
      ...(server ? { server: { name: server.name, version: server.version } } : {}),
      ...(server && Array.isArray((server as { icons?: unknown }).icons)
        ? { serverIcons: (server as { icons: UpstreamStatus['serverIcons'] }).icons!.slice(0, 16) }
        : {}),
    };
    this.authSignal = null;
    return client;
  }

  /** Records a failed connection: needs sign-in, or an error with back-off before the next try. */
  private fail(err: Error): Error {
    const needsAuth =
      err instanceof NeedsAuthError ||
      this.authFailure !== null ||
      /\b401\b|unauthori[sz]ed|invalid[_ ]token/i.test(err.message);
    const detail = this.redact(
      [
        this.authFailure?.message ?? err.message,
        this.stderrTail.trim() ? `server said: ${this.stderrTail.trim().slice(-400)}` : '',
      ]
        .filter(Boolean)
        .join(' — '),
    );
    if (needsAuth) {
      this.status_ = { state: 'needs_auth', error: detail, ...this.kept() };
      return new NeedsAuthError(`${this.config.name} needs sign-in: ${detail}`);
    }
    this.failures++;
    const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (this.failures - 1));
    this.status_ = { state: 'error', error: detail, retryAt: this.now() + backoff, ...this.kept() };
    return new Error(`${this.config.name} could not connect: ${detail}`);
  }

  /** Removes secret values from text that may be shown or logged. */
  redact(text: string): string {
    let out = text;
    for (const v of this.secretValues) out = out.split(v).join('***');
    return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer ***');
  }

  private async makeTransport(
    config: IntegrationConfig,
    secrets: Record<string, string>,
  ): Promise<Transport> {
    const t = config.transport;
    const secretFor = (name: string, prefix?: string) => {
      const v = secrets[name];
      if (v === undefined)
        throw new Error(`the secret "${name}" is not set (pocket-agent mcp secret set ${config.id} ${name})`);
      return `${prefix ?? ''}${v}`;
    };
    if (t.type === 'stdio') {
      // A small default environment (PATH, APPDATA, …), not the agent's whole environment.
      const env: Record<string, string> = { ...getDefaultEnvironment(), ...t.env };
      for (const s of config.secrets) env[s.name] = secretFor(s.name, s.prefix);
      const transport = new StdioClientTransport({
        command: t.command,
        args: t.args,
        env,
        ...(t.cwd ? { cwd: t.cwd } : {}),
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d: Buffer) => {
        this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-2000);
      });
      return transport;
    }
    const staticHeaders: Record<string, string> = { ...t.headers };
    for (const s of config.secrets) {
      // With a sign-in configured, a missing token slot is fine: the sign-in may provide the header.
      if (config.oauth && secrets[s.name] === undefined) continue;
      staticHeaders[s.name] = secretFor(s.name, s.prefix);
    }
    // Remote servers only ever reach public addresses (plan §9.2), unless the CLI allowed private ones.
    const baseFetch =
      this.deps.fetch ??
      (config.allowPrivateNetwork ? fetch : (this.guarded ??= guardedFetch(this.deps.resolver)));
    const authed: FetchFn = async (input, init) => {
      const pinned = this.calls.getStore()?.pinnedAccessToken;
      const send = async () => {
        const headers = new Headers(init?.headers);
        for (const [k, v] of Object.entries(staticHeaders)) headers.set(k, v);
        if ((config.auth.kind === 'google' || config.oauth) && this.deps.accessToken) {
          const token =
            pinned ??
            (await this.deps.accessToken().catch((err: Error) => {
              if (err instanceof NeedsAuthError) this.authFailure = err;
              throw err;
            }));
          if (token) headers.set('authorization', `Bearer ${token}`);
        }
        return baseFetch(input, { ...init, headers });
      };
      let res = await send();
      // An expired or revoked Google token: refresh once. The server rejected the request
      // before doing anything, so sending it again is safe.
      if (
        res.status === 401 &&
        !pinned &&
        (config.auth.kind === 'google' || config.oauth) &&
        this.deps.invalidateToken
      ) {
        await this.deps.invalidateToken();
        res = await send();
      }
      if (res.status === 401) this.authFailure ??= new NeedsAuthError('the server rejected the credentials');
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const body = await res
          .clone()
          .text()
          .then((t) => this.redact(t).slice(0, 300))
          .catch(() => '');
        this.authSignal = { status: res.status, wwwAuthenticate: res.headers.get('www-authenticate'), body };
        if (res.status !== 400) {
          try {
            this.deps.onAuthChallenge?.({
              status: res.status,
              wwwAuthenticate: res.headers.get('www-authenticate'),
              requestKind: requestKindOf(init),
            });
          } catch {
            /* reporting never breaks the request */
          }
        }
      } else if (res.ok) {
        this.authSignal = null;
      }
      return res;
    };
    const builtin = this.builtin;
    if (builtin) {
      // In process: the server gets only this connection's authenticated fetch (one instance per connection).
      const [client, server] = InMemoryTransport.createLinkedPair();
      await BUILTIN_SERVERS[builtin](authed, this.deps.clientVersion ?? '0').connect(server);
      return client;
    }
    const url = new URL(t.url);
    return t.type === 'http'
      ? new StreamableHTTPClientTransport(url, { fetch: authed })
      : new SSEClientTransport(url, { fetch: authed });
  }
}

/** Which MCP exchange a request is (its JSON-RPC method; a GET is the event stream). */
function requestKindOf(init: RequestInit | undefined): RequestKind {
  if ((init?.method ?? 'GET').toUpperCase() === 'GET') return 'stream';
  try {
    const m =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { method?: unknown }).method : undefined;
    // `server/discover` is the 2026 protocol's handshake (what `initialize` was).
    if (m === 'initialize' || m === 'server/discover') return 'initialize';
    return m === 'tools/list' || m === 'tools/call' ? m : 'other';
  } catch {
    return 'other';
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
