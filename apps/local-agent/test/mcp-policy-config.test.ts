import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GMAIL_MCP_URL, GMAIL_SENSITIVE, TEMPLATES } from '../src/integrations/catalog.js';
import { allowsAgent, IntegrationConfig } from '../src/integrations/config.js';
import {
  assertPolicyAllowed,
  denyChoice,
  effectivePolicy,
  filterChoices,
  isSensitive,
  onceChoice,
} from '../src/integrations/policy.js';
import { IntegrationStore } from '../src/integrations/store.js';

const none = { sensitive: [] as string[], tools: {} as Record<string, 'allow' | 'ask' | 'off'> };

describe('integration tool policy', () => {
  it('recognises sensitive tools by name, server hint or the owner/catalog list', () => {
    for (const name of [
      'send_message',
      'reply',
      'forward',
      'trash_thread',
      'deleteFile',
      'remove-user',
      'merge_pull_request',
      'push_files',
      'publish_post',
      'transfer_funds',
      'mark_thread_spam',
    ])
      expect(isSensitive(none, { name }), name).toBe(true);
    for (const name of [
      'search_threads',
      'get_thread',
      'list_filters',
      'get_post',
      'search_spam',
      'create_draft',
      'echo',
      'list_labels',
      'sendgrid_stats_get',
    ])
      expect(isSensitive(none, { name }), name).toBe(false);
    expect(isSensitive(none, { name: 'tidy', annotations: { destructiveHint: true } })).toBe(true);
    expect(isSensitive({ sensitive: ['create_draft'] }, { name: 'create_draft' })).toBe(true);
    // A read verb doesn't hide a destructive hint.
    expect(isSensitive(none, { name: 'get_and_purge', annotations: { destructiveHint: true } })).toBe(true);
  });

  it('defaults: read-only tools allowed, everything else asks, sensitive always asks', () => {
    expect(effectivePolicy(none, { name: 'search', annotations: { readOnlyHint: true } })).toBe('allow');
    expect(effectivePolicy(none, { name: 'create_label' })).toBe('ask');
    expect(effectivePolicy(none, { name: 'send_message', annotations: { readOnlyHint: true } })).toBe('ask');
  });

  it('owner overrides apply, but "allow" on a sensitive tool is clamped to "ask"', () => {
    const c = {
      sensitive: [],
      tools: { create_label: 'allow', search: 'off', send_message: 'allow', reply: 'off' } as const,
    };
    expect(effectivePolicy(c, { name: 'create_label' })).toBe('allow');
    expect(effectivePolicy(c, { name: 'search', annotations: { readOnlyHint: true } })).toBe('off');
    expect(effectivePolicy(c, { name: 'send_message' })).toBe('ask');
    expect(effectivePolicy(c, { name: 'reply' })).toBe('off');
    expect(() => assertPolicyAllowed(none, { name: 'send_message' }, 'allow')).toThrow(/never "allow"/);
    expect(() => assertPolicyAllowed(none, { name: 'send_message' }, 'off')).not.toThrow();
    expect(() => assertPolicyAllowed(none, { name: 'create_label' }, 'allow')).not.toThrow();
  });

  it('removes every "always" choice for sensitive tools', () => {
    const google = [
      { value: 'ALLOW_ONCE', label: 'Allow once' },
      { value: 'ALLOW_AUDIENCE_ALWAYS', label: 'Always allow for this recipient' },
      { value: 'ALLOW_TOOL_ALWAYS', label: 'Always allow this tool' },
      { value: 'DENY_ONCE', label: "Don't allow" },
    ];
    expect(filterChoices(google, true).map((c) => c.value)).toEqual(['ALLOW_ONCE', 'DENY_ONCE']);
    expect(filterChoices(google, false)).toHaveLength(4);
    expect(onceChoice(google)?.value).toBe('ALLOW_ONCE');
    expect(denyChoice(google)?.value).toBe('DENY_ONCE');
  });

  it('Gmail: send, reply, forward, trash and spam are sensitive even though Google does not mark them', () => {
    const gmail = IntegrationConfig.parse(TEMPLATES['gmail']!.build({}));
    for (const name of [
      'send_message',
      'reply',
      'forward',
      'trash_message',
      'mark_thread_spam',
      'create_filter',
    ])
      expect(
        effectivePolicy(gmail, { name, annotations: { readOnlyHint: false, destructiveHint: false } }),
        name,
      ).toBe('ask');
    expect(effectivePolicy(gmail, { name: 'search_threads', annotations: { readOnlyHint: true } })).toBe(
      'allow',
    );
    expect(gmail.transport).toMatchObject({ type: 'http', url: GMAIL_MCP_URL });
    expect(gmail.auth.kind).toBe('google');
    expect(GMAIL_SENSITIVE).toContain('send_message');
  });
});

describe('integration config', () => {
  const base = {
    id: 'srv',
    name: 'Server',
    transport: { type: 'stdio', command: 'node', args: [] },
  } as const;

  it('validates ids, urls and environment', () => {
    expect(IntegrationConfig.safeParse(base).success).toBe(true);
    expect(IntegrationConfig.safeParse({ ...base, id: 'Bad.Id' }).success).toBe(false);
    expect(IntegrationConfig.safeParse({ ...base, id: 'x' }).success).toBe(false);
    const http = (url: string) =>
      IntegrationConfig.safeParse({ ...base, transport: { type: 'http', url } }).success;
    expect(http('https://example.com/mcp')).toBe(true);
    expect(http('http://localhost:3000/mcp')).toBe(true);
    expect(http('http://127.0.0.1:3000/mcp')).toBe(true);
    expect(http('http://example.com/mcp')).toBe(false);
    expect(http('https://user:pass@example.com/mcp')).toBe(false);
    expect(http('file:///etc/passwd')).toBe(false);
    for (const k of ['PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'path'])
      expect(
        IntegrationConfig.safeParse({ ...base, transport: { ...base.transport, env: { [k]: 'x' } } }).success,
        k,
      ).toBe(false);
  });

  it('keeps secrets on the right channel: env for stdio, headers for HTTP', () => {
    expect(
      IntegrationConfig.safeParse({ ...base, secrets: [{ name: 'TOKEN', target: 'header' }] }).success,
    ).toBe(false);
    expect(
      IntegrationConfig.safeParse({ ...base, secrets: [{ name: 'TOKEN', target: 'env' }] }).success,
    ).toBe(true);
    const http = { ...base, transport: { type: 'http', url: 'https://x.test/mcp' } };
    expect(
      IntegrationConfig.safeParse({ ...http, secrets: [{ name: 'TOKEN', target: 'env' }] }).success,
    ).toBe(false);
    expect(
      IntegrationConfig.safeParse({ ...base, auth: { kind: 'google', scopes: ['https://x.test/s'] } })
        .success,
    ).toBe(false);
  });

  it('per-agent enablement only accepts known agents', () => {
    const c = IntegrationConfig.parse({ ...base, agents: ['codex', 'cursor'] });
    expect(allowsAgent(c, 'codex')).toBe(true);
    expect(allowsAgent(c, 'claude-code')).toBe(false);
    expect(allowsAgent(IntegrationConfig.parse(base), 'antigravity')).toBe(true);
    expect(allowsAgent(IntegrationConfig.parse(base), 'cli')).toBe(false);
    expect(IntegrationConfig.safeParse({ ...base, agents: ['someone-else'] }).success).toBe(false);
  });

  it('templates: filesystem needs folders and pins its package version', () => {
    expect(() => TEMPLATES['filesystem']!.build({})).toThrow(/folder/);
    const fs = IntegrationConfig.parse(TEMPLATES['filesystem']!.build({ folders: ['C:\\work'] }));
    expect(fs.transport).toMatchObject({ type: 'stdio', command: 'npx' });
    const args = (fs.transport as { args: string[] }).args;
    expect(args.some((a) => /@modelcontextprotocol\/server-filesystem@\d+\.\d+\.\d+$/.test(a))).toBe(true);
    const gh = IntegrationConfig.parse(TEMPLATES['github']!.build({}));
    expect(gh.secrets).toEqual([{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }]);
  });
});

describe('integration store (integrations.json)', () => {
  let home = '';
  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  it('adds, updates, enables, removes, and refuses duplicates and id changes', async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'pa-store-'));
    const store = IntegrationStore.inHome(home);
    expect(await store.list()).toEqual([]);
    await store.add({ id: 'one', name: 'One', transport: { type: 'stdio', command: 'node' } });
    await expect(
      store.add({ id: 'one', name: 'Again', transport: { type: 'stdio', command: 'node' } }),
    ).rejects.toThrow(/already exists/);
    await store.setEnabled('one', false);
    expect((await store.require('one')).enabled).toBe(false);
    await expect(store.update('one', (c) => void (c.id = 'two'))).rejects.toThrow(/cannot change/);
    await expect(
      store.update('one', (c) => void ((c.transport as { command: string }).command = '')),
    ).rejects.toThrow();
    expect(await store.remove('one')).toBe(true);
    expect(await store.remove('one')).toBe(false);
    await expect(store.require('one')).rejects.toThrow(/No integration/);
  });

  it('serialises concurrent changes without losing any', async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'pa-store-'));
    const store = IntegrationStore.inHome(home);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.add({ id: `srv_${i}`, name: `S${i}`, transport: { type: 'stdio', command: 'node' } }),
      ),
    );
    expect((await store.list()).map((c) => c.id).sort()).toHaveLength(8);
  });

  it('never writes a secret into integrations.json', async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'pa-store-'));
    const store = IntegrationStore.inHome(home);
    await store.add(TEMPLATES['github']!.build({}));
    const raw = await readFile(store.file, 'utf8');
    expect(raw).toContain('"Authorization"');
    expect(JSON.parse(raw).integrations[0].secrets).toEqual([
      { name: 'Authorization', target: 'header', prefix: 'Bearer ' },
    ]);
  });

  it('reports a broken file instead of silently using defaults', async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'pa-store-'));
    const store = IntegrationStore.inHome(home);
    await (
      await import('node:fs/promises')
    ).writeFile(store.file, JSON.stringify({ version: 1, integrations: [{ id: 'X' }] }));
    await expect(store.list()).rejects.toThrow(/not valid/);
  });
});
