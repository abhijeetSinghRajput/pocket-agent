import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationInput } from '../src/integrations/config.js';
import {
  ALLOW_ONCE,
  DENY,
  MAX_WAITING_APPROVALS,
  McpGateway,
  type ApprovalRequest,
  type Approver,
} from '../src/integrations/gateway.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { testProtector } from './fixtures/test-protector.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { asAddedBefore37 } from './fixtures/pre-37-defaults.js';

const STDIO_SERVER = path.join(import.meta.dirname, 'fixtures', 'mcp-stdio-server.mjs');

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Records every approval request and answers from a script. */
function scripted(...answers: Array<string | null>): Approver & { asked: ApprovalRequest[] } {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    decide: async (req) => {
      asked.push(req);
      return answers.length ? answers.shift()! : null;
    },
  };
}

async function setup(
  integrations: IntegrationInput[],
  opts: { approver?: Approver; fetch?: typeof fetch } = {},
) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-mcp-'));
  const store = IntegrationStore.inHome(home);
  const vault = Vault.inHome(home, testProtector);
  for (const i of integrations) await store.add(i);
  await asAddedBefore37(store);
  const logs: string[] = [];
  const gateway = new McpGateway({
    store,
    vault,
    ...(opts.approver ? { approver: opts.approver } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    log: (_l, m) => logs.push(m),
    version: 'test',
  });
  await gateway.reload();
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, store, vault, gateway, logs };
}

const stdio = (id = 'fx', extra: Partial<IntegrationInput> = {}): IntegrationInput => ({
  id,
  name: 'Fixture',
  transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER], env: {} },
  ...extra,
});

const http = (id = 'mail', extra: Partial<IntegrationInput> = {}): IntegrationInput => ({
  id,
  name: 'Mail',
  transport: { type: 'http', url: 'https://mail.example.test/mcp', headers: {} },
  sensitive: ['send_message'],
  ...extra,
});

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? '').join('');

describe('MCP gateway: stdio upstream', () => {
  it('connects, lists tools with their policies, and runs an allowed tool', async () => {
    const { gateway } = await setup([stdio()]);
    const tools = await gateway.tools('fx');
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName['echo']).toMatchObject({ policy: 'allow', readOnly: true, sensitive: false });
    expect(byName['send_note']).toMatchObject({ policy: 'ask', sensitive: true });
    expect(byName['tidy']).toMatchObject({ policy: 'ask', sensitive: true });
    const r = await gateway.callTool('fx', 'codex', 'echo', { text: 'hi' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toBe('echo:hi');
    const [view] = await gateway.list();
    expect(view!.status).toMatchObject({ state: 'ready', server: { name: 'fixture', version: '1.2.3' } });
  });

  it('passes secrets to the server as environment variables only, with a small environment', async () => {
    const { gateway, vault } = await setup([
      stdio('fx', {
        transport: {
          type: 'stdio',
          command: process.execPath,
          args: [STDIO_SERVER],
          env: { PA_PLAIN: 'visible' },
        },
        secrets: [{ name: 'PA_SECRET', target: 'env' }],
      }),
    ]);
    await vault.setSecret('fx', 'PA_SECRET', 's3cr3t-value');
    process.env['POCKET_AGENT_HOME'] = 'should-not-leak';
    try {
      const r = await gateway.callTool('fx', 'codex', 'env_check', {});
      expect(JSON.parse(text(r))).toEqual({ secret: 's3cr3t-value', plain: 'visible', home: false });
    } finally {
      delete process.env['POCKET_AGENT_HOME'];
    }
  });

  it('fails clearly when a required secret is missing, without connecting', async () => {
    const { gateway } = await setup([stdio('fx', { secrets: [{ name: 'PA_SECRET', target: 'env' }] })]);
    const r = await gateway.callTool('fx', 'codex', 'echo', {});
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/secret "PA_SECRET" is not set/);
    expect((await gateway.list())[0]!.status.state).toBe('error');
  });

  it('reconnects after the server exits, and never retries the call that was running', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'pa-mcp-log-'));
    const callLog = path.join(home, 'calls.log');
    const { gateway } = await setup(
      [
        stdio('fx', {
          transport: {
            type: 'stdio',
            command: process.execPath,
            args: [STDIO_SERVER],
            env: { CALL_LOG: callLog },
          },
        }),
      ],
      { approver: scripted(ALLOW_ONCE) },
    );
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const crashed = await gateway.callTool('fx', 'codex', 'crash', {});
    expect(crashed.isError).toBe(true);
    expect((await readFile(callLog, 'utf8')).trim().split('\n')).toEqual(['crash']);
    // The next call starts the server again.
    const r = await gateway.callTool('fx', 'codex', 'echo', { text: 'back' });
    expect(text(r)).toBe('echo:back');
    expect((await readFile(callLog, 'utf8')).trim().split('\n')).toEqual(['crash', 'echo']);
  });

  it('reports a server that cannot start, then backs off before trying again', async () => {
    const { gateway } = await setup([
      {
        id: 'broken',
        name: 'Broken',
        transport: {
          type: 'stdio',
          command: path.join(os.tmpdir(), 'no-such-program-xyz'),
          args: [],
          env: {},
        },
      },
    ]);
    const first = await gateway.callTool('broken', 'codex', 'echo', {});
    expect(first.isError).toBe(true);
    const status = (await gateway.list())[0]!.status;
    expect(status.state).toBe('error');
    expect(status.retryAt).toBeGreaterThan(Date.now());
    const second = await gateway.callTool('broken', 'codex', 'echo', {});
    expect(text(second)).toMatch(/retrying in \d+s/);
  });
});

describe('MCP gateway: policy and approvals', () => {
  it('asks the user for an "ask" tool and refuses when nobody answers (fail closed)', async () => {
    const { gateway, logs } = await setup([stdio()]);
    const r = await gateway.callTool('fx', 'codex', 'send_note', { to: 'a@b.c' });
    expect(r.isError).toBe(true);
    // No approver here, so nobody could be asked (3.18.4: not reported as the user's denial).
    expect(text(r)).toMatch(/it was not run/);
    expect(logs.some((l) => l.includes('fx/send_note (codex): not run: no way to ask for approval'))).toBe(true);
    expect(logs.some((l) => l.includes('denied by the user'))).toBe(false);
  });

  it('runs an "ask" tool after the user allows it once, showing the arguments', async () => {
    const approver = scripted(ALLOW_ONCE);
    const { gateway } = await setup([stdio()], { approver });
    const r = await gateway.callTool('fx', 'cursor', 'send_note', { to: 'a@b.c' });
    expect(text(r)).toBe('send_note:done');
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]).toMatchObject({
      kind: 'tool',
      tool: 'send_note',
      agent: 'cursor',
      args: { to: 'a@b.c' },
      sensitive: true,
    });
    expect(approver.asked[0]!.choices.map((c) => c.value)).toEqual([ALLOW_ONCE, DENY]);
  });

  it('refuses at once, without asking, a call past MAX_WAITING_APPROVALS waiting for the same tool in one chat', async () => {
    const pending: Array<(v: string | null) => void> = [];
    const asked: ApprovalRequest[] = [];
    const approver: Approver = {
      decide: (req) => {
        asked.push(req);
        return new Promise((r) => pending.push(r));
      },
    };
    const { gateway } = await setup([stdio()], { approver });
    const call = (chat: string) =>
      gateway.callTool('fx', 'copilot', 'send_note', { to: 'a@b.c' }, undefined, chat);
    const waiting = Array.from({ length: MAX_WAITING_APPROVALS }, () => call('chat-1'));
    await vi.waitFor(() => expect(asked).toHaveLength(MAX_WAITING_APPROVALS), { timeout: 10_000 });
    // The sixth: refused at once, no notification.
    const extra = await call('chat-1');
    expect(extra.isError).toBe(true);
    expect(text(extra)).toMatch(/already waiting for the user's approval/);
    expect(asked).toHaveLength(MAX_WAITING_APPROVALS);
    // Another chat is not held back.
    const other = call('chat-2');
    await vi.waitFor(() => expect(asked).toHaveLength(MAX_WAITING_APPROVALS + 1), { timeout: 10_000 });
    // Answered: the chat may ask again.
    pending.forEach((r) => r(null));
    await Promise.all([...waiting, other]);
    const again = call('chat-1');
    await vi.waitFor(() => expect(asked).toHaveLength(MAX_WAITING_APPROVALS + 2), { timeout: 10_000 });
    pending.at(-1)!(ALLOW_ONCE);
    expect(text(await again)).toBe('send_note:done');
  });

  it('ignores an answer that was not one of the choices', async () => {
    const { gateway } = await setup([stdio()], { approver: scripted('ALLOW_TOOL_ALWAYS') });
    expect((await gateway.callTool('fx', 'codex', 'send_note', {})).isError).toBe(true);
  });

  it('hides and refuses "off" tools', async () => {
    const { gateway, store } = await setup([stdio()]);
    await store.update('fx', (c) => {
      c.tools['echo'] = 'off';
    });
    await gateway.reload();
    const list = (await gateway.handleBridge('fx', 'codex', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).not.toContain('echo');
    const r = await gateway.callTool('fx', 'codex', 'echo', {});
    expect(text(r)).toMatch(/turned off/);
  });

  it('never runs a sensitive tool without asking, even if the file says allow', async () => {
    const { gateway, store } = await setup([stdio()]);
    await expect(store.setToolPolicy('fx', { name: 'send_note' }, 'allow')).rejects.toThrow(/never "allow"/);
    // Edited by hand: still asked (and denied here).
    await store.update('fx', (c) => {
      c.tools['send_note'] = 'allow';
      c.tools['tidy'] = 'allow';
    });
    await gateway.reload();
    expect((await gateway.callTool('fx', 'codex', 'send_note', {})).isError).toBe(true);
    expect((await gateway.callTool('fx', 'codex', 'tidy', {})).isError).toBe(true);
  });

  it('lets a non-sensitive tool be set to allow', async () => {
    const { gateway, store } = await setup([stdio()]);
    await store.setToolPolicy('fx', { name: 'crash' }, 'off');
    await store.setToolPolicy('fx', { name: 'slow' }, 'allow');
    await gateway.reload();
    expect(text(await gateway.callTool('fx', 'codex', 'slow', {}))).toBe('slow:done');
  });

  it('only serves agents the integration is enabled for', async () => {
    const { gateway } = await setup([stdio('fx', { agents: ['claude-code'] })]);
    expect(text(await gateway.callTool('fx', 'codex', 'echo', {}))).toMatch(/not enabled for this agent/);
    expect(text(await gateway.callTool('fx', 'claude-code', 'echo', { text: 'ok' }))).toBe('echo:ok');
    expect(text(await gateway.callTool('fx', 'not-an-agent', 'echo', {}))).toMatch(/not enabled/);
    const init = (await gateway.handleBridge('fx', 'codex', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    })) as {
      error?: { message: string };
    };
    expect(init.error?.message).toMatch(/not enabled for this agent/);
    expect(gateway.forAgent('codex')).toHaveLength(0);
    expect(gateway.forAgent('claude-code').map((c) => c.id)).toEqual(['fx']);
  });

  it('refuses calls to a disabled integration and offers it to no agent', async () => {
    const { gateway, store } = await setup([stdio()]);
    await store.setEnabled('fx', false);
    await gateway.reload();
    expect(text(await gateway.callTool('fx', 'codex', 'echo', {}))).toMatch(/turned off/);
    expect(gateway.forAgent('codex')).toHaveLength(0);
    expect((await gateway.list())[0]!.status.state).toBe('disabled');
  });
});

describe('MCP gateway: confirmations from 2025-era servers', () => {
  it('ties a server prompt to the only running call, offering Allow once / Deny only (never "always")', async () => {
    const approver = scripted('ALLOW_ONCE');
    const { gateway } = await setup([stdio()], { approver });
    const r = await gateway.callTool('fx', 'codex', 'ask_server', {});
    expect(text(r)).toBe('answer:{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}');
    expect(approver.asked[0]).toMatchObject({
      kind: 'server',
      tool: 'ask_server',
      message: 'Confirm?',
      sensitive: false,
    });
    expect(approver.asked[0]!.choices.map((c) => c.value)).toEqual(['ALLOW_ONCE', 'DENY_ONCE']);
  });

  it('an "always" answer is never accepted, even if an approver returns one', async () => {
    const { gateway } = await setup([stdio()], { approver: scripted('ALLOW_TOOL_ALWAYS') });
    expect(text(await gateway.callTool('fx', 'codex', 'ask_server', {}))).toBe('answer:{"action":"decline"}');
  });

  it('treats a prompt it cannot tie to one call as sensitive: no "always" choices', async () => {
    const approver = scripted('ALLOW_ONCE');
    const { gateway } = await setup([stdio()], { approver });
    const [, asked] = await Promise.all([
      gateway.callTool('fx', 'codex', 'slow', {}),
      gateway.callTool('fx', 'codex', 'ask_server', {}),
    ]);
    expect(approver.asked[0]!.sensitive).toBe(true);
    expect(approver.asked[0]!.choices.map((c) => c.value)).toEqual(['ALLOW_ONCE', 'DENY_ONCE']);
    expect(text(asked)).toContain('ALLOW_ONCE');
  });

  it('declines a server prompt when the user denies or nobody answers', async () => {
    const { gateway } = await setup([stdio()], { approver: scripted('DENY_ONCE') });
    expect(text(await gateway.callTool('fx', 'codex', 'ask_server', {}))).toBe('answer:{"action":"decline"}');
    const { gateway: g2 } = await setup([stdio('fy')]);
    expect(text(await g2.callTool('fy', 'codex', 'ask_server', {}))).toBe('answer:{"action":"decline"}');
  });
});

describe('MCP gateway: the terminal-only path is not reachable from the bridge', () => {
  it('the bridge cannot skip the agent check: not with a fake agent, extra fields or _meta', async () => {
    const { gateway } = await setup([stdio('fx', { agents: ['claude-code'] })]);
    for (const agent of ['cli', 'terminal', 'codex', '', 'CLAUDE-CODE']) {
      const r = (await gateway.handleBridge('fx', agent, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { text: 'x' },
          trusted: true,
          _meta: { trusted: true, terminal: true },
        },
      })) as { error?: { message: string }; result?: unknown };
      expect(r.error?.message, agent).toMatch(/not enabled for this agent/);
      expect(r.result).toBeUndefined();
    }
  });

  it('the terminal path still enforces off and ask', async () => {
    const { gateway, store } = await setup([stdio('fx', { agents: ['claude-code'] })]);
    await store.setToolPolicy('fx', { name: 'echo' }, 'off');
    await gateway.reload();
    expect(text(await gateway.callToolFromTerminal('fx', 'echo', {}))).toMatch(/turned off/);
    // No approver: an "ask" tool is refused from the terminal too.
    expect((await gateway.callToolFromTerminal('fx', 'send_note', {})).isError).toBe(true);
    expect(text(await gateway.callToolFromTerminal('fx', 'env_check', {}))).toContain('secret');
  });
});

describe('MCP gateway: the bridge-facing MCP server', () => {
  it('answers initialize in the client’s version, lists tools and runs calls', async () => {
    const { gateway } = await setup([stdio()]);
    const init = (await gateway.handleBridge('fx', 'opencode', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
    })) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: object } };
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo.name).toBe('pocket-agent-fx');
    expect(init.result.capabilities).toEqual({ tools: {} });
    const odd = (await gateway.handleBridge('fx', 'opencode', {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    })) as {
      result: { protocolVersion: string };
    };
    expect(odd.result.protocolVersion).toBe('2025-06-18');
    expect(
      await gateway.handleBridge('fx', 'opencode', { jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toBeNull();
    const call = (await gateway.handleBridge('fx', 'opencode', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'via bridge' } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(call.result.content[0]!.text).toBe('echo:via bridge');
    const bad = (await gateway.handleBridge('fx', 'opencode', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'echo', arguments: [] },
    })) as {
      error: { code: number };
    };
    expect(bad.error.code).toBe(-32602);
    const unknown = (await gateway.handleBridge('fx', 'opencode', {
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/list',
    })) as { error: { code: number } };
    expect(unknown.error.code).toBe(-32601);
    const missing = (await gateway.handleBridge('nope', 'opencode', {
      jsonrpc: '2.0',
      id: 6,
      method: 'ping',
    })) as { error: { message: string } };
    expect(missing.error.message).toMatch(/No integration/);
  });
});

describe('MCP gateway: Streamable HTTP upstream with in-band confirmations (2026-07-28)', () => {
  it('negotiates 2026-07-28 and sends the stored secret header on every request', async () => {
    const fx = httpFixture();
    const { gateway, vault } = await setup(
      [http('mail', { secrets: [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }] })],
      {
        fetch: fx.fetch,
      },
    );
    await vault.setSecret('mail', 'Authorization', 'pat-123456');
    const status = await gateway.test('mail');
    expect(status).toMatchObject({
      state: 'ready',
      protocolVersion: '2026-07-28',
      server: { name: 'fake-gmail' },
    });
    expect(fx.authHeaders.length).toBeGreaterThan(0);
    expect(fx.authHeaders.every((h) => h === 'Bearer pat-123456')).toBe(true);
  });

  it("routes the server's confirmation to the user, with the server's message and choices", async () => {
    const fx = httpFixture();
    const approver = scripted('ALLOW_ONCE');
    const { gateway } = await setup([http()], { fetch: fx.fetch, approver });
    const r = await gateway.callTool('mail', 'antigravity', 'search_threads', { query: 'in:inbox' });
    expect(text(r)).toBe('threads for in:inbox');
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]).toMatchObject({ kind: 'server', tool: 'search_threads', sensitive: false });
    expect(approver.asked[0]!.message).toMatch(/2 external items/);
    // Integration approvals never offer "always", even for a read.
    expect(approver.asked[0]!.choices.map((c) => c.label)).toEqual(['Allow once', "Don't allow"]);
    expect(fx.answers).toEqual([{ tool: 'search_threads', choice: 'ALLOW_ONCE' }]);
  });

  it('asks once for a sensitive send: the gateway asks, then answers the server "once" (never "always")', async () => {
    const fx = httpFixture();
    const approver = scripted(ALLOW_ONCE);
    const { gateway } = await setup([http()], { fetch: fx.fetch, approver });
    const r = await gateway.callTool('mail', 'copilot', 'send_message', { to: 'x@example.com' });
    expect(text(r)).toBe('sent to x@example.com');
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]).toMatchObject({ kind: 'tool', tool: 'send_message', sensitive: true });
    expect(fx.answers).toEqual([{ tool: 'send_message', choice: 'ALLOW_ONCE' }]);
  });

  it('does not send when the user denies, and the server never runs it', async () => {
    const fx = httpFixture();
    const { gateway } = await setup([http()], { fetch: fx.fetch, approver: scripted(DENY) });
    const r = await gateway.callTool('mail', 'copilot', 'send_message', { to: 'x@example.com' });
    expect(r.isError).toBe(true);
    expect(fx.executed).toEqual([]);
  });

  it('treats a tool as sensitive by its name even when not on the list, and asks first', async () => {
    const fx = httpFixture();
    const approver = scripted(ALLOW_ONCE);
    const { gateway } = await setup([http('mail', { sensitive: [] })], { fetch: fx.fetch, approver });
    const tools = await gateway.tools('mail');
    expect(tools.find((t) => t.name === 'send_message')).toMatchObject({ sensitive: true, policy: 'ask' });
    await gateway.callTool('mail', 'cursor', 'send_message', { to: 'y@example.com' });
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]!.kind).toBe('tool');
    expect(fx.answers).toEqual([{ tool: 'send_message', choice: 'ALLOW_ONCE' }]);
  });

  it('declines the server prompt when nobody answers (fail closed)', async () => {
    const fx = httpFixture();
    const { gateway } = await setup([http()], { fetch: fx.fetch });
    const r = await gateway.callTool('mail', 'codex', 'search_threads', {});
    expect(r.isError).toBe(true);
    expect(fx.executed).toEqual([]);
  });

  it('runs a tool that needs no confirmation without asking', async () => {
    const fx = httpFixture();
    const approver = scripted(ALLOW_ONCE);
    const { gateway, store } = await setup([http()], { fetch: fx.fetch, approver });
    await store.setToolPolicy('mail', { name: 'create_draft' }, 'allow');
    await gateway.reload();
    expect(text(await gateway.callTool('mail', 'codex', 'create_draft', { to: 'z@example.com' }))).toBe(
      'draft to z@example.com',
    );
    expect(approver.asked).toHaveLength(0);
  });
});
