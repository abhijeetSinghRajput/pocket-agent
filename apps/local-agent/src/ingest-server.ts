import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { ShellOwner } from '@pocket-agent/protocol';
import type { ShellInfo } from './shells.js';
import { parseShellKind, type ShellKind } from './shell-kind.js';

const MAX_BODY = 1024 * 1024;

export interface IngestHandlers {
  /** Returns hook output for Claude Code (only ever for Stop), or undefined to stay silent. */
  hook(payload: Record<string, unknown>): object | undefined | Promise<object | undefined>;
  reloadPolicy(focus?: string): Promise<void>;
  /** A workflow run's MCP bridge (`/run/<server>/bridge`). */
  runBridge?(server: string, token: string, msg: unknown, signal: AbortSignal): Promise<object | null>;
  listSessions(): unknown;
  startSession(body: {
    projectPath: string;
    prompt: string;
    model?: string;
  }): Promise<{ externalSessionId: string }>;
  stopSession(externalSessionId: string): Promise<boolean>;
  /** Live state for `pocket-agent status` / `connect` / `doctor`. */
  status?(): {
    connected: boolean;
    version: string;
    authProblem?: boolean;
    /** Hosted chats (see AgentService.chatsStatus). */
    chats?: { running: string[]; claimed: string[]; known: string[]; missing: string[] };
  };
  /** A clean shutdown asked for by `pocket-agent stop` / the supervisor (answered before it starts). */
  shutdown?(opts: { keepChats: boolean }): void;
  /**
   * MCP integrations: one JSON-RPC message from the stdio bridge for an integration, on behalf
   * of an agent (null for notifications); and re-reading / listing them for the CLI.
   */
  mcp?(
    integration: string,
    agent: string,
    message: Record<string, unknown>,
    signal: AbortSignal,
    sessionRef?: string,
  ): Promise<object | null>;
  terminalBridge?(agent: string, message: Record<string, unknown>, sessionRef?: string): object | null;
  /** Pocket Agent's own server (`pocket_agent`: suggest_connector) and the chat's `pa_connected`. */
  connect?: {
    message(
      agent: string,
      ref: string,
      msg: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<object | null>;
    connected(
      agent: string,
      ref: string,
      msg: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<object | null>;
    version(agent: string, ref: string): number;
  };
  reloadIntegrations?(): Promise<void>;
  listIntegrations?(): Promise<unknown>;
  /** Chat approvals for `pocket-agent mcp grants` (memory of the running agent only). */
  listGrants?(): unknown;
  revokeGrants?(id?: string): number;
  /** Live shells, for `pocket-agent shell` (see shells.ts). */
  shells?: {
    start(
      command: string,
      cwd: string,
      claim: { owner?: unknown; launchRef?: unknown; shell?: ShellKind },
    ): ShellInfo | null;
    resolveOwner?(owner: ShellOwner): ShellOwner | null;
    list(owner?: ShellOwner): ShellInfo[];
    read(
      id: string,
      from: number,
      owner?: ShellOwner,
    ): { info: ShellInfo; offset: number; text: string; next: number } | null;
    stop(id: string, owner?: ShellOwner): Promise<boolean>;
  };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Local endpoint for the hook relay and the `pocket-agent` CLI. Never reachable from the network or
 * from web pages:
 * - binds 127.0.0.1 only, random port
 * - requires a per-run random token (stored in the user-only agent state dir)
 * - rejects requests carrying Origin / Sec-Fetch-* (i.e. sent by a browser) — blocks CSRF
 * - rejects unexpected Host headers — blocks DNS rebinding
 */
export class IngestServer {
  private server: Server | null = null;
  private readonly token = randomBytes(32).toString('base64url');
  port = 0;

  constructor(
    private readonly home: string,
    private readonly handlers: IngestHandlers,
  ) {}

  get endpointFile(): string {
    return path.join(this.home, 'ingest.json');
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    await writeFile(
      this.endpointFile,
      JSON.stringify({ port: this.port, token: this.token, pid: process.pid }),
      {
        encoding: 'utf8',
        mode: 0o600,
      },
    );
  }

  async stop(): Promise<void> {
    // Only our own file: another agent may have started since (and written its own).
    const current = await readFile(this.endpointFile, 'utf8').catch(() => '');
    try {
      if ((JSON.parse(current) as { pid?: number }).pid === process.pid)
        await rm(this.endpointFile, { force: true });
    } catch {
      /* not ours, or gone */
    }
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  private authorized(req: IncomingMessage): boolean {
    // Browsers always send Origin (on POST) and Sec-Fetch-Site; Node's fetch sends neither.
    // (Not Sec-Fetch-Mode: Node's fetch sends that one too.)
    if (req.headers.origin || req.headers['sec-fetch-site']) return false;
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false;
    const presented = Buffer.from(String(req.headers['x-pocket-agent-token'] ?? ''));
    const expected = Buffer.from(this.token);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      if (!this.authorized(req)) return send(403, { error: 'forbidden' });
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (req.method === 'POST' && url.pathname === '/hook') {
        const body = await readJson(req);
        // Usually immediate; a PermissionRequest held for a phone decision resolves later.
        const output = await this.handlers.hook(body);
        return output ? send(200, output) : send(204);
      }
      if (req.method === 'POST' && url.pathname === '/policy/reload') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const focus = typeof body['focus'] === 'string' ? body['focus'].slice(0, 1024) : undefined;
        await this.handlers.reloadPolicy(focus);
        return send(204);
      }
      if (req.method === 'POST' && url.pathname === '/shutdown' && this.handlers.shutdown) {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        send(202, { stopping: true });
        const keepChats = body['keepChats'] === true;
        setImmediate(() => this.handlers.shutdown!({ keepChats }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return this.handlers.status ? send(200, this.handlers.status()) : send(404, { error: 'not_found' });
      }
      if (req.method === 'GET' && url.pathname === '/sessions')
        return send(200, this.handlers.listSessions());
      if (req.method === 'POST' && url.pathname === '/sessions') {
        const b = await readJson(req);
        if (typeof b['projectPath'] !== 'string' || typeof b['prompt'] !== 'string' || !b['prompt'].trim()) {
          return send(400, { error: 'projectPath and prompt are required' });
        }
        const r = await this.handlers.startSession({
          projectPath: b['projectPath'],
          prompt: b['prompt'],
          ...(typeof b['model'] === 'string' ? { model: b['model'] } : {}),
        });
        return send(201, r);
      }
      const run = /^\/run\/([a-z][a-z0-9_]{1,31})\/bridge$/.exec(url.pathname);
      if (req.method === 'POST' && run && this.handlers.runBridge) {
        // A workflow run's bridge: the run token names the run and its frozen policy.
        const token = String(req.headers['x-pocket-agent-run'] ?? '');
        if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return send(400, { error: 'run token required' });
        const body = await readJson(req);
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) abort.abort();
        });
        const out = await this.handlers.runBridge(run[1]!, token, body, abort.signal);
        return out ? send(200, out) : send(204);
      }
      const mcp = /^\/mcp\/([a-z][a-z0-9_]{1,31})$/.exec(url.pathname);
      if (req.method === 'POST' && url.pathname === '/terminal/bridge' && this.handlers.terminalBridge) {
        const agent = String(req.headers['x-pocket-agent-agent'] ?? '');
        const ref = String(req.headers['x-pocket-agent-session'] ?? '');
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(agent) || !/^[A-Za-z0-9_-]{8,64}$/.test(ref))
          return send(400, { error: 'valid agent and session reference required' });
        const out = this.handlers.terminalBridge(agent, await readJson(req), ref);
        return out ? send(200, out) : send(204);
      }
      const own = /^\/(connect\/bridge|connected\/bridge|connected\/version)$/.exec(url.pathname);
      if (own && this.handlers.connect) {
        const agent = String(req.headers['x-pocket-agent-agent'] ?? '');
        const ref = String(req.headers['x-pocket-agent-session'] ?? '');
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(agent) || !/^[A-Za-z0-9_-]{8,64}$/.test(ref))
          return send(400, { error: 'valid agent and session reference required' });
        if (own[1] === 'connected/version' && req.method === 'GET')
          return send(200, { version: this.handlers.connect.version(agent, ref) });
        if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' });
        const body = await readJson(req);
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) abort.abort();
        });
        const out =
          own[1] === 'connect/bridge'
            ? await this.handlers.connect.message(agent, ref, body, abort.signal)
            : await this.handlers.connect.connected(agent, ref, body, abort.signal);
        return out ? send(200, out) : send(204);
      }
      if (req.method === 'POST' && mcp && this.handlers.mcp) {
        const agent = String(req.headers['x-pocket-agent-agent'] ?? '');
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(agent)) return send(400, { error: 'agent header required' });
        const ref = String(req.headers['x-pocket-agent-session'] ?? '');
        if (ref && !/^[A-Za-z0-9_-]{8,64}$/.test(ref)) return send(400, { error: 'bad session reference' });
        const body = await readJson(req);
        // The agent gave up (closed the bridge): stop waiting on its behalf.
        const abort = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) abort.abort();
        });
        const out = await this.handlers.mcp(mcp[1]!, agent, body, abort.signal, ref || undefined);
        return out ? send(200, out) : send(204);
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/integrations/reload' &&
        this.handlers.reloadIntegrations
      ) {
        await this.handlers.reloadIntegrations();
        return send(204);
      }
      if (req.method === 'GET' && url.pathname === '/integrations' && this.handlers.listIntegrations) {
        return send(200, await this.handlers.listIntegrations());
      }
      if (req.method === 'GET' && url.pathname === '/integrations/grants' && this.handlers.listGrants) {
        return send(200, { grants: this.handlers.listGrants() });
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/integrations/grants/revoke' &&
        this.handlers.revokeGrants
      ) {
        const body = (await readJson(req).catch(() => ({}))) as { id?: unknown };
        const id = typeof body.id === 'string' && body.id.length <= 64 ? body.id : undefined;
        return send(200, { revoked: this.handlers.revokeGrants(id) });
      }
      const shells = this.handlers.shells;
      const shell = /^\/shells\/(sh_[\w-]{6,40})(\/stop)?$/.exec(url.pathname);
      // A plain local CLI is the device console. An explicit claim always scopes the lookup.
      let owner: ShellOwner | undefined;
      if (shells && (shell || (req.method === 'GET' && url.pathname === '/shells'))) {
        const claim = url.searchParams.get('owner');
        if (claim !== null) {
          let input: unknown;
          try {
            input = JSON.parse(claim);
          } catch {
            return send(404, { error: 'shell_owner_unavailable' });
          }
          const parsed = ShellOwner.safeParse(input);
          owner = parsed.success ? (shells.resolveOwner?.(parsed.data) ?? undefined) : undefined;
          if (!owner) return send(404, { error: 'shell_owner_unavailable' });
        }
      }
      if (shells && url.pathname === '/shells') {
        if (req.method === 'GET') return send(200, shells.list(owner));
        if (req.method === 'POST') {
          const b = await readJson(req);
          const command = typeof b['command'] === 'string' ? b['command'].trim() : '';
          const cwd = typeof b['cwd'] === 'string' ? b['cwd'] : '';
          if (
            (!command && typeof b['launchRef'] !== 'string') ||
            command.length > 2000 ||
            !cwd ||
            !path.isAbsolute(cwd)
          )
            return send(400, { error: 'command and an absolute cwd are required' });
          const shell = parseShellKind(b['shell']);
          const started = shells.start(command, cwd, {
            owner: b['owner'],
            launchRef: b['launchRef'],
            ...(shell ? { shell } : {}),
          });
          return started ? send(201, started) : send(404, { error: 'shell_owner_unavailable' });
        }
      }
      if (shells && shell) {
        if (req.method === 'POST' && shell[2]) return send((await shells.stop(shell[1]!, owner)) ? 204 : 409);
        if (req.method === 'GET' && !shell[2]) {
          const from = Number(url.searchParams.get('from') ?? 0);
          const out = shells.read(shell[1]!, Number.isFinite(from) && from >= 0 ? from : 0, owner);
          return out ? send(200, out) : send(404, { error: 'not_found' });
        }
      }
      const stop = /^\/sessions\/([\w-]{1,200})\/stop$/.exec(url.pathname);
      if (req.method === 'POST' && stop) {
        return send((await this.handlers.stopSession(stop[1]!)) ? 204 : 404);
      }
      send(404, { error: 'not_found' });
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof HttpError) send(err.status, { error: err.message });
      else send(500, { error: 'internal_error' });
    }
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'payload too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
