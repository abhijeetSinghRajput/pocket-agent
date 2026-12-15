import { describe, expect, it, vi } from 'vitest';
import {
  AgentIntegrations,
  canonicalBridgeTool,
  isOwnServerCall,
  type McpServerSpec,
} from '../src/integrations/agent-servers.js';
import {
  CONNECT_SERVER,
  CONNECTED_SERVER,
  ConnectRequests,
  SUGGEST_TOOL,
} from '../src/integrations/connect-requests.js';
import { SessionRefs } from '../src/integrations/phone-approver.js';

type Ev = { sessionId: string; type: string; payload: Record<string, unknown> };

function setup(
  opts: {
    supported?: boolean;
    usable?: Array<{ id: string; name: string }>;
    waitMs?: number;
    reload?: (agent: string, sessionId: string) => boolean;
  } = {},
) {
  const refs = new SessionRefs();
  const events: Ev[] = [];
  const bridgeCalls: Array<{ id: string; msg: Record<string, unknown> }> = [];
  const tools: Record<string, string[]> = {
    gmail_a: ['send_message', 'search_threads'],
    cal_b: ['list_events'],
  };
  const c = new ConnectRequests({
    refs,
    event: (sessionId, type, payload) => events.push({ sessionId, type, payload }),
    supported: () => opts.supported ?? true,
    bridge: async (id, _agent, msg) => {
      bridgeCalls.push({ id, msg: msg as Record<string, unknown> });
      if (msg.method === 'tools/list')
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: (tools[id] ?? []).map((name) => ({ name, inputSchema: {} })) },
        };
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `called ${id}/${String(msg.params?.['name'])}` }] },
      };
    },
    usable: () =>
      opts.usable ?? [
        { id: 'gmail_a', name: 'Gmail' },
        { id: 'cal_b', name: 'Google Calendar' },
      ],
    waitMs: opts.waitMs ?? 60_000,
    ...(opts.reload ? { reload: opts.reload } : {}),
  });
  return { c, refs, events, bridgeCalls };
}

/** Starts an ask, waits for its request event, and returns both. */
async function asking(s: ReturnType<typeof setup>, agent: string, ref: string, need: string) {
  const reply = s.c.message(agent, ref, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: SUGGEST_TOOL, arguments: { need, reason: 'To read your meetings' } },
  });
  await vi.waitFor(() => expect(s.events.some((e) => e.type === 'agent.connector.requested')).toBe(true));
  const requested = s.events.filter((e) => e.type === 'agent.connector.requested').at(-1)!;
  return { reply, requestId: String(requested.payload['requestId']), requested };
}
const textOf = (out: unknown) =>
  (out as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;

describe('pocket_agent: suggest_connector', () => {
  it('offers the tool', async () => {
    const s = setup();
    const out = (await s.c.message('claude-code', 'r'.repeat(12), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(out.result.tools.map((t) => t.name)).toEqual([SUGGEST_TOOL]);
  });

  it('asks in the chat, waits for the phone, and adds a live agent’s connection to pa_connected (append-only)', async () => {
    const s = setup();
    const ref = s.refs.create('claude-code', 'chat-1');
    expect(s.c.version(ref)).toBe(0);
    const first = await asking(s, 'claude-code', ref, 'Google Calendar');
    expect(first.requested).toMatchObject({
      sessionId: 'chat-1',
      payload: { need: 'Google Calendar', reason: 'To read your meetings' },
    });
    expect(s.c.answer({ requestId: first.requestId, outcome: 'connected', integrationId: 'cal_b' })).toBe(
      true,
    );
    expect(textOf(await first.reply)).toContain('cal_b__list_events');
    expect(s.events.at(-1)).toMatchObject({
      type: 'agent.connector.resolved',
      payload: { requestId: first.requestId, outcome: 'connected', integrationId: 'cal_b', live: true },
    });
    expect(s.c.version(ref)).toBe(1);

    const second = await asking(s, 'claude-code', ref, 'Gmail');
    s.c.answer({ requestId: second.requestId, outcome: 'connected', integrationId: 'gmail_a' });
    await second.reply;
    expect(s.c.version(ref)).toBe(2);
    const list = (await s.c.connected('claude-code', ref, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    })) as {
      result: { tools: Array<{ name: string }> };
    };
    // The first connection's tools are still there, first; nothing replaced.
    expect(list.result.tools.map((t) => t.name)).toEqual([
      'cal_b__list_events',
      'gmail_a__send_message',
      'gmail_a__search_threads',
    ]);

    // A call goes to that connection, under its own tool name, through the gateway.
    const call = await s.c.connected('claude-code', ref, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'gmail_a__send_message', arguments: { to: 'x' } },
    });
    expect(call).toMatchObject({ id: 9, result: { content: [{ text: 'called gmail_a/send_message' }] } });
    expect(s.bridgeCalls.at(-1)).toMatchObject({
      id: 'gmail_a',
      msg: { params: { name: 'send_message', arguments: { to: 'x' } } },
    });

    // Anything not added in this chat is refused.
    const other = await s.c.connected('claude-code', ref, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'secret_x__read', arguments: {} },
    });
    expect(other).toMatchObject({ error: { code: -32602 } });
  });

  it('an agent without live tools hears “next chat”; nothing is added to a list', async () => {
    const s = setup();
    const ref = s.refs.create('codex', 'chat-2');
    const { reply, requestId } = await asking(s, 'codex', ref, 'Google Calendar');
    s.c.answer({ requestId, outcome: 'connected', integrationId: 'cal_b' });
    expect(textOf(await reply)).toMatch(/next chat/);
    expect(s.events.at(-1)?.payload).toMatchObject({ outcome: 'connected', live: false });
    expect(s.c.version(ref)).toBe(0);
  });

  it('Codex, Cursor, Copilot: not kept waiting; the card stays open; its answer reloads Codex and Cursor, Copilot gets the tools in the next chat', async () => {
    const marked: string[] = [];
    const s = setup({
      reload: (agent, id) => {
        marked.push(`${agent}:${id}`);
        return true;
      },
    });
    for (const [agent, chat] of [
      ['codex', 'chat-7'],
      ['cursor', 'chat-8'],
      ['copilot', 'chat-9'],
    ] as const) {
      const ref = s.refs.create(agent, chat);
      const abort = new AbortController();
      // Answered at once (the agent isn't kept waiting), and the card is in the chat.
      const text = await s.c.ask(agent, ref, 'Google Calendar', 'To book the meeting', abort.signal);
      expect(text).toMatch(/Connect card for Google Calendar is now shown/);
      expect(text).toMatch(agent === 'copilot' ? /come with a new chat/ : /loaded into this chat/);
      const requested = s.events
        .filter((e) => e.type === 'agent.connector.requested' && e.sessionId === chat)
        .at(-1)!;
      // The agent giving up on its call (Copilot does after a few minutes) doesn't close the card.
      abort.abort();
      expect(
        s.c.answer({
          requestId: String(requested.payload['requestId']),
          outcome: 'connected',
          integrationId: 'cal_b',
        }),
      ).toBe(true);
      await vi.waitFor(() =>
        expect(s.events.filter((e) => e.sessionId === chat).at(-1)).toMatchObject({
          type: 'agent.connector.resolved',
          payload: {
            outcome: 'connected',
            live: false,
            when: agent === 'copilot' ? 'next-chat' : 'next-message',
          },
        }),
      );
      expect(s.c.version(ref)).toBe(0);
    }
    // Copilot is not reloaded: after a reload it looped on a tool needing approval (phone test 2026-12-15).
    expect(marked).toEqual(['codex:chat-7', 'cursor:chat-8']);
  });

  it('a later Not now is remembered for a non-waiting agent; one open card per chat', async () => {
    const s = setup({ reload: () => true });
    const ref = s.refs.create('copilot', 'chat-10');
    await s.c.ask('copilot', ref, 'Notion', '');
    expect(await s.c.ask('copilot', ref, 'Linear', '')).toMatch(/already open/);
    const requested = s.events.find((e) => e.type === 'agent.connector.requested')!;
    s.c.answer({ requestId: String(requested.payload['requestId']), outcome: 'declined' });
    await vi.waitFor(() => expect(s.events.at(-1)?.payload).toMatchObject({ outcome: 'declined' }));
    expect(await s.c.ask('copilot', ref, 'notion', '')).toMatch(/already chose not to connect/);
  });

  it('B1 lifecycle: after a PC restart an old card answer changes nothing (no reload, no event)', async () => {
    const marked: string[] = [];
    const s = setup({
      reload: (agent, id) => {
        marked.push(`${agent}:${id}`);
        return true;
      },
    });
    const ref = s.refs.create('copilot', 'chat-12');
    await s.c.ask('copilot', ref, 'Google Calendar', '');
    const requestId = String(
      s.events.find((e) => e.type === 'agent.connector.requested')!.payload['requestId'],
    );
    // The PC agent restarts: a new instance knows nothing of the open card.
    const after = setup({
      reload: (agent, id) => {
        marked.push(`${agent}:${id}`);
        return true;
      },
    });
    expect(after.c.answer({ requestId, outcome: 'connected', integrationId: 'cal_b' })).toBe(false);
    expect(after.events).toHaveLength(0);
    expect(marked).toEqual([]);
  });

  it('B1 lifecycle: a card is answered once; a second answer is dropped (one event, one reload)', async () => {
    const marked: string[] = [];
    const s = setup({
      reload: (agent, id) => {
        marked.push(`${agent}:${id}`);
        return true;
      },
    });
    const ref = s.refs.create('cursor', 'chat-13');
    await s.c.ask('cursor', ref, 'Google Calendar', '');
    const requestId = String(
      s.events.find((e) => e.type === 'agent.connector.requested')!.payload['requestId'],
    );
    expect(s.c.answer({ requestId, outcome: 'connected', integrationId: 'cal_b' })).toBe(true);
    expect(s.c.answer({ requestId, outcome: 'declined' })).toBe(false);
    await vi.waitFor(() =>
      expect(s.events.filter((e) => e.type === 'agent.connector.resolved')).toHaveLength(1),
    );
    expect(marked).toEqual(['cursor:chat-13']);
  });

  it('B1 lifecycle: a non-waiting card times out by itself, says so, and frees the chat for a new request', async () => {
    const s = setup({ reload: () => true, waitMs: 30 });
    const ref = s.refs.create('copilot', 'chat-14');
    await s.c.ask('copilot', ref, 'Notion', '');
    await vi.waitFor(() =>
      expect(s.events.at(-1)).toMatchObject({
        type: 'agent.connector.resolved',
        payload: { outcome: 'timeout' },
      }),
    );
    expect(await s.c.ask('copilot', ref, 'Linear', '')).toMatch(/Connect card for Linear is now shown/);
  });

  it('B1 lifecycle: the chat ending closes its open card (cancelled), even when nobody waits on it', async () => {
    const s = setup({ reload: () => true });
    const ref = s.refs.create('codex', 'chat-15');
    await s.c.ask('codex', ref, 'Notion', '');
    s.c.release(ref);
    await vi.waitFor(() =>
      expect(s.events.at(-1)).toMatchObject({
        type: 'agent.connector.resolved',
        payload: { outcome: 'cancelled' },
      }),
    );
  });

  it('a timed-out or cancelled request tells the agent where the user can connect it (MCP tab)', async () => {
    const s = setup({ waitMs: 20 });
    const ref = s.refs.create('claude-code', 'chat-11');
    const { reply } = await asking(s, 'claude-code', ref, 'Linear');
    expect(textOf(await reply)).toMatch(/MCP tab/);
  });

  it('declined: the agent is told, and the same service is not asked again in that chat', async () => {
    const s = setup();
    const ref = s.refs.create('claude-code', 'chat-3');
    const { reply, requestId } = await asking(s, 'claude-code', ref, 'Notion');
    s.c.answer({ requestId, outcome: 'declined' });
    expect(textOf(await reply)).toMatch(/chose not to connect Notion/);
    const again = await s.c.ask('claude-code', ref, 'notion', '');
    expect(again).toMatch(/already chose not to connect/);
    expect(s.events.filter((e) => e.type === 'agent.connector.requested')).toHaveLength(1);
  });

  it('times out, refuses a second open request, and says so on an older server', async () => {
    const s = setup({ waitMs: 30 });
    const ref = s.refs.create('claude-code', 'chat-4');
    const { reply } = await asking(s, 'claude-code', ref, 'Linear');
    expect(await s.c.ask('claude-code', ref, 'Notion', '')).toMatch(/already open/);
    expect(textOf(await reply)).toMatch(/didn't answer in time/);
    expect(s.events.at(-1)?.payload).toMatchObject({ outcome: 'timeout' });

    const old = setup({ supported: false });
    const r2 = old.refs.create('claude-code', 'chat-5');
    expect(await old.c.ask('claude-code', r2, 'Linear', '')).toMatch(/doesn’t support/);
    expect(old.events).toHaveLength(0);
  });

  it('an answer nobody waits for is dropped; a chat that ends cancels its request', async () => {
    const s = setup();
    expect(s.c.answer({ requestId: 'nope', outcome: 'declined' })).toBe(false);
    const ref = s.refs.create('claude-code', 'chat-6');
    const { reply } = await asking(s, 'claude-code', ref, 'Linear');
    s.c.release(ref);
    expect(textOf(await reply)).toMatch(/cancelled/);
  });
});

describe('chat servers', () => {
  const gateway = { forAgent: () => [{ id: 'gmail_a' }] as never, cachedToolNames: () => [] };
  const launcher = { command: 'node', args: [], script: 'mcp-bridge.js' };

  it('every chat gets pocket_agent when the server supports it; live agents also get pa_connected', () => {
    const on = new AgentIntegrations(gateway, new SessionRefs(), launcher, '/home', () => true);
    const claude = on.forChat('claude-code')!.servers.map((s) => s.name);
    expect(claude).toEqual(['pa_gmail_a', CONNECT_SERVER, CONNECTED_SERVER]);
    expect(on.forChat('codex')!.servers.map((s) => s.name)).toEqual(['pa_gmail_a', CONNECT_SERVER]);
    const off = new AgentIntegrations(gateway, new SessionRefs(), launcher, '/home', () => false);
    expect(off.forChat('claude-code')!.servers.map((s) => s.name)).toEqual(['pa_gmail_a']);
    const none = new AgentIntegrations(
      { ...gateway, forAgent: () => [] },
      new SessionRefs(),
      launcher,
      '/home',
      () => true,
    );
    expect(none.forChat('opencode')!.servers.map((s) => s.name)).toEqual([CONNECT_SERVER, CONNECTED_SERVER]);
  });

  it('own servers’ prompts are recognised; pa_connected tools are named as their connection’s', () => {
    const servers = [CONNECT_SERVER, CONNECTED_SERVER, 'pa_gmail_a'].map(
      (name) => ({ name, integration: '', command: '', args: [] }) as McpServerSpec,
    );
    expect(isOwnServerCall(servers, [`mcp__${CONNECT_SERVER}__${SUGGEST_TOOL}`])).toBe(true);
    expect(isOwnServerCall(servers, [`${CONNECTED_SERVER}-cal_b__list_events`])).toBe(true);
    expect(isOwnServerCall(servers, [`mcp__${CONNECT_SERVER}__other`])).toBe(false);
    expect(isOwnServerCall(servers.slice(2), [`mcp__${CONNECT_SERVER}__${SUGGEST_TOOL}`])).toBe(false);
    expect(canonicalBridgeTool([`mcp__${CONNECTED_SERVER}__cal_b__list_events`], servers)).toBe(
      'mcp__pa_cal_b__list_events',
    );
    expect(canonicalBridgeTool(['mcp__pa_gmail_a__send'], servers)).toBe('mcp__pa_gmail_a__send');
  });
});
