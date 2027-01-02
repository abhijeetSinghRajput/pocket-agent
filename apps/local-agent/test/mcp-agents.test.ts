import { mkdtempSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { IntegrationPreview } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalBroker } from '../src/approvals.js';
import {
  acpServers,
  AgentIntegrations,
  bridgeLauncher,
  bridgeToolFromTitle,
  canonicalBridgeTool,
  claudeServers,
  codexConfig,
  isClaudeBridgeTool,
} from '../src/integrations/agent-servers.js';
import { IntegrationConfig } from '../src/integrations/config.js';
import { ALLOW_ONCE, DENY, McpGateway, type ApprovalRequest } from '../src/integrations/gateway.js';
import { PhoneApprover, SessionRefs } from '../src/integrations/phone-approver.js';
import { buildPreview } from '../src/integrations/preview.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { AntigravitySessions } from '../src/providers/antigravity/sessions.js';
import { ManagedSessions, type QueryFn } from '../src/providers/claude-code/managed.js';
import type { Transport } from '../src/providers/codex/rpc.js';
import { SessionRegistry } from '../src/sessions/registry.js';
import { GMAIL_MCP_URL, GMAIL_SCOPES, GMAIL_SENSITIVE } from '../src/integrations/catalog.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

type Json = Record<string, unknown>;
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** The PC side of an approval: what the registry received, and the broker that decides. */
function phone(opts: { remote?: boolean; waitMs?: number } = {}) {
  const events: Array<{ session: string; type: string; payload: Json }> = [];
  /** Every line the PC agent would write to its log. */
  const logs: string[] = [];
  const refs = new SessionRefs();
  const broker = new ApprovalBroker();
  const approver = new PhoneApprover({
    refs,
    broker,
    event: (session, type, payload) => events.push({ session, type, payload }),
    remoteEnabled: () => opts.remote ?? true,
    log: (_level, msg) => logs.push(msg),
    // No waitMs given: the real default (10 minutes).
    ...('waitMs' in opts ? (opts.waitMs ? { waitMs: opts.waitMs } : {}) : { waitMs: 5_000 }),
  });
  const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.payload);
  /** Answers the pending request the way a decision from the phone arrives. */
  const answer = async (behavior: 'allow' | 'deny') => {
    await tick();
    const req = of('agent.permission.requested').at(-1)!;
    return broker.decide(
      req['requestId'] as string,
      behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'no' },
    );
  };
  return { events, refs, broker, approver, of, answer, logs };
}

const sendReq = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  kind: 'tool',
  integrationId: 'gmail',
  integrationName: 'Gmail',
  template: 'gmail',
  agent: 'cursor',
  tool: 'send_message',
  args: { to: ['x@example.com'], subject: 'Hello', body: 'b'.repeat(500) },
  choices: [
    { value: ALLOW_ONCE, label: 'Allow once' },
    { value: DENY, label: "Don't allow" },
  ],
  sensitive: true,
  ...over,
});

describe('integration approvals on the phone (PhoneApprover)', () => {
  it('asks on the chat the call came from, with a preview kept apart from the input', async () => {
    const p = phone();
    const ref = p.refs.create('cursor', 'chat-1');
    const decided = p.approver.decide(sendReq({ sessionRef: ref }));
    expect(await p.answer('allow')).toBe(true);
    expect(await decided).toBe(ALLOW_ONCE);
    const req = p.of('agent.permission.requested')[0]!;
    expect(p.events[0]!.session).toBe('chat-1');
    expect(req).toMatchObject({ toolName: 'mcp__pa_gmail__send_message', awaitingRemote: true });
    expect(req['remember']).toBeUndefined(); // never "Allow for this session"
    // The input has argument names only; the content is only in the preview.
    expect(JSON.parse(req['input'] as string)).toEqual({ arguments: ['to', 'subject', 'body'] });
    const preview = IntegrationPreview.parse(req['preview']);
    expect(preview).toMatchObject({
      integration: 'gmail',
      action: 'send an email',
      sensitive: true,
      kind: 'tool',
    });
    expect(preview.fields.map((f) => f.label)).toEqual(['To', 'Subject', 'Body']);
    expect(preview.fields[2]!.value.length).toBeLessThanOrEqual(300);
    expect(p.of('agent.permission.resolved')).toEqual([{ requestId: req['requestId'], outcome: 'remote' }]);
  });

  it('expires after 10 minutes by default (fail closed)', async () => {
    const p = phone({ waitMs: 0 });
    const ref = p.refs.create('cursor', 'chat-1');
    void p.approver.decide(sendReq({ sessionRef: ref }));
    await tick();
    const req = p.of('agent.permission.requested')[0]!;
    const left = Date.parse(req['expiresAt'] as string) - Date.now();
    expect(left).toBeGreaterThan(9.9 * 60_000);
    expect(left).toBeLessThanOrEqual(10 * 60_000);
    p.broker.cancelAll();
  });

  it('denies when the user denies, when nobody answers in time, and says so in the chat', async () => {
    const p = phone({ waitMs: 50 });
    const ref = p.refs.create('cursor', 'chat-1');
    const denied = p.approver.decide(sendReq({ sessionRef: ref }));
    await p.answer('deny');
    expect(await denied).toBeNull();
    expect(await p.approver.decide(sendReq({ sessionRef: ref }))).toBeNull();
    expect(p.of('agent.permission.resolved').map((r) => r['outcome'])).toEqual(['remote', 'timeout']);
    expect(p.of('agent.output').at(-1)!['text']).toMatch(/nobody decided in time/);
  });

  it('refuses calls it cannot tie to a chat, or from another agent than the chat’s', async () => {
    const p = phone();
    expect(await p.approver.decide(sendReq())).toBeNull();
    expect(await p.approver.decide(sendReq({ sessionRef: 'unknown-ref-123' }))).toBeNull();
    const ref = p.refs.create('claude-code', 'chat-1');
    expect(await p.approver.decide(sendReq({ sessionRef: ref, agent: 'cursor' }))).toBeNull();
    const pending = p.refs.create('cursor'); // the agent has not reported its session yet
    expect(await p.approver.decide(sendReq({ sessionRef: pending }))).toBeNull();
    expect(p.of('agent.permission.requested')).toEqual([]);
  });

  it('says why it refused: nobody answered, cancelled, no chat, remote approval off (a Deny says nothing)', async () => {
    const why: string[] = [];
    const onRefusal = (w: string) => why.push(w);
    const p = phone({ waitMs: 50 });
    const ref = p.refs.create('cursor', 'chat-1');
    expect(await p.approver.decide(sendReq({ sessionRef: ref, onRefusal }))).toBeNull();
    expect(why).toEqual(['no-answer']);
    const denied = p.approver.decide(sendReq({ sessionRef: ref, onRefusal }));
    await p.answer('deny');
    expect(await denied).toBeNull();
    expect(why).toEqual(['no-answer']); // a Deny from the phone: the default ("denied")
    const abort = new AbortController();
    const cancelled = p.approver.decide(sendReq({ sessionRef: ref, onRefusal, signal: abort.signal }));
    await tick();
    abort.abort();
    expect(await cancelled).toBeNull();
    expect(why).toEqual(['no-answer', 'cancelled']);
    expect(await p.approver.decide(sendReq({ onRefusal }))).toBeNull();
    expect(why.at(-1)).toBe('unavailable');
    const off = phone({ remote: false });
    const offRef = off.refs.create('cursor', 'chat-1');
    expect(await off.approver.decide(sendReq({ sessionRef: offRef, onRefusal }))).toBeNull();
    expect(why.at(-1)).toBe('unavailable');
  });

  it('refuses when remote approval is off on the PC', async () => {
    const p = phone({ remote: false });
    const ref = p.refs.create('cursor', 'chat-1');
    expect(await p.approver.decide(sendReq({ sessionRef: ref }))).toBeNull();
    expect(p.of('agent.permission.requested')).toEqual([]);
    expect(p.of('agent.output')[0]!['text']).toMatch(/remote approval is turned off/);
  });

  it('a cancelled approval can never be applied later: the late answer is stale', async () => {
    const p = phone();
    const ref = p.refs.create('cursor', 'chat-1');
    const abort = new AbortController();
    const decided = p.approver.decide(sendReq({ sessionRef: ref, signal: abort.signal }));
    await tick();
    abort.abort();
    expect(await decided).toBeNull();
    expect(await p.answer('allow')).toBe(false); // nothing waiting: the PC reports "stale"
    expect(p.of('agent.permission.resolved')).toEqual([
      { requestId: p.of('agent.permission.requested')[0]!['requestId'], outcome: 'cancelled' },
    ]);
  });

  it("answers a server's question with its own once choice, never an always one", async () => {
    const p = phone();
    const ref = p.refs.create('cursor', 'chat-1');
    const decided = p.approver.decide(
      sendReq({
        sessionRef: ref,
        kind: 'server',
        tool: 'search_threads',
        message: 'needs permission to read **2 external items**',
        choices: [
          { value: 'ALLOW_ONCE', label: 'Allow once' },
          { value: 'DENY_ONCE', label: "Don't allow" },
        ],
      }),
    );
    await p.answer('allow');
    expect(await decided).toBe('ALLOW_ONCE');
    expect(p.of('agent.permission.requested')[0]!['preview']).toMatchObject({
      kind: 'server',
      action: 'search your email',
      message: 'needs permission to read 2 external items',
      fields: [],
    });
  });
});

describe('approval previews (option A)', () => {
  it('email: To / Cc / Bcc / Subject and at most 300 characters of the body', () => {
    const p = buildPreview({
      integrationId: 'gmail',
      integrationName: 'Gmail',
      template: 'gmail',
      tool: 'reply',
      args: {
        to: ['a@x.com', 'b@x.com'],
        cc: 'c@x.com',
        subject: 'Re: plan',
        htmlBody: `<p>${'word '.repeat(200)}</p>`,
        attachments: ['secret.pdf'],
      },
      kind: 'tool',
      sensitive: true,
    });
    expect(p.fields).toEqual([
      { label: 'To', value: 'a@x.com, b@x.com' },
      { label: 'Cc', value: 'c@x.com' },
      { label: 'Subject', value: 'Re: plan' },
      { label: 'Body', value: expect.stringMatching(/^word word .*…$/) },
    ]);
    expect(p.fields[3]!.value.length).toBe(300);
    expect(JSON.stringify(p)).not.toContain('secret.pdf');
  });

  it('other tools and other integrations: no argument values at all', () => {
    expect(
      buildPreview({
        integrationId: 'gmail',
        integrationName: 'Gmail',
        template: 'gmail',
        tool: 'trash_thread',
        args: { threadId: 'T1' },
        kind: 'tool',
        sensitive: true,
      }).fields,
    ).toEqual([]);
    const gh = buildPreview({
      integrationId: 'github',
      integrationName: 'GitHub',
      template: 'github',
      tool: 'push_files',
      args: { content: 'code' },
      kind: 'tool',
      sensitive: true,
    });
    expect(gh).toMatchObject({ action: 'use push files', fields: [] });
    expect(JSON.stringify(gh)).not.toContain('code');
  });
});

describe('agent adapter helpers', () => {
  const servers = [
    { name: 'pa_gmail', integration: 'gmail', command: 'node', args: ['bridge.js'] },
    { name: 'pa_gmail_2', integration: 'gmail_2', command: 'node', args: ['bridge.js'] },
  ];

  it('recognises bridge tools in every agent’s title format', () => {
    const names = servers.map((s) => s.name);
    expect(bridgeToolFromTitle('Run mcp_pa_gmail_send_message', names)).toEqual({
      server: 'pa_gmail',
      tool: 'send_message',
    });
    expect(bridgeToolFromTitle('pa_gmail-send_message: send_message', names)).toEqual({
      server: 'pa_gmail',
      tool: 'send_message',
    });
    expect(bridgeToolFromTitle('pa_gmail-send_message', names)).toEqual({
      server: 'pa_gmail',
      tool: 'send_message',
    });
    expect(bridgeToolFromTitle('pa_gmail_search_threads', names)).toEqual({
      server: 'pa_gmail',
      tool: 'search_threads',
    });
    expect(bridgeToolFromTitle('mcp__pa_gmail__reply', names)).toEqual({ server: 'pa_gmail', tool: 'reply' });
    expect(bridgeToolFromTitle('pa_gmail_2-send_message', names)).toEqual({
      server: 'pa_gmail_2',
      tool: 'send_message',
    });
    for (const other of [
      'send_message',
      'Run shell command',
      'mcp_github_create_issue',
      'pa-gmail-send',
      'other_pa_gmail-x',
      '',
    ])
      expect(bridgeToolFromTitle(other, names), other).toBeNull();
    // Only names this chat was given, and only pa_ names.
    expect(bridgeToolFromTitle('gmail-send_message', ['gmail'])).toBeNull();
  });

  it('only tools the integration really has count, and only this chat’s servers', () => {
    const ai = new AgentIntegrations(
      {
        forAgent: () => [],
        cachedToolNames: (id) => (id === 'gmail' ? ['send_message', 'search_threads'] : []),
      },
      new SessionRefs(),
      null,
      'home',
    );
    expect(ai.isBridgeCall(servers, ['pa_gmail-send_message'])).toBe(true);
    expect(ai.isBridgeCall(servers, ['send_message', 'pa_gmail-send_message'])).toBe(true); // Copilot: bare + earlier title
    expect(ai.isBridgeCall(servers, ['send_message'])).toBe(false);
    expect(ai.isBridgeCall(servers, ['pa_gmail-delete_everything'])).toBe(false);
    expect(ai.isBridgeCall([], ['pa_gmail-send_message'])).toBe(false);
    expect(isClaudeBridgeTool('mcp__pa_gmail__send_message', servers)).toBe(true);
    expect(isClaudeBridgeTool('mcp__pa_gmail__', servers)).toBe(false);
    expect(isClaudeBridgeTool('mcp__pa_other__send_message', servers)).toBe(false);
    expect(isClaudeBridgeTool('mcp__github__create_issue', servers)).toBe(false);
    expect(isClaudeBridgeTool('Bash', servers)).toBe(false);
  });

  it('gives each chat a bridge per enabled integration, with its own reference', () => {
    const refs = new SessionRefs();
    const gmail = IntegrationConfig.parse({
      id: 'gmail',
      name: 'Gmail',
      transport: { type: 'http', url: GMAIL_MCP_URL },
    });
    const ai = new AgentIntegrations(
      { forAgent: (a) => (a === 'cursor' ? [gmail] : []), cachedToolNames: () => [] },
      refs,
      { command: 'node.exe', args: [], script: 'C:\\pa\\mcp-bridge.js' },
      'C:\\home',
    );
    expect(ai.forChat('codex')).toBeNull();
    const chat = ai.forChat('cursor')!;
    expect(chat.servers).toEqual([
      {
        name: 'pa_gmail',
        integration: 'gmail',
        command: 'node.exe',
        args: [
          'C:\\pa\\mcp-bridge.js',
          '--home',
          'C:\\home',
          '--integration',
          'gmail',
          '--agent',
          'cursor',
          '--session',
          chat.ref,
        ],
      },
    ]);
    expect(refs.resolve(chat.ref, 'cursor')).toBeUndefined(); // not bound yet
    ai.bind(chat.ref, 's-9');
    expect(refs.resolve(chat.ref, 'cursor')).toBe('s-9');
    expect(ai.forChat('cursor')!.ref).not.toBe(chat.ref);
    ai.release(chat.ref);
    expect(refs.resolve(chat.ref, 'cursor')).toBeUndefined();
    // No secrets anywhere in what agents get.
    expect(
      JSON.stringify([claudeServers(chat.servers), acpServers(chat.servers), codexConfig(chat.servers)]),
    ).not.toMatch(/token|secret|Bearer/i);
    expect(codexConfig(chat.servers)).toEqual({
      mcp_servers: {
        pa_gmail: {
          command: 'node.exe',
          args: chat.servers[0]!.args,
          tool_timeout_sec: 900,
          startup_timeout_sec: 30,
        },
      },
    });
    expect(acpServers(chat.servers)[0]).toMatchObject({ name: 'pa_gmail', env: [] });
    expect(claudeServers(chat.servers)['pa_gmail']).toMatchObject({ type: 'stdio', env: {} });
  });

  it('finds the bridge next to the CLI (built), or its source in development', () => {
    const dir = path.join(import.meta.dirname, '..', 'src');
    expect(bridgeLauncher(dir, 'node', ['--import', 'tsx'])).toEqual({
      command: 'node',
      args: ['--import', 'tsx'],
      script: path.join(dir, 'mcp-bridge.ts'),
    });
    expect(bridgeLauncher(os.tmpdir())).toBeNull();
  });
});

/** A stand-in for an ACP agent (as in antigravity-sessions.test.ts). */
function fakeAcp() {
  const sent: Json[] = [];
  let lineListener: (line: string) => void = () => undefined;
  const emit = (msg: Json) => lineListener(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const answers: Json[] = [];
  const transport: Transport = {
    write: (line) => {
      const msg = JSON.parse(line) as Json;
      sent.push(msg);
      const id = msg['id'];
      const method = msg['method'];
      if (method === undefined) return void answers.push(msg);
      if (id === undefined || method === 'session/prompt') return;
      const result =
        method === 'session/new'
          ? { sessionId: 's-1' }
          : method === 'initialize'
            ? { protocolVersion: 1 }
            : {};
      queueMicrotask(() => emit({ id, result }));
    },
    onLine: (l) => void (lineListener = l),
    onClose: () => undefined,
    close: () => undefined,
  };
  return { transport, emit, sent, answers };
}

describe('ACP agents (Antigravity, OpenCode, Copilot, Cursor): bridge tools only are pre-approved', () => {
  async function acpChat() {
    const project = mkdtempSync(path.join(os.tmpdir(), 'pa-acp-'));
    const events: Json[] = [];
    const registry = new SessionRegistry((e) => events.push(e as unknown as Json));
    const server = fakeAcp();
    const broker = new ApprovalBroker();
    const agy = new AntigravitySessions(
      registry,
      () => server.transport,
      '2.23.0',
      () => undefined,
      (() => undefined) as never,
      Date.now,
      {
        broker,
        enabled: () => true,
        waitMs: 5000,
      },
    );
    const refs = new SessionRefs();
    const gmail = IntegrationConfig.parse({
      id: 'gmail',
      name: 'Gmail',
      transport: { type: 'http', url: GMAIL_MCP_URL },
    });
    agy.integrations = new AgentIntegrations(
      { forAgent: () => [gmail], cachedToolNames: () => ['send_message', 'search_threads'] },
      refs,
      { command: 'node', args: [], script: 'bridge.js' },
      'home',
    );
    await agy.start({ projectPath: project, prompt: 'hi', commandId: 'c1' });
    await tick();
    const ask = (id: string, toolCall: Json) =>
      server.emit({
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 's-1',
          toolCall,
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always', name: 'Always', kind: 'allow_always' },
            { optionId: 'no', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    const answer = (id: string) => server.answers.find((a) => a['id'] === id)?.['result'];
    const requested = () => events.filter((e) => e['eventType'] === 'agent.permission.requested');
    return { server, refs, ask, answer, requested, broker, agy };
  }

  it('passes the bridge in session/new and binds the chat’s reference', async () => {
    const c = await acpChat();
    const params = c.server.sent.find((m) => m['method'] === 'session/new')!['params'] as Json;
    const [server] = params['mcpServers'] as Array<{ name: string; args: string[] }>;
    expect(server!.name).toBe('pa_gmail');
    const ref = server!.args[server!.args.indexOf('--session') + 1]!;
    expect(c.refs.resolve(ref, 'antigravity')).toBe('s-1');
    await c.agy.stop('s-1');
    expect(c.refs.resolve(ref, 'antigravity')).toBeUndefined();
  });

  it('auto-allows once a prompt for a bridge tool (Antigravity, Cursor, Copilot titles)', async () => {
    const c = await acpChat();
    c.ask('a', { toolCallId: 't1', title: 'Run mcp_pa_gmail_send_message', kind: 'other' });
    c.ask('b', { toolCallId: 't2', title: 'pa_gmail-send_message: send_message', kind: 'other' });
    // Copilot: the tool_call names the server, the permission request only the tool.
    c.server.emit({
      method: 'session/update',
      params: {
        sessionId: 's-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't3',
          title: 'pa_gmail-search_threads',
          kind: 'other',
          status: 'pending',
        },
      },
    });
    c.ask('c', { toolCallId: 't3', title: 'search_threads', kind: 'other' });
    await tick();
    for (const id of ['a', 'b', 'c'])
      expect(c.answer(id), id).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(c.requested()).toEqual([]); // the gateway asks the phone, not the agent's prompt
  });

  it('sends everything else to the phone as before (never auto-allowed)', async () => {
    const c = await acpChat();
    c.ask('x', { toolCallId: 't9', title: 'send_message', kind: 'other' }); // bare name, no earlier title
    c.ask('y', { toolCallId: 't10', title: 'Run mcp_pa_gmail_unknown_tool', kind: 'other' });
    c.ask('z', { toolCallId: 't11', title: 'Run mcp_github_create_issue', kind: 'other' });
    c.ask('w', {
      toolCallId: 't12',
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'del *' },
    });
    await tick();
    expect(c.requested()).toHaveLength(4);
    for (const id of ['x', 'y', 'z', 'w']) expect(c.answer(id)).toBeUndefined();
    c.broker.cancelAll();
  });

  it('allows terminal preparation while leaving the native launch behind its normal approval', async () => {
    const c = await acpChat();
    c.ask('prepare', { toolCallId: 'prep', title: 'pocket_agent_terminal: prepare_launch', kind: 'other' });
    c.ask('launch', {
      toolCallId: 'run',
      title: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pocket-agent shell --detach --launch-ref test -- echo hello' },
    });
    await tick();
    expect(c.answer('prepare')).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(c.answer('launch')).toBeUndefined();
    expect(c.requested()).toHaveLength(1);
    c.broker.cancelAll();
    await c.agy.stop('s-1');
  });
});

function fakeQuery(): { fn: QueryFn; seen: { options: Parameters<QueryFn>[0]['options'] | null } } {
  const seen = { options: null as Parameters<QueryFn>[0]['options'] | null };
  const fn: QueryFn = (args) => {
    seen.options = args.options;
    const it = (async function* () {
      const reader = args.prompt[Symbol.asyncIterator]();
      await reader.next(); // the first message
      await new Promise((r) => setTimeout(r, 200));
      yield { type: 'result', subtype: 'success' } as unknown as SDKMessage;
    })();
    return it as unknown as Query;
  };
  return { fn, seen };
}

describe('Claude Code chats: bridge tools only are pre-approved', () => {
  it('passes mcpServers and allows only mcp__pa_ tools of this chat without asking', async () => {
    const events: Json[] = [];
    const registry = new SessionRegistry((e) => events.push(e as unknown as Json));
    const { fn, seen } = fakeQuery();
    const managed = new ManagedSessions(registry, fn);
    const refs = new SessionRefs();
    const gmail = IntegrationConfig.parse({
      id: 'gmail',
      name: 'Gmail',
      transport: { type: 'http', url: GMAIL_MCP_URL },
    });
    managed.integrations = new AgentIntegrations(
      { forAgent: () => [gmail], cachedToolNames: () => [] },
      refs,
      { command: 'node', args: [], script: 'bridge.js' },
      'home',
    );
    const id = await managed.start({
      projectPath: mkdtempSync(path.join(os.tmpdir(), 'pa-claude-')),
      prompt: 'hi',
    });
    await tick(20);
    const opts = seen.options!;
    expect(Object.keys(opts.mcpServers ?? {})).toEqual(['pa_gmail']);
    const args = (opts.mcpServers!['pa_gmail'] as { args: string[] }).args;
    expect(refs.resolve(args[args.indexOf('--session') + 1], 'claude-code')).toBe(id);
    const ctx = { signal: new AbortController().signal, toolUseID: 'u1' } as never;
    expect(await opts.canUseTool!('mcp__pa_gmail__send_message', { to: 'x' }, ctx)).toMatchObject({
      behavior: 'allow',
    });
    // Anything else goes through the normal gate (here: no approval channel → denied).
    for (const tool of ['mcp__github__create_issue', 'Bash', 'mcp__pa_other__x'])
      expect(await opts.canUseTool!(tool, {}, ctx), tool).toMatchObject({ behavior: 'deny' });
    await new Promise((r) => setTimeout(r, 300));
    expect(refs.resolve(args[args.indexOf('--session') + 1], 'claude-code')).toBeUndefined();
  });
});

describe('end to end on the PC: gateway + phone approvals + a Gmail-like server', () => {
  it("the PC's log never contains email content (allowed, denied, cancelled, no chat)", async () => {
    for (const outcome of ['allow', 'deny', 'cancel'] as const) {
      const s = await stack();
      const abort = new AbortController();
      const done = s.send(abort.signal);
      if (outcome === 'cancel') {
        await tick();
        abort.abort();
      } else await s.p.answer(outcome);
      await done;
      expect(s.p.logs.length, outcome).toBeGreaterThan(0);
      const log = s.p.logs.join(' | ');
      for (const secret of ['x@example.com', 'Salary review', 'Private body text'])
        expect(log, outcome).not.toContain(secret);
    }
  });

  async function stack(phoneOpts: { waitMs?: number } = {}) {
    const home = await mkdtemp(path.join(os.tmpdir(), 'pa-e2e-'));
    const store = IntegrationStore.inHome(home);
    await store.add({
      id: 'gmail',
      name: 'Gmail',
      template: 'gmail',
      transport: { type: 'http', url: GMAIL_MCP_URL },
      auth: { kind: 'none' },
      sensitive: GMAIL_SENSITIVE,
    });
    const fx = httpFixture();
    const p = phone(phoneOpts);
    const gateway = new McpGateway({
      store,
      vault: Vault.inHome(home, testProtector),
      fetch: fx.fetch,
      approver: p.approver,
      log: (_level, msg) => p.logs.push(msg),
    });
    await gateway.reload();
    cleanups.push(async () => {
      await gateway.close();
      await rm(home, { recursive: true, force: true });
    });
    const ref = p.refs.create('opencode', 'chat-7');
    const send = (signal?: AbortSignal) =>
      gateway.handleBridge(
        'gmail',
        'opencode',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'send_message',
            arguments: { to: 'x@example.com', subject: 'Salary review', body: 'Private body text' },
          },
        },
        signal,
        ref,
      ) as Promise<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>;
    return { fx, p, send, gateway };
  }

  it('Allow on the phone sends once; Google-style confirmation is answered "once" by the gateway', async () => {
    const s = await stack();
    const done = s.send();
    await s.p.answer('allow');
    const r = await done;
    expect(r.result.content[0]!.text).toBe('sent to x@example.com');
    expect(s.fx.executed).toEqual(['send_message']);
    expect(s.fx.answers).toEqual([{ tool: 'send_message', choice: 'ALLOW_ONCE' }]);
    expect(s.p.of('agent.permission.requested')).toHaveLength(1); // asked once, not twice
  });

  it('Deny on the phone: nothing is sent', async () => {
    const s = await stack();
    const done = s.send();
    await s.p.answer('deny');
    const r = await done;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0]!.text).toBe('The user did not allow this action.');
    expect(s.p.logs.some((l) => l.includes('send_message') && l.includes('denied by the user'))).toBe(true);
    expect(s.fx.executed).toEqual([]);
  });

  // 2 Jan 2027: an approval nobody answered expired on the phone, and the PC logged "denied by the
  // user" and told the agent "The user did not allow this action". Not run either way, but said so.
  it('nobody answers in time: not sent, and logged and told as no answer (not as a denial)', async () => {
    const s = await stack({ waitMs: 50 });
    const r = await s.send();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0]!.text).toBe(
      'No answer from the phone in time; the action was not run. Ask the user before calling it again.',
    );
    expect(s.p.logs.some((l) => l.includes('send_message') && l.includes('not run: no answer from the phone in time'))).toBe(true);
    expect(s.p.logs.some((l) => l.includes('denied by the user'))).toBe(false);
    expect(s.fx.executed).toEqual([]);
  });

  it('the agent gives up while the user decides: a later Allow is stale and nothing is sent', async () => {
    const s = await stack();
    const abort = new AbortController();
    const done = s.send(abort.signal);
    await tick();
    abort.abort();
    expect((await done).result.isError).toBe(true);
    expect(await s.p.answer('allow')).toBe(false);
    await tick(50);
    expect(s.fx.executed).toEqual([]);
  });

  it('a bridge without a chat reference cannot get an approval', async () => {
    const s = await stack();
    const r = (await s.gateway.handleBridge('gmail', 'opencode', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'send_message', arguments: { to: 'x' } },
    })) as {
      result: { isError: boolean };
    };
    expect(r.result.isError).toBe(true);
    expect(s.p.of('agent.permission.requested')).toEqual([]);
    expect(s.fx.executed).toEqual([]);
  });
});

// Keep the scope import used for the Gmail template.
void GMAIL_SCOPES;

describe('connection tools in one form for every agent (icons in the app)', () => {
  const servers = ['pa_gmail', 'pa_gmail_hm5888xb', 'pocket_agent_terminal'].map((name) => ({
    name,
    integration: name.slice(3),
    command: 'x',
    args: [],
  }));
  it.each([
    ['Claude / Codex', 'mcp__pa_gmail_hm5888xb__label_thread'],
    ['Antigravity', 'Run mcp_pa_gmail_hm5888xb_label_thread'],
    ['Cursor', 'pa_gmail_hm5888xb-label_thread: label_thread'],
    ['Copilot', 'pa_gmail_hm5888xb-label_thread'],
    ['OpenCode', 'pa_gmail_hm5888xb_label_thread'],
  ])('%s', (_agent, name) => {
    expect(canonicalBridgeTool([name], servers)).toBe('mcp__pa_gmail_hm5888xb__label_thread');
  });
  it('a short handle and other tools', () => {
    expect(canonicalBridgeTool(['pa_gmail_search_threads'], servers)).toBe('mcp__pa_gmail__search_threads');
    expect(canonicalBridgeTool(['Bash', 'read_file'], servers)).toBeNull();
  });
});
