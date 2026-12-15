import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AntigravitySessions, type AcpProfile } from '../src/providers/antigravity/sessions.js';
import type { Transport } from '../src/providers/codex/rpc.js';
import { COPILOT_PROFILE } from '../src/providers/copilot/copilot.js';
import { CURSOR_PROFILE } from '../src/providers/cursor/cursor.js';
import { SessionRegistry } from '../src/sessions/registry.js';

type Json = Record<string, unknown>;
const spec = (name: string) => ({ name, integration: name, command: 'node', args: ['bridge.js', name] });

/** An ACP agent: answers at once; session/load can replay history first, or be refused. */
function fakeAcp(opts: { replay?: boolean; refuseLoad?: boolean } = {}) {
  const sent: Json[] = [];
  let lineListener: (line: string) => void = () => undefined;
  const emit = (msg: Json) => lineListener(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const prompts: Array<{ id: unknown }> = [];
  let loads = 0;
  const transport: Transport = {
    write: (line) => {
      const msg = JSON.parse(line) as Json;
      sent.push(msg);
      const id = msg['id'];
      const method = msg['method'];
      if (method === undefined || id === undefined) return;
      if (method === 'session/prompt') return void prompts.push({ id });
      if (method === 'session/load') {
        loads++;
        queueMicrotask(() => {
          if (opts.replay)
            emit({
              method: 'session/update',
              params: {
                sessionId: 's-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'OLD REPLY' },
                },
              },
            });
          if (opts.refuseLoad && loads === 1) emit({ id, error: { code: -1, message: 'refused' } });
          else emit({ id, result: {} });
        });
        return;
      }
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
  const finish = () => {
    const p = prompts.shift()!;
    emit({ id: p.id, result: { stopReason: 'end_turn' } });
  };
  const methods = () =>
    sent
      .filter((m) => m['id'] !== undefined && typeof m['method'] === 'string')
      .map((m) => String(m['method']));
  return { transport, sent, finish, methods };
}

async function running(profile: AcpProfile, opts: Parameters<typeof fakeAcp>[0] = {}) {
  const project = mkdtempSync(path.join(os.tmpdir(), 'pocket-agent-acp-reload-'));
  const events: Json[] = [];
  const registry = new SessionRegistry((e) => events.push(e as unknown as Json));
  const server = fakeAcp(opts);
  const acp = new AntigravitySessions(
    registry,
    () => server.transport,
    '3.12.0',
    () => undefined,
    (() => undefined) as never,
    Date.now,
    undefined,
    profile,
  );
  const first = { ref: 'ref-1', servers: [spec('pa_gmail_a')] };
  const after = { ref: 'ref-1', servers: [spec('pa_gmail_a'), spec('pa_cal_b')] };
  acp.integrations = {
    forChat: () => first,
    refresh: () => after,
    bind: () => undefined,
    release: () => undefined,
  } as never;
  const tick = () => new Promise((r) => setTimeout(r, 10));
  await acp.start({ projectPath: project, prompt: 'first' });
  await tick();
  server.finish();
  await tick();
  const outputs = () =>
    events.filter((e) => e['eventType'] === 'agent.output').map((e) => (e['payload'] as Json)['text']);
  return { acp, server, tick, project, outputs, first, after };
}

const loads = (sent: Json[]) =>
  sent.filter((m) => m['method'] === 'session/load').map((m) => m['params'] as Json);

describe('ACP: a connection made during the chat (connect-in-chat P3)', () => {
  it('Copilot is not reloaded (it looped on a tool needing approval after one, phone test 2026-12-15)', async () => {
    const h = await running(COPILOT_PROFILE);
    expect(h.acp.reloadServers('s-1')).toBe(false);
  });

  it('close-then-load: closed, then loaded with the new servers in the same process, before the next prompt; the replay is not news', async () => {
    const h = await running({ ...COPILOT_PROFILE, reload: 'close-load' }, { replay: true });
    expect(h.acp.reloadServers('s-1')).toBe(true);
    h.acp.send('s-1', 'now the calendar', { commandId: 'c-next', expiresAt: Infinity });
    for (let i = 0; i < 4; i++) await h.tick();
    const order = h.server
      .methods()
      .filter((m) => ['session/close', 'session/load', 'session/prompt'].includes(m));
    expect(order).toEqual(['session/prompt', 'session/close', 'session/load', 'session/prompt']);
    const [load] = loads(h.server.sent);
    expect(load).toMatchObject({ sessionId: 's-1', cwd: h.project });
    expect((load!['mcpServers'] as Array<{ name: string }>).map((s) => s.name)).toEqual([
      'pa_gmail_a',
      'pa_cal_b',
    ]);
    expect(h.outputs()).not.toContain('OLD REPLY');
  });

  it('Cursor: session/load only (no close)', async () => {
    const h = await running(CURSOR_PROFILE);
    h.acp.reloadServers('s-1');
    h.acp.send('s-1', 'go', { commandId: 'c-next', expiresAt: Infinity });
    for (let i = 0; i < 4; i++) await h.tick();
    expect(h.server.methods()).not.toContain('session/close');
    expect(loads(h.server.sent)).toHaveLength(1);
  });

  it('a refused load opens the chat again with the servers it had, says so, and the message still runs', async () => {
    const h = await running(CURSOR_PROFILE, { refuseLoad: true });
    h.acp.reloadServers('s-1');
    h.acp.send('s-1', 'go', { commandId: 'c-next', expiresAt: Infinity });
    for (let i = 0; i < 6; i++) await h.tick();
    const all = loads(h.server.sent);
    expect(all).toHaveLength(2);
    expect((all[1]!['mcpServers'] as Array<{ name: string }>).map((s) => s.name)).toEqual(['pa_gmail_a']);
    expect(h.outputs().some((t) => /couldn’t be loaded/.test(String(t)))).toBe(true);
    expect(h.server.methods().filter((m) => m === 'session/prompt')).toHaveLength(2);
  });

  it('an agent without a reload (Antigravity) is never reloaded', async () => {
    const h = await running({ provider: 'antigravity', name: 'Antigravity', mode: () => [] });
    expect(h.acp.reloadServers('s-1')).toBe(false);
  });
});
