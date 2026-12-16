#!/usr/bin/env node
// Pocket Agent MCP bridge: the MCP server a coding agent launches (over stdio) for one Pocket
// Agent integration. It relays each JSON-RPC message to the gateway in the running Local Agent
// (127.0.0.1 + the per-run token in the agent's state directory) and writes the answers back.
//
//   node mcp-bridge.js --home <agent state dir> --integration <id> --agent <provider id> [--session <ref>]
//   node mcp-bridge.js --home <dir> --terminal|--connect|--connected --agent <provider id> --session <ref>
//
// --session: the chat's random reference, so an approval this call needs shows in that chat.
// --connect: Pocket Agent's own server (suggest_connector). --connected: the chat's `pa_connected` server, whose
// tools grow when a connection is made during the chat; it asks the gateway every second whether they did, and
// then tells the agent (notifications/tools/list_changed).
//
// Rules:
// - Node built-ins only, so it starts fast.
// - It holds no secrets and makes no decisions: the gateway checks the agent, the tool's policy
//   and asks the user. The agent's config carries only this command line.
// - stdout carries MCP messages only; diagnostics go to stderr.
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const home = arg('home');
const integration = arg('integration');
const terminal = process.argv.includes('--terminal');
const connect = process.argv.includes('--connect');
const connected = process.argv.includes('--connected');
/** Servers of Pocket Agent itself (no integration): they need the chat's reference. */
const own = terminal || connect || connected;
const agent = arg('agent');
const session = arg('session');
/** A workflow run's bridge (docs/workflow-scheduler-plan.md §2.1): its run token and server. */
const runToken = arg('run');
const runServer = arg('server');
const isRun = runToken !== undefined;
/** A tool call may wait for the user's decision on their phone. */
const CALL_TIMEOUT_MS = 16 * 60_000;
const MAX_LINE = 8 * 1024 * 1024;

if (
  !home ||
  !agent ||
  (isRun
    ? !/^[A-Za-z0-9_-]{32,64}$/.test(runToken) || !runServer || !/^[a-z][a-z0-9_]{1,31}$/.test(runServer)
    : own
      ? !session
      : !integration || !/^[a-z][a-z0-9_]{1,31}$/.test(integration)) ||
  (session !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(session))
) {
  process.stderr.write('usage: mcp-bridge --home <dir> --integration <id> --agent <provider>\n');
  process.exit(2);
}

type Message = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const pending = new Map<string | number, AbortController>();

function write(msg: object): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function errorReply(id: Message['id'], message: string, code = -32000): void {
  if (id === undefined || id === null) return;
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

/** Re-read on every message: the agent may have restarted (new port and token). */
function endpoint(): { port: number; token: string } | null {
  try {
    const e = JSON.parse(readFileSync(path.join(home!, 'ingest.json'), 'utf8')) as {
      port?: unknown;
      token?: unknown;
    };
    return typeof e.port === 'number' && typeof e.token === 'string'
      ? { port: e.port, token: e.token }
      : null;
  } catch {
    return null;
  }
}

function relay(msg: Message, raw: string): void {
  const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
  // The agent gave up on a request: stop waiting for it (the gateway sees the closed request).
  if (msg.method === 'notifications/cancelled') {
    const target = msg.params?.['requestId'];
    if (typeof target === 'string' || typeof target === 'number') pending.get(target)?.abort();
    return;
  }
  const ep = endpoint();
  if (!ep) {
    if (isRequest)
      errorReply(msg.id, 'Pocket Agent is not running on this PC. Start it with: pocket-agent start');
    return;
  }
  const abort = new AbortController();
  if (isRequest) pending.set(msg.id!, abort);
  const body = Buffer.from(raw, 'utf8');
  const req = request(
    {
      host: '127.0.0.1',
      port: ep.port,
      method: 'POST',
      path: isRun
        ? `/run/${runServer}/bridge`
        : terminal
          ? '/terminal/bridge'
          : connect
            ? '/connect/bridge'
            : connected
              ? '/connected/bridge'
              : `/mcp/${integration}`,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'x-pocket-agent-token': ep.token,
        'x-pocket-agent-agent': agent,
        ...(session ? { 'x-pocket-agent-session': session } : {}),
        ...(isRun ? { 'x-pocket-agent-run': runToken } : {}),
      },
      signal: abort.signal,
      timeout: CALL_TIMEOUT_MS,
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        pending.delete(msg.id!);
        if (!isRequest) return;
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 200) {
          try {
            write(JSON.parse(text) as object);
            return;
          } catch {
            // fall through
          }
        }
        errorReply(
          msg.id,
          res.statusCode === 403
            ? 'Pocket Agent refused the bridge (restart the chat)'
            : `Pocket Agent error (${res.statusCode})`,
        );
      });
    },
  );
  req.on('timeout', () => req.destroy(new Error('timed out')));
  req.on('error', (err) => {
    pending.delete(msg.id!);
    if (isRequest && !abort.signal.aborted)
      errorReply(msg.id, `Pocket Agent is not reachable: ${err.message}`);
  });
  req.end(body);
}

/**
 * `pa_connected`: the tool list's version, asked every second once the agent is ready. When it grows, the agent is
 * told to list the tools again. The first answer only sets where it starts (the agent just listed them).
 */
let watching = false;
function watchTools(): void {
  if (watching) return;
  watching = true;
  let seen: number | null = null;
  const ask = () => {
    const ep = endpoint();
    if (!ep) return;
    const req = request(
      {
        host: '127.0.0.1',
        port: ep.port,
        method: 'GET',
        path: '/connected/version',
        headers: {
          'x-pocket-agent-token': ep.token,
          'x-pocket-agent-agent': agent,
          'x-pocket-agent-session': session,
        },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return;
          try {
            const v = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { version?: unknown }).version;
            if (typeof v !== 'number') return;
            if (seen !== null && v > seen)
              write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
            seen = seen === null ? v : Math.max(seen, v);
          } catch {
            // the next one
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => undefined);
    req.end();
  };
  ask();
  setInterval(ask, 1000).unref();
}

createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on('line', (line) => {
    if (!line.trim()) return;
    if (line.length > MAX_LINE) return;
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    // Batches are not part of current MCP; answer each element.
    if (Array.isArray(msg)) {
      for (const m of msg as Message[]) relay(m, JSON.stringify(m));
      return;
    }
    if (connected && msg.method === 'notifications/initialized') watchTools();
    relay(msg, line);
  })
  .on('close', () => {
    for (const a of pending.values()) a.abort();
    // Let in-flight writes finish, then exit.
    setTimeout(() => process.exit(0), 50).unref();
  });
