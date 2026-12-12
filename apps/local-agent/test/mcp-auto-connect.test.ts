import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IntegrationInput } from '../src/integrations/config.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { mirrorOf } from '../src/integrations/snapshot.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Connections check themselves in the PC agent (autoConnect): a sign-in or new key shows "Connected" with the
 * tools without a Test, remote servers connect at start-up, failures retry with back-off, and the last tool list
 * is kept (in memory and on disk) without claiming a live connection.
 */

const STDIO_SERVER = path.join(import.meta.dirname, 'fixtures', 'mcp-stdio-server.mjs');

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const stdio = (id = 'fx'): IntegrationInput => ({
  id,
  name: 'Fixture',
  transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER], env: {} },
});

const http = (id = 'mail', extra: Partial<IntegrationInput> = {}): IntegrationInput => ({
  id,
  name: 'Mail',
  transport: { type: 'http', url: 'https://mail.example.test/mcp', headers: {} },
  ...extra,
});

async function home(integrations: IntegrationInput[]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-auto-'));
  const store = IntegrationStore.inHome(dir);
  const vault = Vault.inHome(dir, testProtector);
  for (const i of integrations) await store.add(i);
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return { dir, store, vault };
}

async function start(
  h: Awaited<ReturnType<typeof home>>,
  fetchFn: typeof fetch,
  opts: { autoConnect?: boolean } = {},
) {
  let changes = 0;
  const gateway = new McpGateway({
    store: h.store,
    vault: h.vault,
    fetch: fetchFn,
    version: 'test',
    autoConnect: opts.autoConnect ?? true,
    toolCacheFile: path.join(h.dir, 'mcp-tools-cache.json'),
  });
  gateway.onChanged = () => changes++;
  await gateway.reload();
  // Registered after the home's cleanup, so it runs first (LIFO).
  cleanups.push(() => gateway.close());
  return { gateway, changes: () => changes };
}

const stateOf = (g: McpGateway, id: string) => g.parts().find((p) => p.config.id === id)!.status;

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Counts MCP requests by method. */
function counting(fx: ReturnType<typeof httpFixture>) {
  const methods: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    if (typeof init?.body === 'string') {
      try {
        const m = (JSON.parse(init.body) as { method?: string }).method;
        if (m) methods.push(m);
      } catch {
        /* not JSON */
      }
    }
    return fx.fetch(input as string, init);
  };
  return { fetchFn, methods };
}

describe('MCP connections check themselves', () => {
  it('connects a remote server at start-up and lists its tools, with no Test', async () => {
    const fx = httpFixture();
    const h = await home([http()]);
    const { gateway, changes } = await start(h, fx.fetch as typeof fetch);
    await waitFor(
      () => stateOf(gateway, 'mail').state === 'ready' && Boolean(stateOf(gateway, 'mail').tools),
    );
    expect(stateOf(gateway, 'mail').tools!.map((t) => t.name)).toContain('search_threads');
    // The app's mirror was told (Connecting…, then Connected).
    expect(changes()).toBeGreaterThan(0);
  });

  it('leaves a local (stdio) server alone at start-up: it starts on first use', async () => {
    const fx = httpFixture();
    const h = await home([stdio()]);
    const { gateway } = await start(h, fx.fetch as typeof fetch);
    await new Promise((r) => setTimeout(r, 300));
    expect(stateOf(gateway, 'fx').state).toBe('idle');
  });

  it('does nothing by itself without autoConnect (the CLI)', async () => {
    const fx = httpFixture();
    const h = await home([http()]);
    const { gateway } = await start(h, fx.fetch as typeof fetch, { autoConnect: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(stateOf(gateway, 'mail').state).toBe('idle');
  });

  it('connects right after new credentials (a sign-in) and shows the tools', async () => {
    const fx = httpFixture();
    fx.requiredToken = 'good-token';
    const h = await home([
      http('mail', { secrets: [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }] }),
    ]);
    await h.vault.setSecret('mail', 'Authorization', 'old-token');
    const { gateway } = await start(h, fx.fetch as typeof fetch);
    await waitFor(() => ['needs_auth', 'error'].includes(stateOf(gateway, 'mail').state));
    // The user signs in again: the new token is stored and the connection reset, as a sign-in does.
    await h.vault.setSecret('mail', 'Authorization', 'good-token');
    await gateway.reconnect('mail');
    await waitFor(
      () => stateOf(gateway, 'mail').state === 'ready' && Boolean(stateOf(gateway, 'mail').tools),
    );
  });

  it('checks a local server once when it is added from the phone (a user action), not at start-up', async () => {
    const fx = httpFixture();
    const h = await home([]);
    const { gateway } = await start(h, fx.fetch as typeof fetch);
    await h.store.add(stdio());
    await gateway.reload();
    await waitFor(
      () => stateOf(gateway, 'fx').state === 'ready' && Boolean(stateOf(gateway, 'fx').tools),
      20_000,
    );
  });

  it('runs one check at a time: start-up, a sign-in and Test taps share one connection', async () => {
    const fx = httpFixture();
    const { fetchFn, methods } = counting(fx);
    const h = await home([http()]);
    const { gateway } = await start(h, fetchFn);
    const [a, b, c] = await Promise.all([gateway.test('mail'), gateway.test('mail'), gateway.test('mail')]);
    expect([a.state, b.state, c.state]).toEqual(['ready', 'ready', 'ready']);
    const handshakes = methods.filter((m) => m === 'initialize' || m === 'server/discover').length;
    expect(handshakes).toBeLessThanOrEqual(1);
    expect(methods.filter((m) => m === 'tools/list').length).toBe(1);
  });

  it('retries a failed connection by itself, waiting longer each time', async () => {
    const fx = httpFixture();
    let down = 1;
    const flaky: typeof fetch = async (input, init) => {
      if (down > 0) {
        down--;
        throw new TypeError('fetch failed (network down)');
      }
      return fx.fetch(input as string, init);
    };
    const h = await home([http()]);
    const { gateway } = await start(h, flaky);
    await waitFor(() => stateOf(gateway, 'mail').state === 'error');
    // No Test: the back-off timer connects again once the network is back.
    await waitFor(() => stateOf(gateway, 'mail').state === 'ready', 15_000);
  }, 20_000);

  it('keeps the last tools after the connection closes, without claiming it is connected', async () => {
    const fx = httpFixture();
    const h = await home([http()]);
    const { gateway } = await start(h, fx.fetch as typeof fetch, { autoConnect: false });
    await gateway.test('mail');
    await h.store.update('mail', (c) => {
      c.enabled = false;
    });
    await gateway.reload();
    const s = stateOf(gateway, 'mail');
    expect(s.state).toBe('disabled');
    expect(s.tools).toBeUndefined();
    expect(s.lastTools!.map((t) => t.name)).toContain('search_threads');
    const config = (await h.store.read()).integrations[0]!;
    const mirror = mirrorOf(config, s, null);
    expect(mirror.tools.map((t) => t.name)).toContain('search_threads');
  });

  it('shows the tools saved by an earlier run before the server is used again', async () => {
    const fx = httpFixture();
    const h = await home([stdio()]);
    const first = await start(h, fx.fetch as typeof fetch, { autoConnect: false });
    await first.gateway.test('fx');
    await first.gateway.close();
    const saved = JSON.parse(await readFile(path.join(h.dir, 'mcp-tools-cache.json'), 'utf8')) as {
      tools: Record<string, Array<{ name: string }>>;
    };
    expect(saved.tools['fx']!.map((t) => t.name)).toContain('echo');

    const second = await start(h, fx.fetch as typeof fetch);
    const s = stateOf(second.gateway, 'fx');
    // Not started (stdio at start-up), not "connected", but its tools are known.
    expect(s.state).toBe('idle');
    expect(s.tools).toBeUndefined();
    expect(s.lastTools!.map((t) => t.name)).toContain('echo');
    // A call still lists the server live first (policies use fresh lists only).
    const tools = await second.gateway.tools('fx');
    expect(tools.map((t) => t.name)).toContain('echo');
    expect(stateOf(second.gateway, 'fx').state).toBe('ready');
  });
});
