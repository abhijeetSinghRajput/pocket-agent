import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IntegrationInput } from '../src/integrations/config.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { NEW_TOOLS_ASK, effectivePolicy } from '../src/integrations/policy.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { asAddedBefore37 } from './fixtures/pre-37-defaults.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Milestone 9.1: every tool of a connection added from 3.7.0 on starts at Ask, read-only ones included; connections
 * added before keep exactly what they had. The choice is written as explicit Ask settings, which older agents respect.
 */

const STDIO_SERVER = path.join(import.meta.dirname, 'fixtures', 'mcp-stdio-server.mjs');
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const fixture = (id = 'fx', extra: Partial<IntegrationInput> = {}): IntegrationInput => ({
  id,
  name: 'Fixture',
  transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER], env: {} },
  ...extra,
});

async function pc(opts: { before37?: boolean; input?: IntegrationInput } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-m91-'));
  const store = IntegrationStore.inHome(home);
  const vault = Vault.inHome(home, testProtector);
  await store.add(opts.input ?? fixture());
  if (opts.before37) await asAddedBefore37(store);
  const gateway = new McpGateway({ store, vault, version: 'test' });
  await gateway.reload();
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true });
  });
  const policies = async () => Object.fromEntries((await gateway.tools('fx')).map((t) => [t.name, t.policy]));
  const stored = async () => (await store.require('fx')).tools;
  return { home, store, gateway, policies, stored };
}

describe('new connections: every tool starts at Ask (M9.1)', () => {
  it('marks a new connection, shows Ask for every tool (read-only too) and writes each Ask down', async () => {
    const p = await pc();
    expect((await p.stored())[NEW_TOOLS_ASK]).toBe('ask');
    const policies = await p.policies();
    // echo, env_check and ask_server are read-only on the fixture server: Ask all the same.
    expect(policies['echo']).toBe('ask');
    expect(policies['env_check']).toBe('ask');
    expect(Object.values(policies).every((x) => x === 'ask')).toBe(true);
    await p.gateway.settled();
    const tools = await p.stored();
    for (const name of Object.keys(policies)) expect(tools[name], name).toBe('ask');
  });

  it('a read-only tool waits for approval instead of running', async () => {
    const p = await pc();
    const r = await p.gateway.callTool('fx', 'codex', 'echo', { text: 'hi' });
    expect(r.isError).toBe(true);
    // No approver here, so nobody could be asked (3.18.4: no longer reported as "the user did not allow").
    expect(JSON.stringify(r.content)).toContain("needs the user's approval on the phone, which isn't possible right now");
    expect(JSON.stringify(r.content)).toContain('it was not run');
  });

  it('the owner can still allow a tool; a later discovery never overwrites that choice', async () => {
    const p = await pc();
    await p.gateway.settled();
    await p.store.setToolPolicy('fx', { name: 'echo', annotations: { readOnlyHint: true } }, 'allow');
    await p.gateway.reload();
    expect((await p.policies())['echo']).toBe('allow');
    await p.gateway.settled();
    expect((await p.stored())['echo']).toBe('allow');
  });

  it('sensitive tools still never become Allow; Off stays Off', async () => {
    const p = await pc({ input: fixture('fx', { tools: { tidy: 'off' } }) });
    const policies = await p.policies();
    expect(policies['send_note']).toBe('ask');
    expect(policies['tidy']).toBe('off');
    await p.gateway.settled();
    expect((await p.stored())['tidy']).toBe('off');
  });

  it('the marker is never a tool: not listed, not callable, ignored by policies of real tools', async () => {
    const p = await pc();
    expect((await p.gateway.tools('fx')).some((t) => t.name === NEW_TOOLS_ASK)).toBe(false);
    expect(effectivePolicy({ sensitive: [], tools: { [NEW_TOOLS_ASK]: 'ask' } }, { name: 'x' })).toBe('ask');
    expect(
      effectivePolicy(
        { sensitive: [], tools: { [NEW_TOOLS_ASK]: 'ask', x: 'allow' } },
        { name: 'x', annotations: { readOnlyHint: true } },
      ),
    ).toBe('allow');
  });
});

describe('connections added before 3.7.0 keep their permissions (M9.1)', () => {
  it('read-only tools keep running without asking, and nothing is written for them', async () => {
    const p = await pc({ before37: true });
    expect((await p.policies())['echo']).toBe('allow');
    const r = await p.gateway.callTool('fx', 'codex', 'echo', { text: 'hi' });
    expect(r.isError).toBeFalsy();
    await p.gateway.settled();
    expect(await p.stored()).toEqual({});
  });

  it('an upgrade never adds the marker to an existing record (file unchanged by reload and discovery)', async () => {
    const p = await pc({ before37: true });
    const before = await readFile(path.join(p.home, 'integrations.json'), 'utf8');
    await p.gateway.reload();
    await p.gateway.tools('fx');
    await p.gateway.settled();
    const after = JSON.parse(await readFile(path.join(p.home, 'integrations.json'), 'utf8')) as {
      integrations: Array<{ tools: Record<string, string> }>;
    };
    expect(after.integrations[0]!.tools[NEW_TOOLS_ASK]).toBeUndefined();
    expect(JSON.parse(before).integrations[0].tools).toEqual(after.integrations[0]!.tools);
  });
});
