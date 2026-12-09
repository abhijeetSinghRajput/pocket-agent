import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { acpAppContext } from '../src/providers/claude-code/app-context.js';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApprovalBroker } from '../src/approvals.js';
import {
  acpPrompt,
  AntigravitySessions,
  describeTool,
  imageComplete,
  type AcpProfile,
} from '../src/providers/antigravity/sessions.js';
import type { Transport } from '../src/providers/codex/rpc.js';
import { COPILOT_PROFILE } from '../src/providers/copilot/copilot.js';
import { SessionRegistry } from '../src/sessions/registry.js';

type Json = Record<string, unknown>;

/** A stand-in for `agy acp`: answers setup at once; a prompt answers when the test says. */
function fakeAcp(created: Json = { sessionId: 's-1', models: { currentModelId: 'gemini-4-hydrogen-high' } }) {
  const sent: Json[] = [];
  let lineListener: (line: string) => void = () => undefined;
  const emit = (msg: Json) => lineListener(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const prompts: Array<{ id: unknown; params: Json }> = [];
  const answers: Json[] = [];
  const transport: Transport = {
    write: (line) => {
      const msg = JSON.parse(line) as Json;
      sent.push(msg);
      const id = msg['id'];
      const method = msg['method'];
      if (method === undefined) return void answers.push(msg);
      if (id === undefined) return;
      if (method === 'session/prompt') return void prompts.push({ id, params: msg['params'] as Json });
      const result =
        method === 'session/new' ? created : method === 'initialize' ? { protocolVersion: 1 } : {};
      queueMicrotask(() => emit({ id, result }));
    },
    onLine: (l) => void (lineListener = l),
    onClose: () => undefined,
    close: () => undefined,
  };
  const requests = (method: string) => sent.filter((m) => m['method'] === method);
  const update = (u: Json) => emit({ method: 'session/update', params: { sessionId: 's-1', update: u } });
  const finish = (stopReason = 'end_turn') => {
    const p = prompts.shift()!;
    emit({ id: p.id, result: { stopReason } });
  };
  return { transport, emit, sent, requests, update, finish, prompts, answers };
}

function harness(opts: { remote?: boolean; waitMs?: number; created?: Json; profile?: AcpProfile } = {}) {
  const project = mkdtempSync(path.join(os.tmpdir(), 'pocket-agent-agy-'));
  const events: Json[] = [];
  const registry = new SessionRegistry((e) => events.push(e as unknown as Json));
  const acks: Array<{ id: string; status: string }> = [];
  const server = fakeAcp(opts.created);
  const broker = new ApprovalBroker();
  const agy = new AntigravitySessions(
    registry,
    () => server.transport,
    '2.8.0',
    () => undefined,
    ((id: string, status: string) => acks.push({ id, status })) as never,
    Date.now,
    opts.remote === undefined
      ? undefined
      : { broker, enabled: () => opts.remote!, waitMs: opts.waitMs ?? 5000 },
    opts.profile,
  );
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const of = (type: string) => events.filter((e) => e['eventType'] === type).map((e) => e['payload'] as Json);
  const statuses = (id: string) => acks.filter((a) => a.id === id).map((a) => a.status);
  return { project, registry, server, agy, tick, of, statuses, broker, events };
}

describe('Copilot ACP assistant output', () => {
  const chunk = (text: string, agentId?: string): Json => ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(agentId ? { _meta: { 'github.com/copilot': { agentId } } } : {}),
  });

  async function running(profile = COPILOT_PROFILE) {
    const h = harness({ profile, remote: true });
    await h.agy.start({ projectPath: h.project, prompt: 'go' });
    await h.tick();
    return h;
  }

  it('appends main-agent deltas verbatim, with or without Copilot metadata', async () => {
    const h = await running();
    h.server.update(chunk('ha'));
    h.server.update({
      ...chunk('ha!'),
      _meta: { 'github.com/copilot': { messageId: 'main-message' } },
    });
    h.server.finish();
    await h.tick();
    expect(h.of('agent.output')).toEqual([
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'haha!' },
    ]);
  });

  it('isolates interleaved text from multiple subagents and keeps tool and approval events in order', async () => {
    const h = await running();
    h.server.update(chunk('I’ll check.'));
    const searchIds = ['search-a', 'search-b'];
    for (const toolCallId of searchIds) {
      h.server.update({ sessionUpdate: 'tool_call', toolCallId, title: 'Search', status: 'in_progress' });
    }
    h.server.update(chunk('Found '));
    h.server.update(chunk('internal path A', 'search-a'));
    h.server.update(chunk('internal path B', 'search-b'));
    h.server.update(chunk('the source.'));
    for (const toolCallId of searchIds) {
      h.server.update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        rawOutput: 'Internal search result',
      });
    }
    h.server.emit({
      id: 'approval',
      method: 'session/request_permission',
      params: {
        sessionId: 's-1',
        toolCall: {
          toolCallId: 'test',
          title: 'Run tests',
          kind: 'execute',
          rawInput: { command: 'npm test' },
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    h.broker.decide('s-1:test', { behavior: 'allow' });
    await h.tick();
    expect(h.server.answers[0]).toMatchObject({
      id: 'approval',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    h.server.update({ sessionUpdate: 'tool_call_update', toolCallId: 'test', status: 'completed' });
    h.server.update(chunk('All '));
    h.server.update(chunk('checks passed.'));
    h.server.finish();
    await h.tick();

    const timeline = h.events.flatMap((event) => {
      const type = String(event['eventType']);
      const payload = event['payload'] as Json;
      if (type === 'agent.output') return [[payload['role'], payload['text']]];
      if (type.startsWith('agent.tool.') || type.startsWith('agent.permission.')) {
        return [[type, payload['requestId'] ?? payload['toolUseId']]];
      }
      return [];
    });
    expect(timeline).toEqual([
      ['user', 'go'],
      ['assistant', 'I’ll check.'],
      ['agent.tool.started', 'search-a'],
      ['agent.tool.started', 'search-b'],
      ['agent.tool.completed', 'search-a'],
      ['agent.tool.completed', 'search-b'],
      ['assistant', 'Found the source.'],
      ['agent.tool.started', 'test'],
      ['agent.permission.requested', 's-1:test'],
      ['agent.permission.resolved', 's-1:test'],
      ['agent.tool.completed', 'test'],
      ['assistant', 'All checks passed.'],
    ]);
  });

  it.each(['antigravity', 'opencode', 'cursor'] as const)(
    'keeps %s text on the ordinary ACP path',
    async (provider) => {
      const h = await running({ provider, name: provider, mode: () => [] });
      h.server.update(chunk('Regular ACP text', 'annotated'));
      h.server.finish();
      await h.tick();
      expect(h.of('agent.output').at(-1)).toEqual({ role: 'assistant', text: 'Regular ACP text' });
    },
  );
});

describe('Antigravity chats', () => {
  it('start a session in the project with the chosen model and mode, speaking JSON-RPC 2.0', async () => {
    const h = harness();
    const id = await h.agy.start({
      projectPath: h.project,
      prompt: 'fix the build',
      commandId: 'c1',
      model: 'gemini-3.8-flash-low',
      permissionMode: 'acceptEdits',
    });
    expect(id).toBe('s-1');
    expect(h.server.requests('session/new')[0]!['params']).toEqual({
      cwd: path.resolve(h.project),
      mcpServers: [],
    });
    await h.tick();
    expect(h.server.requests('session/set_model')[0]!['params']).toEqual({
      sessionId: 's-1',
      modelId: 'gemini-3.8-flash-low',
    });
    expect(h.server.requests('session/set_mode')[0]!['params']).toEqual({
      sessionId: 's-1',
      modeId: 'accept-edits',
    });
    expect(h.server.prompts[0]!.params).toEqual({
      sessionId: 's-1',
      prompt: [
        { type: 'text', text: 'fix the build' },
        { type: 'text', text: acpAppContext('Antigravity') },
      ],
    });
    expect(acpAppContext('Antigravity')).toContain('phone app that controls this Antigravity session');
    expect(h.server.sent.every((m) => m['jsonrpc'] === '2.0')).toBe(true);
    expect(h.registry.get('s-1')).toMatchObject({
      provider: 'antigravity',
      mode: 'managed',
      status: 'Running',
    });
  });

  it('says Antigravity’s reply as one message, with its commands and files in the app’s words', async () => {
    const h = harness();
    await h.agy.start({ projectPath: h.project, prompt: 'go', commandId: 'c1' });
    await h.tick();
    h.server.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running ' } });
    h.server.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the tests.' } });
    h.server.update({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'npm test' },
    });
    h.server.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      kind: 'execute',
      status: 'completed',
      rawOutput: '3 passed',
    });
    h.server.update({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      name: 'write_file',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: '/C:/work/a.ts' }],
      rawInput: { Content: 'SECRET BODY' },
    });
    h.server.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
    h.server.update({ sessionUpdate: 'session_info_update', title: 'Fix the build' });
    h.server.finish();
    await h.tick();
    expect(h.of('agent.output').map((o) => [o['role'], o['text']])).toEqual([
      ['user', 'go'],
      ['assistant', 'Running the tests.'],
      ['assistant', 'Done.'],
    ]);
    const done = h.of('agent.tool.completed');
    expect(done.map((d) => d['toolName'])).toEqual(['Bash', 'Write']);
    expect(String(done[0]!['output'])).toContain('3 passed');
    expect(String(done[1]!['input'])).toContain('C:/work/a.ts');
    expect(JSON.stringify(h.of('agent.tool.started'))).not.toContain('SECRET');
    expect(h.registry.get('s-1')).toMatchObject({
      status: 'WaitingForInput',
      metadata: { name: 'Fix the build' },
    });
    expect(h.statuses('c1')).toEqual(['Completed']);
  });

  it('runs queued messages one turn at a time; a new mode is sent only when it changes', async () => {
    const h = harness();
    await h.agy.start({ projectPath: h.project, prompt: 'first', commandId: 'c1', permissionMode: 'plan' });
    await h.tick();
    expect(
      h.agy.send('s-1', 'second', { commandId: 'c2', expiresAt: Infinity, permissionMode: 'plan' }),
    ).toBe(true);
    await h.tick();
    expect(h.server.prompts).toHaveLength(1);
    expect(h.statuses('c2')).toEqual(['Accepted']);
    h.server.finish();
    await h.tick();
    expect(h.server.prompts[0]!.params['prompt']).toEqual([{ type: 'text', text: 'second' }]);
    expect(h.server.requests('session/set_mode')).toHaveLength(1);
    expect(h.statuses('c2')).toEqual(['Accepted', 'Executing']);
  });

  it('stops a turn from the phone (session/cancel), and declines asking for permission (with a word in the chat)', async () => {
    const h = harness();
    await h.agy.start({ projectPath: h.project, prompt: 'go', commandId: 'c1' });
    await h.tick();
    h.server.emit({
      id: '7',
      method: 'session/request_permission',
      params: {
        sessionId: 's-1',
        toolCall: {
          toolCallId: 't9',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'dir' },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    await h.tick();
    expect(h.server.answers).toContainEqual({
      jsonrpc: '2.0',
      id: '7',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } },
    });
    expect(JSON.stringify(h.of('agent.output'))).toContain('declined');

    expect(await h.agy.interrupt('s-1')).toBe(true);
    expect(h.server.requests('session/cancel')[0]!['params']).toEqual({ sessionId: 's-1' });
    h.server.finish('cancelled');
    await h.tick();
    expect(h.registry.get('s-1')?.status).toBe('WaitingForInput');
    expect(h.statuses('c1')).toEqual(['Failed']);
  });

  it('a waiting message can be taken back; ending the chat fails what still waits', async () => {
    const h = harness();
    await h.agy.start({ projectPath: h.project, prompt: 'go', commandId: 'c1' });
    await h.tick();
    h.agy.send('s-1', 'later', { commandId: 'c2', expiresAt: Infinity });
    h.agy.send('s-1', 'even later', { commandId: 'c3', expiresAt: Infinity });
    expect(h.agy.withdraw('c2')).toBe(true);
    await h.agy.stop('s-1');
    expect(h.statuses('c2')).toEqual(['Accepted', 'Failed']);
    expect(h.statuses('c3')).toEqual(['Accepted', 'Failed']);
    expect(h.registry.get('s-1')).toBeUndefined();
  });

  it('continues an ended chat: Antigravity reopens the session (no history sent again)', async () => {
    const h = harness();
    const id = await h.agy.start({
      projectPath: h.project,
      prompt: 'and now',
      commandId: 'c9',
      resumeSessionId: 's-old',
    });
    expect(id).toBe('s-old');
    expect(h.server.requests('session/new')).toHaveLength(0);
    expect(h.server.requests('session/resume')[0]!['params']).toEqual({
      sessionId: 's-old',
      cwd: path.resolve(h.project),
      mcpServers: [],
    });
    expect(h.registry.get('s-old')).toMatchObject({ provider: 'antigravity', mode: 'managed' });
  });

  it('names a tool by what it does, paths cleaned', () => {
    expect(describeTool({ kind: 'read', locations: [{ path: '/D:/x/y.md' }] })).toEqual({
      toolName: 'Read',
      input: JSON.stringify({ file_path: 'D:/x/y.md' }),
    });
    expect(describeTool({ kind: 'fetch', rawInput: { Url: 'https://example.com' } }).toolName).toBe(
      'WebFetch',
    );
  });
});

describe('Antigravity approvals from the phone', () => {
  const OPTIONS = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
  async function running(opts: { remote?: boolean; waitMs?: number }) {
    const h = harness(opts);
    await h.agy.start({ projectPath: h.project, prompt: 'go', commandId: 'c1' });
    await h.tick();
    const ask = (id: string, toolCallId: string, command: string, options = OPTIONS) =>
      h.server.emit({
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 's-1',
          toolCall: { toolCallId, name: 'run_command', kind: 'execute', rawInput: { CommandLine: command } },
          options,
        },
      });
    const answer = (id: string) => h.server.answers.find((a) => a['id'] === id)?.['result'];
    return { ...h, ask, answer };
  }

  it('a chat offers remote approval only when the PC owner turned it on', async () => {
    expect((await running({ remote: true })).registry.get('s-1')?.capabilities.remoteApproval).toBe(true);
    expect((await running({ remote: false })).registry.get('s-1')?.capabilities.remoteApproval).toBe(false);
  });

  it('a request waits for the phone; Allow for this chat picks Antigravity’s own "always" option', async () => {
    const h = await running({ remote: true });
    h.ask('1', 't1', 'npm install');
    await h.tick();
    expect(h.of('agent.permission.requested')[0]).toMatchObject({
      requestId: 's-1:t1',
      toolName: 'Bash',
      awaitingRemote: true,
      remember: 'This action, for the rest of this chat',
    });
    expect(h.registry.get('s-1')?.status).toBe('WaitingForPermission');
    expect(h.answer('1')).toBeUndefined();
    h.broker.decide('s-1:t1', { behavior: 'allow', remember: true });
    await h.tick();
    expect(h.answer('1')).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } });
    expect(h.registry.get('s-1')?.status).toBe('Running');
  });

  it('Allow once and Deny pick the matching options; "always" is never offered when Antigravity has none', async () => {
    const h = await running({ remote: true });
    const once = OPTIONS.filter((o) => o.kind !== 'allow_always');
    h.ask('2', 't2', 'dir', once);
    h.ask('3', 't3', 'del x', once);
    await h.tick();
    expect(h.of('agent.permission.requested')[0]!['remember']).toBeUndefined();
    h.broker.decide('s-1:t2', { behavior: 'allow' });
    h.broker.decide('s-1:t3', { behavior: 'deny', message: 'no' });
    await h.tick();
    expect(h.answer('2')).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(h.answer('3')).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
  });

  it('nobody decides in time, or the turn is stopped: declined', async () => {
    const h = await running({ remote: true, waitMs: 20 });
    h.ask('4', 't4', 'rm -rf build');
    await new Promise((r) => setTimeout(r, 60));
    expect(h.answer('4')).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(JSON.stringify(h.of('agent.output'))).toContain('Nobody decided in time');

    const g = await running({ remote: true });
    g.ask('5', 't5', 'deploy');
    await g.tick();
    await g.agy.interrupt('s-1');
    await g.tick();
    expect(g.answer('5')).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(g.of('agent.permission.resolved')).toEqual([{ requestId: 's-1:t5', outcome: 'cancelled' }]);
  });
});

describe('ACP models offered as a config option (OpenCode 2.4+)', () => {
  it('switches the model with session/set_config_option, not session/set_model', async () => {
    const h = harness({
      created: {
        sessionId: 's-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'opencode/big-pickle',
            options: [{ value: 'opencode/big-pickle' }, { value: 'opencode/deepseek-v4.1-flash-free' }],
          },
          { id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [] },
        ],
      },
    });
    await h.agy.start({
      projectPath: h.project,
      prompt: 'hi',
      commandId: 'c1',
      model: 'opencode/deepseek-v4.1-flash-free',
    });
    await h.tick();
    expect(h.server.requests('session/set_model')).toEqual([]);
    expect(h.server.requests('session/set_config_option')[0]!['params']).toEqual({
      sessionId: 's-1',
      configId: 'model',
      value: 'opencode/deepseek-v4.1-flash-free',
    });
  });
});

describe('pictures in an ACP prompt', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pocket-agent-acp-img-'));
  const jpeg = (whole: boolean) =>
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
      Buffer.alloc(64, 7),
      // A whole photo ends with FFD9; phones may add their own data after it.
      whole ? Buffer.from([0xff, 0xd9, 0x76, 0x69, 0x76, 0x6f]) : Buffer.alloc(0),
    ]);
  const file = (name: string, data: Buffer) => {
    const p = path.join(dir, name);
    writeFileSync(p, data);
    return { ref: { id: name, name, mime: 'image/jpeg', size: data.length }, path: p, data } as never;
  };

  it('tells whole pictures from cut-off ones', () => {
    expect(imageComplete('image/jpeg', jpeg(true))).toBe(true);
    expect(imageComplete('image/jpeg', jpeg(false))).toBe(false);
    const png = (end: string) =>
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(16), Buffer.from(end)]);
    expect(imageComplete('image/png', png('IEND'))).toBe(true);
    expect(imageComplete('image/png', png('IDAT'))).toBe(false);
  });

  it('sends a whole picture as an image and names a cut-off one as a file', async () => {
    const whole = file('whole.jpg', jpeg(true));
    const cut = file('cut.jpg', jpeg(false));
    const { prompt, broken } = await acpPrompt('look', [whole, cut]);
    expect(broken).toEqual([cut]);
    expect(prompt.filter((b) => b['type'] === 'image')).toHaveLength(1);
    expect(prompt.at(-1)!['text']).toContain('cut.jpg');
    expect(prompt.at(-1)!['text']).not.toContain('whole.jpg');
  });
});
