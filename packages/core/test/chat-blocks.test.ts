import type { AgentEventDto } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { buildChat, type ChatItem } from '../src/chat.js';
import { parseEmailDraft } from '../src/email.js';

const sid = '00000000-0000-4000-8000-000000000000';
let n = 0;
const ev = (eventType: string, payload: Record<string, unknown>, ms: number): AgentEventDto => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  sessionId: sid,
  eventType,
  payload,
  createdAt: new Date(Date.UTC(2026, 11, 9, 10, 0, 0, ms)).toISOString(),
});
const user = (text: string, ms: number) => ev('agent.output', { role: 'user', text }, ms);
const reply = (text: string, ms: number) => ev('agent.output', { role: 'assistant', text }, ms);
const run = (id: string, ms: number) => [
  ev('agent.tool.started', { toolName: 'Bash', toolUseId: id, input: '{"command":"ls"}' }, ms),
  ev('agent.tool.completed', { toolName: 'Bash', toolUseId: id, input: '{}', output: 'ok' }, ms + 1),
];
const shape = (items: ChatItem[]) =>
  items.flatMap((i) =>
    i.kind === 'assistant'
      ? [i.text]
      : i.kind === 'activity'
        ? [`[${i.title}]`]
        : i.kind === 'user'
          ? [`> ${i.text}`]
          : [],
  );

describe('grouping without server history (compact chat)', () => {
  it('keeps every reply at its place and groups only the commands between them', () => {
    const events = [
      user('go', 0),
      reply('First I check.', 10),
      ...run('a', 20),
      ...run('b', 30),
      reply('Open https://example.com/approve to continue.', 40),
      reply('I will wait here.', 50),
      ...run('c', 60),
      reply('Done.', 70),
      ev('agent.session.updated', { status: 'WaitingForInput' }, 80),
    ];
    expect(shape(buildChat(events, [], { compact: true }))).toEqual([
      '> go',
      'First I check.',
      '[Ran 2 commands]',
      'Open https://example.com/approve to continue.',
      'I will wait here.',
      '[Ran 1 command]',
      'Done.',
    ]);
  });

  it('keeps an email draft written between commands as its own reply', () => {
    const draft =
      'Here is the draft:\n\n```email\n' +
      JSON.stringify({ to: ['a@example.com'], subject: 'Hi', body: 'Hello' }) +
      '\n```';
    expect(parseEmailDraft(draft)).toMatchObject({ subject: 'Hi' });
    const events = [user('mail', 0), ...run('a', 10), reply(draft, 20), ...run('b', 30), reply('Sent?', 40)];
    expect(shape(buildChat(events, [], { compact: true }))).toEqual([
      '> mail',
      '[Ran 1 command]',
      draft,
      '[Ran 1 command]',
      'Sent?',
    ]);
  });

  it('orders by time first, then event id, whatever order events arrive in', () => {
    const events = [user('go', 0), reply('Before.', 10), ...run('a', 20), reply('After.', 30)];
    expect(shape(buildChat([...events].reverse(), [], { compact: true }))).toEqual([
      '> go',
      'Before.',
      '[Ran 1 command]',
      'After.',
    ]);
  });
});

describe('runs of tool calls stay one row', () => {
  const status = (s: string, ms: number) => ev('agent.session.updated', { status: s }, ms);
  const quiet = (text: string, ms: number) => ev('agent.output', { role: 'system', text }, ms);

  it('is not split by status changes, token usage or thinking-time notes', () => {
    const events = [
      user('push it', 0),
      ...run('a', 10),
      status('WaitingForPermission', 20),
      status('Running', 21),
      ...run('b', 30),
      quiet('Thought for 3s', 35),
      ev('agent.turn.usage', { inputTokens: 1, outputTokens: 1 }, 36),
      ...run('c', 40),
      quiet('Subagent Explore finished', 45),
      ...run('d', 50),
      reply('GitHub blocked the push.', 60),
    ];
    expect(shape(buildChat(events, [], { compact: true }))).toEqual([
      '> push it',
      '[Ran 4 commands]',
      'GitHub blocked the push.',
    ]);
  });

  it('is still split by what the chat shows: a reply in between', () => {
    const events = [user('go', 0), ...run('a', 10), reply('Now the tests.', 20), ...run('b', 30)];
    expect(shape(buildChat(events, [], { compact: true }))).toEqual([
      '> go',
      '[Ran 1 command]',
      'Now the tests.',
      '[Ran 1 command]',
    ]);
  });

  it('keeps links and the result line of a folded run', () => {
    const out = [
      'npm notice',
      'npm notice package: @mrcodium/pocket-agent@3.0.1',
      'npm notice Publishing to https://registry.npmjs.org/ with tag latest',
      '+ @mrcodium/pocket-agent@3.0.1',
      'See https://www.npmjs.com/package/@mrcodium/pocket-agent.',
      'Approve at https://www.npmjs.com/auth/cli/abc-123',
    ].join('\n');
    const events = [
      user('publish', 0),
      ev('agent.tool.started', { toolName: 'Bash', toolUseId: 'p', input: '{"command":"npm publish"}' }, 10),
      ev('agent.tool.completed', { toolName: 'Bash', toolUseId: 'p', input: '{}', output: out }, 20),
    ];
    const activity = buildChat(events, [], { compact: true }).find((i) => i.kind === 'activity');
    expect(activity).toMatchObject({
      result: 'Published @mrcodium/pocket-agent@3.0.1',
      actionLink: 'https://www.npmjs.com/auth/cli/abc-123',
      links: ['https://www.npmjs.com/package/@mrcodium/pocket-agent'],
    });
  });

  it('previews the error line, not the progress above it', () => {
    const events = [
      user('build', 0),
      ev('agent.tool.started', { toolName: 'Bash', toolUseId: 'f', input: '{"command":"pnpm build"}' }, 10),
      ev('agent.tool.failed', { toolName: 'Bash', toolUseId: 'f', input: '{}', error: 'Building…\nchunk 1\nError: Cannot find module x\nExit code 1' }, 20),
    ];
    const activity = buildChat(events, [], { compact: true }).find((i) => i.kind === 'activity');
    expect(activity).toMatchObject({ state: 'failed', errorPreview: 'Error: Cannot find module x' });
  });

  it('says when a background task ends', () => {
    const events = [
      user('build in background', 0),
      ...run('bg', 10),
      reply('Started the build.', 20),
      ev('agent.worker.updated', { toolUseId: 'bg', status: 'failed' }, 30),
      ev('agent.worker.updated', { toolUseId: 'x', status: 'done', summary: 'Background command "Run tests" completed (exit code 0)' }, 40),
    ];
    const notes = buildChat(events, [], { compact: true }).filter((i) => i.kind === 'notice');
    expect(notes).toMatchObject([
      { text: 'Background task failed: ls', tone: 'danger' },
      { text: 'Background command "Run tests" completed (exit code 0)', tone: 'success' },
    ]);
  });
});

describe('error preview of a failed run', () => {
  it('names the cause, not only that it failed', () => {
    const events = [
      user('push', 0),
      ev('agent.tool.started', { toolName: 'Bash', toolUseId: 'g', input: '{"command":"git push"}' }, 10),
      ev(
        'agent.tool.failed',
        {
          toolName: 'Bash',
          toolUseId: 'g',
          input: '{}',
          error: 'Enumerating objects: 5\nremote: - Push cannot contain secrets\nerror: failed to push some refs',
        },
        20,
      ),
    ];
    const activity = buildChat(events, [], { compact: true }).find((i) => i.kind === 'activity');
    expect(activity).toMatchObject({ errorPreview: 'remote: - Push cannot contain secrets' });
  });
});

describe('links under a folded run stay quiet', () => {
  const runWith = (output: string) => {
    const events = [
      user('go', 0),
      ev('agent.tool.started', { toolName: 'Bash', toolUseId: 'x', input: '{"command":"node check.mjs"}' }, 10),
      ev('agent.tool.completed', { toolName: 'Bash', toolUseId: 'x', input: '{}', output }, 20),
    ];
    return buildChat(events, [], { compact: true }).find((i) => i.kind === 'activity');
  };

  it('does not call a list of sign-in pages a sign-in to do', () => {
    const output = Array.from({ length: 30 }, (_, i) => `ok ${i} https://app${i}.example.com/login?next=/`).join('\n');
    const activity = runWith(output);
    expect(activity).not.toHaveProperty('actionLink');
    expect(activity).not.toHaveProperty('links');
  });

  it('offers the link a command asked to open', () => {
    const activity = runWith('Login at:\nhttps://www.npmjs.com/login?next=/login/cli/abc\nWaiting…');
    expect(activity).toMatchObject({ actionLink: 'https://www.npmjs.com/login?next=/login/cli/abc' });
  });

  it('names a background command by its description, never by a shell line', () => {
    const events = [
      user('go', 0),
      ev('agent.worker.updated', { toolUseId: 'w', status: 'done', summary: 'Background command "until grep -q x /tmp/a.log; do sleep 3; done" completed (exit code 0)' }, 10),
      ev('agent.worker.updated', { toolUseId: 'v', status: 'done', summary: 'Background command "Run tests" completed (exit code 0)' }, 20),
    ];
    expect(buildChat(events, [], { compact: true }).filter((i) => i.kind === 'notice').map((i) => i.kind === 'notice' && i.text)).toEqual([
      'Background command completed (exit code 0)',
      'Background command "Run tests" completed (exit code 0)',
    ]);
  });
});
