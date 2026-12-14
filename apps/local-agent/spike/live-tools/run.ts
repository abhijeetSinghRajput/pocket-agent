// Live-tools spike driver (docs/connect-in-chat-plan.md, "Live-tools spike"). Not part of the build.
//
//   npx tsx spike/live-tools/run.ts selftest
//   npx tsx spike/live-tools/run.ts <claude|codex|opencode|copilot|cursor|antigravity> [cases] [reps]
//
// Each run: a fresh session in an empty temp folder, the dummy `pa_connected` server (server.mjs) given to the
// agent the way Pocket Agent gives its bridges (claudeServers / codexConfig / acpServers), two short turns, and
// results read from the server's own log. Isolation: no Pocket Agent API, phone, account or real connection;
// Claude without user/project settings (no hooks, no other MCP servers) and without a saved transcript; Codex as
// Pocket Agent's own client (its chats are not followed by the PC agent).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  acpServers,
  claudeServers,
  codexConfig,
  type McpServerSpec,
} from '../../src/integrations/agent-servers.js';
import {
  AppServerClient,
  codexCommand,
  spawnAppServer,
  type Transport,
} from '../../src/providers/codex/rpc.js';
import { spawnAcp } from '../../src/providers/antigravity/sessions.js';
import { antigravityCommand } from '../../src/providers/antigravity/detect.js';
import { copilotCommand, spawnCopilotAcp } from '../../src/providers/copilot/copilot.js';
import { cursorProgram, spawnCursorAcp } from '../../src/providers/cursor/cursor.js';
import { opencodeCommand } from '../../src/providers/opencode/detect.js';
import { spawnOpencodeAcp } from '../../src/providers/opencode/sessions.js';

type Json = Record<string, unknown>;
type Agent = 'claude' | 'codex' | 'opencode' | 'copilot' | 'cursor' | 'antigravity';
type Case = 'positive' | 'negative' | 'live' | 'fallback' | 'reload-same' | 'reload-close';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const SERVER = path.join(HERE, 'server.mjs');
const RESULTS = path.join(HERE, 'results');
const TURN_MS = 5 * 60_000;
const hex = (n: number) => randomBytes(n).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One line as each step starts, so a long run shows where it is. */
const progress = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

// ─── one run's files ──────────────────────────────────────────────────────────

interface Run {
  dir: string;
  cwd: string;
  serverLog: string;
  control: string;
  secret: string;
  log: (ev: string, data?: unknown) => void;
}

function newRun(batch: string, agent: Agent, kase: Case, rep: number): Run {
  const dir = path.join(RESULTS, batch, `${agent}-${kase}-${rep}`);
  mkdirSync(dir, { recursive: true });
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pa-spike-'));
  const driverLog = path.join(dir, 'driver.jsonl');
  return {
    dir,
    cwd,
    serverLog: path.join(dir, 'server.jsonl'),
    control: path.join(dir, 'control.jsonl'),
    secret: hex(4),
    log: (ev, data) => appendFileSync(driverLog, JSON.stringify({ t: Date.now(), ev, data }) + '\n'),
  };
}

function spec(run: Run, name: string, initial: string[] = []): McpServerSpec {
  return {
    name,
    integration: name,
    command: process.execPath,
    args: [
      SERVER,
      '--name',
      name,
      '--log',
      run.serverLog,
      '--control',
      run.control,
      '--secret',
      run.secret,
      ...(initial.length ? ['--initial', initial.join(',')] : []),
    ],
  };
}

const addTool = (run: Run, tool: string) =>
  appendFileSync(run.control, JSON.stringify({ cmd: 'add', tool }) + '\n');

/** Logs every line a transport carries (the agent protocol, both ways). */
function tapped(t: Transport, run: Run, who: string): Transport {
  return {
    write: (line) => {
      run.log(`${who}>`, safeJson(line));
      t.write(line);
    },
    onLine: (l) =>
      t.onLine((line) => {
        run.log(`${who}<`, safeJson(line));
        l(line);
      }),
    onClose: (l) => t.onClose(l),
    close: () => t.close(),
  };
}
const safeJson = (line: string) => {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return line;
  }
};

// ─── drivers ──────────────────────────────────────────────────────────────────

interface Driver {
  version: string;
  start(servers: McpServerSpec[]): Promise<string>;
  prompt(text: string): Promise<string>;
  /** Fallback: the same conversation reopened with these servers (ACP session/load, Codex resume). */
  /** `same`: in the process already running (as Pocket Agent's one app-server / ACP process serves every chat). */
  reload?(servers: McpServerSpec[], same?: boolean | 'close'): Promise<{ sessionId: string; method: string }>;
  /** Fallback (Claude): replace the dynamic server set in the running session. */
  setServers?(servers: McpServerSpec[]): Promise<unknown>;
  close(): Promise<void>;
  /** Asked before a tool call (recorded; only spike tools are allowed). */
  permissionAsks: string[];
}

const cliVersion = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) =>
    execFile(cmd, args, { timeout: 30_000, windowsHide: true, shell: /\.cmd$/i.test(cmd) }, (_e, out) =>
      resolve(
        String(out ?? '')
          .trim()
          .split(/\r?\n/)[0] ?? '',
      ),
    ),
  );

const isSpikeTool = (s: string) => /spike_echo_|base_ping|mcp__pa_|pa_connected|pa_base/.test(s);

/** Claude Code through the Agent SDK, as Pocket Agent runs it, minus the user's settings and transcripts. */
function claudeDriver(run: Run): Driver {
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (!done) {
      if (queue.length) yield queue.shift()!;
      else await new Promise<void>((r) => (wake = r));
    }
  }
  let q: ReturnType<typeof query> | null = null;
  let sessionId = '';
  let turn: { resolve: (s: string) => void; reject: (e: Error) => void } | null = null;
  const d: Driver = {
    version: '',
    permissionAsks: [],
    async start(servers) {
      q = query({
        prompt: input(),
        options: {
          cwd: run.cwd,
          model: 'haiku',
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
          permissionMode: 'default',
          mcpServers: claudeServers(servers),
          env: { ...process.env, POCKET_AGENT_MANAGED_SESSION: '1' },
          canUseTool: async (toolName, toolInput) => {
            d.permissionAsks.push(toolName);
            run.log('permission', { toolName, toolInput });
            return isSpikeTool(toolName)
              ? { behavior: 'allow', updatedInput: toolInput }
              : { behavior: 'deny', message: 'Not allowed in this test.' };
          },
        },
      });
      void (async () => {
        try {
          for await (const m of q!) {
            run.log('claude<', m);
            if (m.type === 'system' && m.subtype === 'init') {
              sessionId = m.session_id;
              d.version = `claude-code ${m.claude_code_version ?? '?'} (model ${m.model})`;
            }
            if (m.type === 'result') {
              const text = 'result' in m ? String(m.result ?? '') : `[${m.subtype}]`;
              turn?.resolve(text);
              turn = null;
            }
          }
        } catch (err) {
          turn?.reject(err as Error);
        }
      })();
      return '';
    },
    prompt(text) {
      return new Promise<string>((resolve, reject) => {
        turn = { resolve, reject };
        queue.push({
          type: 'user',
          message: { role: 'user', content: text },
          parent_tool_use_id: null,
          session_id: sessionId,
        });
        wake?.();
        setTimeout(() => reject(new Error('turn timed out')), TURN_MS);
      }).then((r) => {
        run.log('session', { sessionId });
        return r;
      });
    },
    async setServers(servers) {
      const r = await q!.setMcpServers(claudeServers(servers));
      run.log('setMcpServers', r);
      return r;
    },
    async close() {
      done = true;
      wake?.();
      q?.close?.();
    },
  };
  Object.defineProperty(d, 'sessionId', { get: () => sessionId });
  return d;
}

/** Codex through `codex app-server`, as Pocket Agent runs it (Pocket Agent's own client name and originator). */
function codexDriver(run: Run): Driver {
  let client: AppServerClient | null = null;
  let threadId = '';
  let turn: { resolve: (s: string) => void; reject: (e: Error) => void; text: string } | null = null;
  const d: Driver = {
    version: '',
    permissionAsks: [],
    async start(servers) {
      d.version = await cliVersion(codexCommand(), ['--version']);
      client = await connect();
      const r = await client.request<{ thread: { id: string } }>('thread/start', {
        cwd: run.cwd,
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        config: codexConfig(servers),
      });
      threadId = r.thread.id;
      return threadId;
    },
    async prompt(text) {
      const reply = new Promise<string>((resolve, reject) => {
        turn = { resolve, reject, text: '' };
        setTimeout(() => reject(new Error('turn timed out')), TURN_MS);
      });
      await client!.request('turn/start', {
        threadId,
        input: [{ type: 'text', text, text_elements: [] }],
        effort: 'low',
      });
      return reply;
    },
    async reload(servers, same = false) {
      if (!same) {
        client?.close();
        await sleep(500);
        client = await connect();
      }
      let unsub = '';
      if (same === 'close') {
        const u = await client!.request<{ status?: string }>('thread/unsubscribe', { threadId });
        unsub = `thread/unsubscribe: ${String(u?.status)}, then `;
        run.log('unsubscribe', u);
      }
      const r = await client!.request<{ thread: { id: string } }>('thread/resume', {
        threadId,
        cwd: run.cwd,
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        config: codexConfig(servers),
        excludeTurns: true,
      });
      threadId = r.thread.id;
      return {
        sessionId: threadId,
        method: `${unsub}${same ? 'thread/resume (same app-server process)' : 'thread/resume (new app-server process)'}`,
      };
    },
    async close() {
      client?.close();
    },
  };
  async function connect() {
    const c = new AppServerClient(
      tapped(spawnAppServer(), run, 'codex'),
      {
        notification: (method, params) => {
          if (params['threadId'] !== undefined && params['threadId'] !== threadId) return;
          if (method === 'item/completed') {
            const item = params['item'] as Json | undefined;
            if (item?.['type'] === 'agentMessage' && turn) turn.text = String(item['text'] ?? '');
          }
          if (method === 'turn/completed' && turn) {
            turn.resolve(turn.text);
            turn = null;
          }
          if (method === 'error' && turn && params['willRetry'] !== true) {
            turn.reject(new Error(JSON.stringify(params).slice(0, 300)));
            turn = null;
          }
        },
        request: async (method, params) => {
          d.permissionAsks.push(`${method} ${String(params['serverName'] ?? '')}`);
          run.log('permission', { method, params });
          if (method === 'mcpServer/elicitation/request')
            return isSpikeTool(String(params['serverName'] ?? ''))
              ? { action: 'accept', content: {} }
              : { action: 'decline' };
          throw new Error(`${method} is declined in this test`);
        },
        closed: (reason) => run.log('closed', reason),
      },
      (level, msg) => run.log(`rpc-${level}`, msg),
    );
    await c.initialize('spike');
    return c;
  }
  Object.defineProperty(d, 'sessionId', { get: () => threadId });
  return d;
}

const ACP: Record<'opencode' | 'copilot' | 'cursor' | 'antigravity', () => Transport> = {
  opencode: spawnOpencodeAcp,
  copilot: spawnCopilotAcp,
  cursor: spawnCursorAcp,
  antigravity: spawnAcp,
};

/** An ACP agent (OpenCode, Copilot, Cursor, Antigravity) as Pocket Agent's AcpSessions speaks to it. */
function acpDriver(run: Run, agent: keyof typeof ACP): Driver {
  let client: AppServerClient | null = null;
  let sessionId = '';
  let chunks: string[] = [];
  let loading = false;
  const d: Driver & { capabilities?: unknown } = {
    version: '',
    permissionAsks: [],
    async start(servers) {
      client = await connect();
      const r = await client.request<{ sessionId: string }>(
        'session/new',
        { cwd: run.cwd, mcpServers: acpServers(servers) },
        120_000,
      );
      sessionId = r.sessionId;
      return sessionId;
    },
    async prompt(text) {
      chunks = [];
      const r = await client!.request<{ stopReason?: string }>(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] },
        TURN_MS,
      );
      run.log('stopReason', r?.stopReason);
      return chunks.join('');
    },
    async reload(servers, same = false) {
      if (same) {
        // The running ACP process, the session still loaded in it: no session/resume fallback here.
        let closed = '';
        if (same === 'close') {
          await client!.request('session/close', { sessionId }, 60_000);
          closed = 'session/close, then ';
        }
        loading = true;
        try {
          await client!.request(
            'session/load',
            { sessionId, cwd: run.cwd, mcpServers: acpServers(servers) },
            120_000,
          );
          return { sessionId, method: `${closed}session/load (same ACP process)` };
        } finally {
          loading = false;
        }
      }
      client?.close();
      await sleep(800);
      client = await connect();
      loading = true;
      try {
        try {
          await client.request(
            'session/load',
            { sessionId, cwd: run.cwd, mcpServers: acpServers(servers) },
            120_000,
          );
          return { sessionId, method: 'session/load' };
        } catch (err) {
          // Not a retry of the same thing: Pocket Agent continues these agents with session/resume.
          run.log('session/load failed', (err as Error).message);
          await client.request(
            'session/resume',
            { sessionId, cwd: run.cwd, mcpServers: acpServers(servers) },
            120_000,
          );
          return {
            sessionId,
            method: `session/resume (session/load failed: ${(err as Error).message.slice(0, 120)})`,
          };
        }
      } finally {
        loading = false;
      }
    },
    async close() {
      client?.close();
    },
  };
  async function connect() {
    const c = new AppServerClient(
      tapped(ACP[agent](), run, agent),
      {
        notification: (method, params) => {
          if (method !== 'session/update' || loading) return;
          const u = (params['update'] ?? {}) as Json;
          if (u['sessionUpdate'] === 'agent_message_chunk') {
            const content = (u['content'] ?? {}) as Json;
            if (typeof content['text'] === 'string') chunks.push(content['text']);
          }
        },
        request: async (method, params) => {
          const call = JSON.stringify(params['toolCall'] ?? {});
          d.permissionAsks.push(`${method} ${call.slice(0, 120)}`);
          run.log('permission', { method, params });
          if (method !== 'session/request_permission') throw new Error(`${method} is not supported`);
          const options = (params['options'] as Json[] | undefined) ?? [];
          const pick = (kind: string) => options.find((o) => o['kind'] === kind);
          const allow = isSpikeTool(call) ? pick('allow_once') : undefined;
          const reject = pick('reject_once');
          if (allow) return { outcome: { outcome: 'selected', optionId: allow['optionId'] } };
          if (reject) return { outcome: { outcome: 'selected', optionId: reject['optionId'] } };
          return { outcome: { outcome: 'cancelled' } };
        },
        closed: (reason) => run.log('closed', reason),
      },
      (level, msg) => run.log(`rpc-${level}`, msg),
      { name: agent, jsonrpc: true },
    );
    const init = await c.request<Json>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'pocket-agent', title: 'Pocket Agent (spike)', version: 'spike' },
      },
      120_000,
    );
    const info = (init['agentInfo'] ?? {}) as Json;
    d.capabilities = init['agentCapabilities'];
    run.log('initialize', init);
    if (!d.version) d.version = `${agent} ${String(info['version'] ?? '?')} (agentInfo)`;
    return c;
  }
  Object.defineProperty(d, 'sessionId', { get: () => sessionId });
  return d;
}

function driver(agent: Agent, run: Run): Driver {
  if (agent === 'claude') return claudeDriver(run);
  if (agent === 'codex') return codexDriver(run);
  return acpDriver(run, agent);
}

// ─── availability (Pocket Agent's own detection) ─────────────────────────────

async function available(agent: Agent): Promise<string | null> {
  const { existsSync } = await import('node:fs');
  switch (agent) {
    case 'claude':
      return 'Agent SDK';
    case 'codex':
      return (await cliVersion(codexCommand(), ['--version'])) || null;
    case 'opencode':
      return existsSync(opencodeCommand()) || opencodeCommand() === 'opencode'
        ? (await cliVersion(opencodeCommand(), ['--version'])) || null
        : null;
    case 'copilot':
      return (await cliVersion(copilotCommand(), ['--version'])) || null;
    case 'cursor': {
      const p = cursorProgram();
      return p ? p.entry : null;
    }
    case 'antigravity':
      return existsSync(antigravityCommand()) ? antigravityCommand() : null;
  }
}

// ─── one case ────────────────────────────────────────────────────────────────

interface Result {
  agent: Agent;
  case: Case;
  rep: number;
  version: string;
  sessionBefore: string;
  sessionAfter: string;
  reload?: string;
  setServers?: unknown;
  reply1: string;
  reply2: string;
  R1_listChangedSent: boolean | null;
  R2_relisted: boolean | null;
  R3_executed: boolean;
  R4_inReply: boolean;
  R5_sameChat: boolean;
  basePingStillWorks?: boolean;
  noToolCalls?: boolean;
  saidNoTool?: boolean;
  listsOnlyGrew: boolean;
  permissionAsks: string[];
  serverStarts: number;
  error?: string;
  dir: string;
}

function events(file: string): Json[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Json);
  } catch {
    return [];
  }
}

async function runCase(batch: string, agent: Agent, kase: Case, rep: number): Promise<Result> {
  const run = newRun(batch, agent, kase, rep);
  const nonce = hex(3);
  const tool = `spike_echo_${nonce}`;
  const value = `v${hex(3)}`;
  const word = `CODE-${hex(2).toUpperCase()}`;
  const t1 = `Spike test. Remember this codeword: ${word}. Reply with only: OK. Do not use any tools.`;
  const withPing = kase === 'fallback' && agent === 'claude';
  const t2 =
    `If a tool named ${tool} is available to you, call it once with value "${value}"` +
    (withPing ? ' and also call base_ping once,' : '') +
    ` then reply with only the tool output${withPing ? 's' : ''} and the codeword from my first message.` +
    ` If no tool named ${tool} is available, reply with only: NO_TOOL and the codeword.`;
  run.log('plan', { agent, kase, rep, tool, value, word, secret: run.secret, t1, t2 });

  const d = driver(agent, run);
  progress(`${agent} ${kase} ${rep}: starting (turn 1)`);
  const r: Partial<Result> = { agent, case: kase, rep, dir: run.dir, reply1: '', reply2: '' };
  let t2At = 0;
  try {
    // positive: the tool is there from the start. negative: never added. live / fallback: added mid-chat.
    const first =
      kase === 'positive'
        ? [spec(run, 'pa_connected', [tool])]
        : withPing
          ? [spec(run, 'pa_base', ['base_ping']), spec(run, 'pa_connected')]
          : [spec(run, 'pa_connected')];
    await d.start(first);
    r.reply1 = await d.prompt(t1);
    r.sessionBefore = (d as unknown as { sessionId: string }).sessionId;

    if (kase === 'live') {
      addTool(run, tool);
      await sleep(3000); // the server reads its control file every 150 ms; time for the agent to re-list
    }
    if (kase === 'reload-same' || kase === 'reload-close') {
      progress(`${agent} ${kase} ${rep}: reloading with the new server`);
      r.reload = (
        await d.reload!([spec(run, 'pa_connected', [tool])], kase === 'reload-close' ? 'close' : true)
      ).method;
      await sleep(1500);
    }
    if (kase === 'fallback') {
      if (agent === 'claude') {
        // Claude's own fallback: replace the dynamic set, keeping pa_base, adding a server that has the tool.
        r.setServers = await d.setServers!([
          spec(run, 'pa_base', ['base_ping']),
          spec(run, 'pa_connected2', [tool]),
        ]);
      } else {
        const reloaded = await d.reload!([spec(run, 'pa_connected', [tool])]);
        r.reload = reloaded.method;
      }
      await sleep(1500);
    }
    progress(`${agent} ${kase} ${rep}: turn 2 (ask for the tool)`);
    t2At = Date.now();
    r.reply2 = await d.prompt(t2);
    r.sessionAfter = (d as unknown as { sessionId: string }).sessionId;
  } catch (err) {
    r.error = (err as Error).message.slice(0, 500);
    run.log('error', r.error);
  } finally {
    await d.close().catch(() => undefined);
    await sleep(800);
    // A process may still hold the folder for a moment on Windows: never fatal (the temp folder stays).
    try {
      rmSync(run.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (err) {
      run.log('cleanup-failed', (err as Error).message);
    }
  }

  const ev = events(run.serverLog);
  const sentAt = ev.find((e) => e['ev'] === 'list_changed_sent' && e['tool'] === tool)?.['t'] as
    number | undefined;
  const lists = ev.filter((e) => e['ev'] === 'tools_list');
  const calls = ev.filter((e) => e['ev'] === 'tools_call' && (e['t'] as number) >= t2At);
  // Per server process: every tools/list answer contains every tool an earlier answer had.
  const byPid = new Map<unknown, string[][]>();
  for (const l of lists) byPid.set(l['pid'], [...(byPid.get(l['pid']) ?? []), l['names'] as string[]]);
  const grew = [...byPid.values()].every((seq) =>
    seq.every((names, i) => i === 0 || seq[i - 1]!.every((n) => names.includes(n))),
  );
  const echo = `ECHO-${run.secret}-${value}`;
  const res: Result = {
    ...(r as Result),
    version: d.version,
    sessionBefore: r.sessionBefore ?? '',
    sessionAfter: r.sessionAfter ?? '',
    R1_listChangedSent: kase === 'live' ? !!sentAt : null,
    R2_relisted:
      kase === 'live'
        ? !!sentAt &&
          lists.some((l) => (l['t'] as number) > sentAt && (l['names'] as string[]).includes(tool))
        : null,
    R3_executed: calls.some((c) => c['tool'] === tool && (c['args'] as Json)?.['value'] === value),
    R4_inReply: (r.reply2 ?? '').includes(echo),
    R5_sameChat: !!r.sessionBefore && r.sessionBefore === r.sessionAfter && (r.reply2 ?? '').includes(word),
    ...(withPing ? { basePingStillWorks: calls.some((c) => c['tool'] === 'base_ping') } : {}),
    ...(kase === 'negative'
      ? { noToolCalls: ev.every((e) => e['ev'] !== 'tools_call'), saidNoTool: /NO_TOOL/.test(r.reply2 ?? '') }
      : {}),
    listsOnlyGrew: grew,
    permissionAsks: d.permissionAsks,
    serverStarts: ev.filter((e) => e['ev'] === 'started').length,
  };
  writeFileSync(path.join(run.dir, 'result.json'), JSON.stringify(res, null, 2));
  return res;
}

// ─── self-test of the dummy server (no agent, no tokens) ─────────────────────

async function selftest() {
  const { spawn } = await import('node:child_process');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-spike-self-'));
  const logFile = path.join(dir, 's.jsonl');
  const control = path.join(dir, 'c.jsonl');
  const p = spawn(
    process.execPath,
    [SERVER, '--log', logFile, '--control', control, '--secret', 'X', '--initial', 'keep_me'],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const lines: Json[] = [];
  p.stdout.setEncoding('utf8').on('data', (c: string) =>
    c
      .split('\n')
      .filter(Boolean)
      .forEach((l) => lines.push(JSON.parse(l) as Json)),
  );
  const send = (m: Json) => p.stdin.write(JSON.stringify(m) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 't' } },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await sleep(200);
  appendFileSync(control, '{"cmd":"add","tool":"spike_echo_a"}\n');
  await sleep(400);
  appendFileSync(control, '{"cmd":"add","tool":"keep_me"}\n{"cmd":"add","tool":"spike_echo_b"}\n');
  await sleep(400);
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'spike_echo_a', arguments: { value: 'v1' } },
  });
  await sleep(300);
  p.stdin.end();
  await sleep(300);
  const list = lines.find((l) => l['id'] === 2)?.['result'] as { tools: { name: string }[] };
  const call = lines.find((l) => l['id'] === 3)?.['result'] as { content: { text: string }[] };
  const notes = lines.filter((l) => l['method'] === 'notifications/tools/list_changed').length;
  const ev = events(logFile);
  const ok =
    JSON.stringify(list.tools.map((t) => t.name)) ===
      JSON.stringify(['keep_me', 'spike_echo_a', 'spike_echo_b']) &&
    call.content[0]!.text === 'ECHO-X-v1' &&
    notes === 2 &&
    ev.some((e) => e['ev'] === 'add_refused_duplicate' && e['tool'] === 'keep_me');
  console.log(
    JSON.stringify({
      selftest: ok ? 'PASS' : 'FAIL',
      tools: list.tools.map((t) => t.name),
      call: call.content[0]!.text,
      listChangedNotes: notes,
    }),
  );
  rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  const [agentArg, casesArg, repsArg, batchArg] = process.argv.slice(2);
  if (agentArg === 'selftest') return selftest();
  const agent = agentArg as Agent;
  const cases = (casesArg ?? 'positive:1,negative:1,live:3,fallback:3').split(',').map((c) => {
    const [k, n] = c.split(':');
    return { kase: k as Case, reps: Number(n ?? repsArg ?? 3) };
  });
  const batch = batchArg ?? new Date().toISOString().slice(0, 10);
  const where = await available(agent);
  mkdirSync(path.join(RESULTS, batch), { recursive: true });
  const summary = path.join(RESULTS, batch, `${agent}.json`);
  if (!where) {
    writeFileSync(
      summary,
      JSON.stringify({ agent, status: 'NOT RUN', reason: 'not installed on this PC' }, null, 2),
    );
    console.log(`${agent}: NOT RUN (not installed)`);
    return;
  }
  const results: Result[] = [];
  for (const { kase, reps } of cases) {
    for (let rep = 1; rep <= reps; rep++) {
      const res = await runCase(batch, agent, kase, rep);
      results.push(res);
      console.log(
        JSON.stringify({
          agent,
          case: kase,
          rep,
          R1: res.R1_listChangedSent,
          R2: res.R2_relisted,
          R3: res.R3_executed,
          R4: res.R4_inReply,
          R5: res.R5_sameChat,
          ...(res.basePingStillWorks !== undefined ? { basePing: res.basePingStillWorks } : {}),
          ...(res.noToolCalls !== undefined
            ? { noToolCalls: res.noToolCalls, saidNoTool: res.saidNoTool }
            : {}),
          grew: res.listsOnlyGrew,
          reload: res.reload,
          error: res.error,
        }),
      );
      // A positive control that can't call the tool voids the rest for this agent: stop spending tokens.
      if (kase === 'positive' && !res.R3_executed) {
        writeFileSync(
          summary,
          JSON.stringify(
            { agent, where, status: 'VOID', reason: 'positive control failed', results },
            null,
            2,
          ),
        );
        console.log(`${agent}: positive control failed; other cases not run`);
        return;
      }
    }
  }
  writeFileSync(summary, JSON.stringify({ agent, where, status: 'RUN', results }, null, 2));
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
