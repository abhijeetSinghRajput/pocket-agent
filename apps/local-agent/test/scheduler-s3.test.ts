import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunPolicy } from '@pocket-agent/protocol';
import type { IntegrationInput } from '../src/integrations/config.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import type { RunContext } from '../src/scheduler/runner.js';
import {
  argvMatches,
  combine,
  globToRegExp,
  resolveProgram,
  RunRegistry,
  runDecision,
  policyIntegrations,
  type RunEntry,
} from '../src/scheduler/run-tools.js';
import { asAddedBefore37 } from './fixtures/pre-37-defaults.js';
import { testProtector } from './fixtures/test-protector.js';

const STDIO_SERVER = path.join(import.meta.dirname, 'fixtures', 'mcp-stdio-server.mjs');
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const basePolicy = (over: Partial<RunPolicy> = {}): RunPolicy => ({
  paths: [],
  tools: [],
  commands: [],
  onAskTimeout: 'deny',
  askTimeoutMin: 10,
  ...over,
});

describe('S3: run policy decisions', () => {
  it('denies what is not listed, prefers exact rules, and lets a step narrow', () => {
    const p = basePolicy({
      tools: [
        { tool: 'pa_gmail.*', decision: 'ask' },
        { tool: 'pa_gmail.search_threads', decision: 'allow' },
        { tool: 'pa_workspace.write', match: 'src/**', decision: 'allow' },
        { tool: 'pa_workspace.write', match: 'docs/*.md', decision: 'ask' },
      ],
    });
    expect(runDecision(p, undefined, 'pa_gmail.search_threads')).toBe('allow');
    expect(runDecision(p, undefined, 'pa_gmail.trash_thread')).toBe('ask');
    expect(runDecision(p, undefined, 'pa_notion.search')).toBe('deny');
    expect(runDecision(p, ['pa_gmail.search_threads'], 'pa_gmail.trash_thread')).toBe('deny');
    expect(runDecision(p, undefined, 'pa_workspace.write', 'src/a/b.ts')).toBe('allow');
    expect(runDecision(p, undefined, 'pa_workspace.write', 'docs/readme.md')).toBe('ask');
    expect(runDecision(p, undefined, 'pa_workspace.write', 'secrets/.env')).toBe('deny');
    expect(runDecision(p, undefined, 'pa_workspace.write')).toBe('deny');
    expect(combine('off', 'allow')).toBe('deny');
    expect(combine('ask', 'allow')).toBe('ask');
    expect(combine('allow', 'ask')).toBe('ask');
    expect(combine('allow', 'allow')).toBe('allow');
    expect(policyIntegrations(p)).toEqual(new Set(['gmail']));
  });

  it('matches globs and argv patterns', () => {
    expect(globToRegExp('src/**').test('src/a/b.ts')).toBe(true);
    expect(globToRegExp('**/*.md').test('a/b/c.md')).toBe(true);
    expect(globToRegExp('**/*.md').test('c.md')).toBe(true);
    expect(globToRegExp('*.md').test('a/c.md')).toBe(false);
    expect(argvMatches(['git', 'status'], ['git', 'status'])).toBe(true);
    expect(argvMatches(['git', 'status'], ['git', 'status', '--short'])).toBe(false);
    expect(argvMatches(['npm', 'test', '...'], ['npm', 'test', '--', 'x'])).toBe(true);
    expect(argvMatches(['git', '*'], ['git', 'push'])).toBe(true);
    expect(argvMatches(['git', '*'], ['git', 'push', 'origin'])).toBe(false);
  });
});

async function setup(integrations: IntegrationInput[]) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pa-s3-'));
  const store = IntegrationStore.inHome(home);
  const vault = Vault.inHome(home, testProtector);
  for (const i of integrations) await store.add(i);
  await asAddedBefore37(store);
  const gateway = new McpGateway({ store, vault, log: () => undefined, version: 'test' });
  await gateway.reload();
  const asked: string[] = [];
  const previews: unknown[] = [];
  let answer: 'allow' | 'deny' | 'timeout' = 'deny';
  gateway.runs = new RunRegistry();
  gateway.runAsk = async (_e, req) => {
    asked.push(req.tool);
    previews.push(req.preview);
    return answer;
  };
  gateway.runAllowedPath = async () => true;
  // Like the PC's rule, but the test folders live in the temp folder: hidden segments are blocked.
  gateway.runIsBlocked = (p) => p.split(/[\\/]/).some((seg) => seg.startsWith('.') && seg.length > 1);
  cleanups.push(async () => {
    await gateway.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, gateway, asked, previews, setAnswer: (a: typeof answer) => (answer = a) };
}

function entry(
  policy: RunPolicy,
  calls: Array<Record<string, unknown>>,
  over: Partial<RunContext> = {},
): RunEntry {
  const ctx: RunContext = {
    runId: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    workflowName: 'W',
    agentId: 'claude-code',
    rev: 1,
    policy,
    askTimeoutMs: 1000,
    stepId: 'step',
    signal: new AbortController().signal,
    recordCall: (c) => calls.push(c),
    reportResult: () => ({ ok: true }),
    readSkill: async () => undefined,
    ...over,
  };
  return { ctx, agentId: 'claude-code', integrations: policyIntegrations(policy), title: 'W' };
}

const stdio = (id = 'fx'): IntegrationInput => ({
  id,
  name: 'Fixture',
  transport: { type: 'stdio', command: process.execPath, args: [STDIO_SERVER], env: {} },
});
const textOf = (r: unknown) => JSON.stringify(r);

describe('S3: gateway enforcement for runs', () => {
  it('an agent that would approve everything still gets exactly what the run policy says', async () => {
    const { gateway, asked, setAnswer } = await setup([stdio()]);
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(
      basePolicy({
        tools: [
          { tool: 'pa_fx.echo', decision: 'allow' },
          { tool: 'pa_fx.tidy', decision: 'allow' },
        ],
      }),
      calls,
    );
    const token = gateway.runs!.register(e);
    // tools/list: only what the policy lists (send_note, env_check… are hidden).
    const list = (await gateway.runBridge('fx', token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(['echo', 'tidy']);
    // Allowed: runs.
    const ok = await gateway.runBridge('fx', token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hi' } },
    });
    expect(textOf(ok)).toContain('hi');
    // Not listed: refused, even though the agent calls it directly.
    const no = await gateway.runBridge('fx', token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'send_note', arguments: { text: 'x' } },
    });
    expect(textOf(no)).toContain("Not allowed by this workflow's approved policy");
    // Allowed by the run, but sensitive (destructive tidy), and previews are off by default:
    // refused, and the phone is never asked blind.
    setAnswer('allow');
    const tidy = await gateway.runBridge('fx', token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'tidy', arguments: {} },
    });
    expect(asked).toEqual([]);
    expect(textOf(tidy)).toContain('need an approval preview');
    expect(calls.map((c) => [c['tool'], c['decision'], c['ran']])).toEqual([
      ['pa_fx.echo', 'allow', true],
      ['pa_fx.send_note', 'deny', false],
      ['pa_fx.tidy', 'deny', false],
    ]);
    // An integration outside the policy, an unknown token, a released token: nothing.
    expect(
      textOf(await gateway.runBridge('other', token, { jsonrpc: '2.0', id: 5, method: 'tools/list' })),
    ).toContain('not part of this workflow');
    expect(
      textOf(await gateway.runBridge('fx', 'x'.repeat(32), { jsonrpc: '2.0', id: 6, method: 'tools/list' })),
    ).toContain('has ended');
    gateway.runs!.release(token);
    expect(
      textOf(await gateway.runBridge('fx', token, { jsonrpc: '2.0', id: 7, method: 'tools/list' })),
    ).toContain('has ended');
  });

  it('a step narrows the run policy, and an mcp step goes through the same gate', async () => {
    const { gateway } = await setup([stdio()]);
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(basePolicy({ tools: [{ tool: 'pa_fx.*', decision: 'allow' }] }), calls, {
      stepTools: ['pa_fx.echo'],
    });
    const r = await gateway.callToolForRun(e, 'fx', 'env_check', {});
    expect(textOf(r)).toContain("Not allowed by this workflow's approved policy");
    const ok = await gateway.callToolForRun(e, 'fx', 'echo', { text: 'yo' });
    expect(textOf(ok)).toContain('yo');
  });
});

describe('S3: programs come from PATH only', () => {
  it('never runs a relative path or a program from the working folder', () => {
    const node = resolveProgram('node');
    expect(node && path.isAbsolute(node)).toBe(true);
    expect(resolveProgram('./node')).toBeNull();
    expect(resolveProgram('sub\\node')).toBeNull();
    expect(resolveProgram('node', { PATH: '.' })).toBeNull();
  });
});

describe('S3: pa_workspace', () => {
  it('stays inside the folders, follows path rules, logs no file bodies, and runs only allowed commands', async () => {
    const { gateway, home, asked, setAnswer } = await setup([]);
    const root = path.join(home, 'project');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(home, 'outside.txt'), 'secret');
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(
      basePolicy({
        paths: [root],
        tools: [
          { tool: 'pa_workspace.read', decision: 'allow' },
          { tool: 'pa_workspace.write', match: 'src/**', decision: 'allow' },
          { tool: 'pa_workspace.write', match: 'README.md', decision: 'ask' },
          { tool: 'pa_workspace.run_command', decision: 'allow' },
        ],
        commands: [{ argv: [process.execPath, '-e', '*'], decision: 'allow' }],
      }),
      calls,
    );
    const token = gateway.runs!.register(e);
    const call = (name: string, args: Record<string, unknown>) =>
      gateway
        .runBridge('workspace', token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })
        .then(textOf);

    const list = (await gateway.runBridge('workspace', token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual(['read', 'run_command', 'write']);

    expect(await call('write', { path: 'src/a.ts', content: 'export const a = 1;' })).toContain('Wrote');
    expect(await readFile(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;');
    expect(await call('write', { path: 'package.json', content: '{}' })).toContain('Not allowed');
    expect(await call('read', { path: '../outside.txt' })).toContain('outside the folders');
    expect(await call('read', { path: path.join(home, 'outside.txt') })).toContain('outside the folders');
    setAnswer('allow');
    expect(await call('write', { path: 'README.md', content: '# hi' })).toContain('Wrote');
    expect(asked).toEqual(['pa_workspace.write']);
    expect(await call('edit', { path: 'src/a.ts', old: '1', new: '2' })).toContain('Not allowed');
    expect(await call('run_command', { argv: [process.execPath, '-e', 'console.log(40+2)'] })).toContain(
      '42',
    );
    expect(await call('run_command', { argv: [process.execPath, '--version'] })).toContain('Not allowed');
    // The PC's blocked folders apply below the root (.git, .ssh, …), and links are refused.
    expect(await call('write', { path: 'src/.git/config', content: 'x' })).toContain('outside the folders');
    const outside = path.join(home, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(root, 'src', 'link'), 'junction');
    expect(await call('write', { path: 'src/link/x.ts', content: 'x' })).toContain('outside the folders');
    // The journal has paths and sizes, never file contents.
    const logged = JSON.stringify(calls);
    expect(logged).not.toContain('export const a');
    // Commands leave the PC as the program and the pattern number, never their arguments.
    expect(logged).not.toContain('console.log');
    expect(logged).toContain('(allowed command 1)');
    expect(logged).toContain('src/a.ts (19 bytes)');
  });

  it('report_result goes to the step; read_skill serves only the snapshot', async () => {
    const { gateway } = await setup([]);
    let got: unknown;
    const e = entry(basePolicy(), [], {
      reportResult: (v) => ((got = v), { ok: true }),
      readSkill: async (n) => (n === 'triage' ? '# Triage' : undefined),
    });
    const token = gateway.runs!.register(e);
    await gateway.runBridge('workflow', token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'report_result', arguments: { result: { n: 1 } } },
    });
    expect(got).toEqual({ n: 1 });
    const s = await gateway.runBridge('workflow', token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'read_skill', arguments: { name: 'other' } },
    });
    expect(textOf(s)).toContain('No such skill');
  });
});

describe('Approval preview for sensitive tools (owner decision 2026-12-17)', () => {
  const email = (): IntegrationInput => ({
    id: 'mail',
    name: 'Mail',
    template: 'gmail',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [STDIO_SERVER],
      env: { FIXTURE_EMAIL: '1' },
    },
  });
  const send = { to: 'boss@example.com', subject: 'Quarterly numbers', body: 'Hello, '.repeat(100) };
  const rules = [
    { tool: 'pa_mail.send_message', decision: 'ask' as const },
    { tool: 'pa_mail.tidy', decision: 'ask' as const },
  ];

  it('refuses by default (preview off), without asking', async () => {
    const { gateway, asked, setAnswer } = await setup([email()]);
    setAnswer('allow');
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(basePolicy({ tools: rules, sensitiveTools: 'ask' }), calls);
    const r = await gateway.callToolForRun(e, 'mail', 'send_message', send);
    expect(textOf(r)).toContain('need an approval preview');
    expect(asked).toEqual([]);
    expect(calls).toEqual([
      expect.objectContaining({ tool: 'pa_mail.send_message', decision: 'deny', ran: false }),
    ]);
  });

  it('denies sensitive tools entirely when the workflow says so, even with previews on', async () => {
    const { gateway, asked, setAnswer } = await setup([email()]);
    setAnswer('allow');
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(basePolicy({ tools: rules, sensitiveTools: 'deny', sensitivePreview: 'on' }), calls);
    const r = await gateway.callToolForRun(e, 'mail', 'send_message', send);
    expect(textOf(r)).toContain('denies sensitive tools');
    expect(asked).toEqual([]);
  });

  it('with previews on, asks with the recipient, subject and first 300 characters', async () => {
    const { gateway, asked, previews, setAnswer } = await setup([email()]);
    setAnswer('deny');
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(basePolicy({ tools: rules, sensitivePreview: 'on' }), calls);
    const r = await gateway.callToolForRun(e, 'mail', 'send_message', send);
    expect(asked).toEqual(['pa_mail.send_message']);
    const p = previews[0] as { fields: Array<{ label: string; value: string }>; sensitive: boolean };
    expect(p.sensitive).toBe(true);
    const field = (l: string) => p.fields.find((f) => f.label === l)?.value;
    expect(field('To')).toBe('boss@example.com');
    expect(field('Subject')).toBe('Quarterly numbers');
    expect(field('Body')!.length).toBeLessThanOrEqual(300);
    expect(textOf(r)).toContain('did not allow');
    // The run journal never holds the values.
    expect(JSON.stringify(calls)).not.toContain('boss@example.com');
    expect(JSON.stringify(calls)).not.toContain('Quarterly');
  });

  it('refuses an email whose preview would not show what is sent', async () => {
    const { gateway, asked, setAnswer } = await setup([email()]);
    setAnswer('allow');
    const e = entry(basePolicy({ tools: rules, sensitivePreview: 'on' }), []);
    for (const [args, why] of [
      [{ ...send, draftId: 'r-1' }, 'saved draft'],
      [{ ...send, htmlBody: '<p>something else</p>' }, 'both a text and an HTML body'],
      [{ ...send, attachments: [{ content: 'eA==' }] }, 'attachments'],
      [{ subject: 'x', body: 'y' }, 'no recipient'],
    ] as const) {
      const r = await gateway.callToolForRun(e, 'mail', 'send_message', args);
      expect(textOf(r)).toContain(why);
    }
    expect(asked).toEqual([]);
  });

  it('refuses a sensitive tool that has no preview, instead of asking blind', async () => {
    const { gateway, asked, setAnswer } = await setup([email()]);
    setAnswer('allow');
    const calls: Array<Record<string, unknown>> = [];
    const e = entry(basePolicy({ tools: rules, sensitivePreview: 'on' }), calls);
    const r = await gateway.callToolForRun(e, 'mail', 'tidy', {});
    expect(textOf(r)).toContain('this tool has no approval preview');
    expect(asked).toEqual([]);
  });
});

describe('Unrecognised tools fail closed in runs (owner decision 2026-12-17)', () => {
  it('a write Pocket Agent does not recognise never runs automatically, even when both policies allow it', async () => {
    const { gateway, asked, setAnswer } = await setup([stdio()]);
    setAnswer('allow');
    const calls: Array<Record<string, unknown>> = [];
    // `crash` has no read-only hint and no telling name: it would exit the server if it ran.
    const e = entry(basePolicy({ tools: [{ tool: 'pa_fx.*', decision: 'allow' }] }), calls);
    const r = await gateway.callToolForRun(e, 'fx', 'crash', {});
    expect(textOf(r)).toContain("doesn't recognise this tool as only reading");
    expect(asked).toEqual([]);
    expect(calls).toEqual([expect.objectContaining({ tool: 'pa_fx.crash', decision: 'deny', ran: false })]);
    // A recognised read still runs.
    expect(textOf(await gateway.callToolForRun(e, 'fx', 'echo', { text: 'ok' }))).toContain('ok');
  });

  it('recognises reads by the server hint or a read verb, never with a sensitive word after it', async () => {
    const { isRecognisedRead } = await import('../src/integrations/policy.js');
    const c = { sensitive: [] as string[] };
    expect(isRecognisedRead(c, { name: 'anything', annotations: { readOnlyHint: true } })).toBe(true);
    expect(isRecognisedRead(c, { name: 'list_labels' })).toBe(true);
    expect(isRecognisedRead(c, { name: 'getPage' })).toBe(true);
    expect(isRecognisedRead(c, { name: 'get_and_delete' })).toBe(false);
    expect(isRecognisedRead(c, { name: 'create_issue' })).toBe(false);
    expect(isRecognisedRead(c, { name: 'apply_migration' })).toBe(false);
    expect(isRecognisedRead(c, { name: 'send_message', annotations: { readOnlyHint: true } })).toBe(false);
    expect(isRecognisedRead({ sensitive: ['list_x'] }, { name: 'list_x' })).toBe(false);
  });
});
