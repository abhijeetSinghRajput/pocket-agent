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
