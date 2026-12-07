import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalBroker } from '../src/approvals.js';
import { ChatGrants, type GrantKey } from '../src/integrations/chat-grants.js';
import type { IntegrationInput } from '../src/integrations/config.js';
import {
  ALLOW_ONCE,
  DENY,
  McpGateway,
  REQUEST_ACCESS,
  parseAccess,
  type ApprovalRequest,
  type Approver,
} from '../src/integrations/gateway.js';
import {
  DEFAULT_TRASH_COUNT,
  GRANT_TTL_MS,
  NEVER_GRANTED_GMAIL,
  grantKeyOf,
  rememberText,
} from '../src/integrations/grant-groups.js';
import { PhoneApprover, SessionRefs } from '../src/integrations/phone-approver.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type Answer = string | null | { choice: string; forChat: true };

/** Answers from a script; `{ forChat }` is the phone's "Allow for this chat" (remember). */
function scripted(...answers: Answer[]): Approver & { asked: ApprovalRequest[] } {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    decide: async (req) => {
      asked.push(req);
      const a = answers.length ? answers.shift()! : null;
      if (a && typeof a === 'object') {
        req.grant?.accept();
        return a.choice;
      }
      return a;
    },
  };
}
const forChat = (choice: string = ALLOW_ONCE): Answer => ({ choice, forChat: true });

let clock = Date.parse('2026-12-07T12:00:00Z');

async function setup(approver: Approver, reports: string[] = []) {
  const fx = httpFixture();
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-grants-'));
  const store = IntegrationStore.inHome(home);
  const vault = Vault.inHome(home, testProtector);
  const gmail: IntegrationInput = {
    id: 'gmail',
    name: 'Gmail',
    provider: 'gmail',
    transport: { type: 'http', url: 'https://mail.example.test/mcp', headers: {} },
  };
  await store.add(gmail);
  const logs: string[] = [];
  const gateway = new McpGateway({
    store,
    vault,
    approver,
    fetch: fx.fetch,
    log: (_l, m) => logs.push(m),
    version: 'test',
    grants: new ChatGrants({
      now: () => clock,
      report: (_ref, _agent, text) => reports.push(text),
      reportEveryMs: 0,
    }),
  });
  await gateway.reload();
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true });
  });
  return { gateway, fx, logs };
}

const CHAT = 'chat-ref-1';
const label = (g: McpGateway, n: number, ref = CHAT, agent = 'opencode') =>
  g.callTool('gmail', agent, 'label_thread', { threadId: `t${n}`, labelIds: ['L1'] }, undefined, ref);
const trash = (g: McpGateway, n: number, ref = CHAT) =>
  g.callTool('gmail', 'opencode', 'trash_thread', { threadId: `t${n}` }, undefined, ref);
const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? '').join('');

describe('grant groups', () => {
  it('never puts send, reply, forward, filters or sensitive labels in a group', () => {
    for (const tool of NEVER_GRANTED_GMAIL) {
      expect(grantKeyOf('gmail', tool, { sensitive: true, changed: false })).toBeNull();
      expect(grantKeyOf('gmail', tool, { sensitive: false, changed: false })).toBeNull();
    }
    expect(grantKeyOf('gmail', 'some_new_tool', { sensitive: false, changed: false })).toBeNull();
    expect(grantKeyOf('gmail', 'constructor', { sensitive: false, changed: false })).toBeNull();
  });

  it('groups Gmail organising, drafts, trash/spam and reads', () => {
    const g = (t: string) => grantKeyOf('gmail', t, { sensitive: false, changed: false });
    expect(['label_thread', 'unlabel_message', 'create_label', 'update_message_labels'].map(g)).toEqual(
      Array(4).fill('organise'),
    );
    expect(['trash_thread', 'mark_message_spam', 'untrash_thread'].map(g)).toEqual(Array(3).fill('trash'));
    expect(g('create_draft')).toBe('drafts');
    expect(g('search_threads')).toBe('read');
  });

  it('drops a tool whose definition changed; other providers: per tool, never sensitive ones', () => {
    expect(grantKeyOf('gmail', 'label_thread', { sensitive: false, changed: true })).toBeNull();
    expect(grantKeyOf('github', 'create_issue', { sensitive: false, changed: false })).toBe(
      'tool:create_issue',
    );
    expect(grantKeyOf('github', 'merge_pull_request', { sensitive: true, changed: false })).toBeNull();
  });
});

describe('chat approvals in the gateway', () => {
  it('asks once with "Allow for this chat", then labels the rest without asking', async () => {
    const reports: string[] = [];
    const approver = scripted(forChat());
    const { gateway, fx, logs } = await setup(approver, reports);
    for (let i = 0; i < 40; i++) expect((await label(gateway, i)).isError).toBeFalsy();
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]!.grant?.remember).toBe(rememberText('organise', 'Gmail'));
    expect(fx.executed.filter((t) => t === 'label_thread')).toHaveLength(40);
    expect(logs.filter((l) => l.includes('under chat approval "organise"'))).toHaveLength(39);
    expect(reports.at(-1)).toMatch(/Gmail · organise: 39 done in this chat/);
  });

  it('"Allow" (once) makes no grant: the next call asks again', async () => {
    const approver = scripted(ALLOW_ONCE, ALLOW_ONCE);
    const { gateway } = await setup(approver);
    await label(gateway, 1);
    await label(gateway, 2);
    expect(approver.asked).toHaveLength(2);
  });

  it('a grant is for one chat and one agent only', async () => {
    const approver = scripted(forChat(), ALLOW_ONCE, ALLOW_ONCE);
    const { gateway } = await setup(approver);
    await label(gateway, 1);
    await label(gateway, 2);
    await label(gateway, 3, 'other-chat');
    await label(gateway, 4, CHAT, 'cursor');
    expect(approver.asked.map((r) => r.sessionRef)).toEqual([CHAT, 'other-chat', CHAT]);
  });

  it('without a chat (terminal, no reference) nothing is offered for the chat', async () => {
    const approver = scripted(ALLOW_ONCE);
    const { gateway } = await setup(approver);
    await gateway.callTool('gmail', 'opencode', 'label_thread', { threadId: 't', labelIds: [] });
    expect(approver.asked[0]!.grant).toBeUndefined();
  });

  it('sending always asks and is never offered for the chat, even with every group granted', async () => {
    const approver = scripted(ALLOW_ONCE, ALLOW_ONCE, DENY);
    const { gateway, fx } = await setup(approver);
    const r = await gateway.handleBridge(
      'gmail',
      'opencode',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: REQUEST_ACCESS,
          arguments: { groups: [{ group: 'organise' }, { group: 'drafts' }, { group: 'trash', count: 5 }] },
        },
      },
      undefined,
      CHAT,
    );
    expect(JSON.stringify(r)).toMatch(/Approved for this chat/);
    for (const n of [1, 2]) {
      await gateway.callTool(
        'gmail',
        'opencode',
        'send_message',
        { to: `x${n}@example.com` },
        undefined,
        CHAT,
      );
    }
    const sends = approver.asked.filter((a) => a.tool === 'send_message');
    expect(sends).toHaveLength(2);
    expect(sends.every((a) => a.grant === undefined)).toBe(true);
    expect(fx.executed.filter((t) => t === 'send_message')).toHaveLength(1);
  });

  it('trash: "Allow for this chat" covers 25 more, then asks again', async () => {
    const approver = scripted(forChat(), ALLOW_ONCE);
    const { gateway, fx } = await setup(approver);
    for (let i = 0; i < DEFAULT_TRASH_COUNT + 2; i++) await trash(gateway, i);
    expect(approver.asked).toHaveLength(2);
    expect(approver.asked[0]!.grant?.remember).toMatch(/up to 25 more emails to Trash/);
    expect(approver.asked[0]!.sensitive).toBe(true);
    expect(fx.executed.filter((t) => t === 'trash_thread')).toHaveLength(DEFAULT_TRASH_COUNT + 2);
  });

  it('a grant ends after an hour', async () => {
    const approver = scripted(forChat(), ALLOW_ONCE);
    const { gateway } = await setup(approver);
    await label(gateway, 1);
    await label(gateway, 2);
    clock += GRANT_TTL_MS;
    await label(gateway, 3);
    expect(approver.asked).toHaveLength(2);
  });

  it('a grant ends with the chat and when revoked', async () => {
    const approver = scripted(forChat(), ALLOW_ONCE, forChat(), ALLOW_ONCE);
    const { gateway } = await setup(approver);
    await label(gateway, 1);
    gateway.grants.releaseRef(CHAT);
    await label(gateway, 2);
    await label(gateway, 3, 'chat-2');
    expect(gateway.grants.revoke()).toBe(1);
    await label(gateway, 4, 'chat-2');
    expect(approver.asked).toHaveLength(4);
  });

  it("answers the server's own prompt on a read once the chat allowed reads", async () => {
    const approver = scripted(forChat('ALLOW_ONCE'));
    const { gateway, fx } = await setup(approver);
    for (const q of ['a', 'b', 'c']) {
      await gateway.callTool('gmail', 'opencode', 'search_threads', { query: q }, undefined, CHAT);
    }
    expect(approver.asked).toHaveLength(1);
    expect(approver.asked[0]).toMatchObject({ kind: 'server' });
    expect(approver.asked[0]!.grant?.remember).toMatch(/^Read Gmail/);
    expect(fx.answers.map((a) => a.choice)).toEqual(['ALLOW_ONCE', 'ALLOW_ONCE', 'ALLOW_ONCE']);
  });
});

describe('request_access', () => {
  const call = (g: McpGateway, args: Record<string, unknown>, ref: string | null = CHAT) =>
    g.handleBridge(
      'gmail',
      'opencode',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: REQUEST_ACCESS, arguments: args } },
      undefined,
      ref ?? undefined,
    ) as Promise<{ result: { isError?: boolean; content: Array<{ type: string; text?: string }> } }>;

  it('is listed for Gmail and known to the agents as a bridge tool', async () => {
    const { gateway } = await setup(scripted());
    const r = (await gateway.handleBridge('gmail', 'opencode', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(r.result.tools.map((t) => t.name)).toContain(REQUEST_ACCESS);
    expect(gateway.cachedToolNames('gmail')).toContain(REQUEST_ACCESS);
  });

  it('one card up front, then the whole task runs; trash stops at the approved count', async () => {
    const approver = scripted(ALLOW_ONCE, DENY);
    const { gateway, fx } = await setup(approver);
    const r = await call(gateway, {
      groups: [{ group: 'organise' }, { group: 'trash', count: 3 }],
      reason: 'Tidy   the inbox',
    });
    expect(r.result.isError).toBeFalsy();
    expect(text(r.result)).toMatch(/Organise Gmail.*Move up to 3 more emails to Trash/);
    expect(approver.asked).toHaveLength(1);
    const card = approver.asked[0]!;
    expect(card).toMatchObject({ tool: REQUEST_ACCESS, sensitive: true, sessionRef: CHAT });
    expect(card.fields).toContainEqual({ label: 'Agent says', value: 'Tidy the inbox' });
    for (let i = 0; i < 20; i++) await label(gateway, i);
    for (let i = 0; i < 4; i++) await trash(gateway, i);
    expect(approver.asked).toHaveLength(2);
    expect(fx.executed.filter((t) => t === 'label_thread')).toHaveLength(20);
    expect(fx.executed.filter((t) => t === 'trash_thread')).toHaveLength(3);
  });

  it('a denied card grants nothing', async () => {
    const approver = scripted(DENY, ALLOW_ONCE);
    const { gateway } = await setup(approver);
    expect((await call(gateway, { groups: [{ group: 'organise' }] })).result.isError).toBe(true);
    await label(gateway, 1);
    expect(approver.asked).toHaveLength(2);
  });

  it('refuses unknown groups, sending, a missing trash count and calls without a chat, without asking', async () => {
    const approver = scripted();
    const { gateway } = await setup(approver);
    for (const args of [
      { groups: [{ group: 'send' }] },
      { groups: [{ group: 'trash' }] },
      { groups: [{ group: 'trash', count: 501 }] },
      { groups: [] },
      { groups: [{ group: 'organise' }, { group: 'organise' }] },
    ]) {
      expect((await call(gateway, args)).result.isError).toBe(true);
    }
    expect((await call(gateway, { groups: [{ group: 'organise' }] }, null)).result.isError).toBe(true);
    expect(approver.asked).toHaveLength(0);
  });

  it('parses the reason clipped to 200 characters', () => {
    const p = parseAccess({ groups: [{ group: 'read' }], reason: 'x'.repeat(300) });
    expect('groups' in p && p.reason.length).toBe(200);
  });
});

describe('ChatGrants', () => {
  const key: GrantKey = { ref: 'r', agent: 'codex', connection: 'c', group: 'organise' };

  it('replaces an approval for the same key and keeps the count', () => {
    let now = 0;
    const g = new ChatGrants({ now: () => now });
    g.add({ ...key, group: 'trash' }, { integrationId: 'gmail', name: 'Gmail', count: 1 });
    expect(g.use({ ...key, group: 'trash' })?.remaining).toBe(0);
    expect(g.use({ ...key, group: 'trash' })).toBeNull();
    g.add(key, { integrationId: 'gmail', name: 'Gmail' });
    now = GRANT_TTL_MS - 1;
    expect(g.use(key)).not.toBeNull();
    now = GRANT_TTL_MS;
    expect(g.use(key)).toBeNull();
    expect(g.list()).toEqual([]);
  });

  it('reports progress at most every interval, plus a trailing line', async () => {
    let now = 0;
    const lines: string[] = [];
    const g = new ChatGrants({ now: () => now, reportEveryMs: 20, report: (_r, _a, t) => lines.push(t) });
    g.add(key, { integrationId: 'gmail', name: 'Gmail' });
    for (let i = 0; i < 5; i++) g.use(key);
    expect(lines).toEqual([]);
    now = 20;
    await new Promise((r) => setTimeout(r, 40));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/organise: 5 done/);
    g.close();
  });
});

describe('PhoneApprover: "Allow for this chat"', () => {
  async function run(remember: boolean | undefined, offered: boolean) {
    const refs = new SessionRefs();
    const ref = refs.create('opencode', 'sess-1');
    const broker = new ApprovalBroker();
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const approver = new PhoneApprover({
      refs,
      broker,
      event: (_s, type, payload) => events.push({ type, payload }),
      remoteEnabled: () => true,
      waitMs: 5_000,
    });
    let accepted = 0;
    const pending = approver.decide({
      kind: 'tool',
      integrationId: 'gmail',
      integrationName: 'Gmail',
      template: 'gmail',
      agent: 'opencode',
      tool: 'label_thread',
      choices: [
        { value: ALLOW_ONCE, label: 'Allow once' },
        { value: DENY, label: "Don't allow" },
      ],
      sensitive: false,
      sessionRef: ref,
      ...(offered ? { grant: { remember: 'Organise Gmail', accept: () => void accepted++ } } : {}),
    });
    await new Promise((r) => setTimeout(r, 5));
    const req = events.find((e) => e.type === 'agent.permission.requested')!.payload;
    broker.decide(req['requestId'] as string, {
      behavior: 'allow',
      ...(remember !== undefined ? { remember } : {}),
    });
    return { choice: await pending, accepted, req };
  }

  it('offers it on the request and makes the grant only when chosen', async () => {
    const chosen = await run(true, true);
    expect(chosen.req['remember']).toBe('Organise Gmail');
    expect(chosen).toMatchObject({ choice: ALLOW_ONCE, accepted: 1 });
    expect((await run(undefined, true)).accepted).toBe(0);
  });

  it('a remember that was not offered grants nothing', async () => {
    const r = await run(true, false);
    expect(r.req['remember']).toBeUndefined();
    expect(r).toMatchObject({ choice: ALLOW_ONCE, accepted: 0 });
  });
});
