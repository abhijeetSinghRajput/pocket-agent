import { describe, expect, it } from 'vitest';
import { groupConnectorRuns } from '../src/activity-groups.js';
import type { ChatItem, ExecutionActivity } from '../src/chat.js';

let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 11, 10, 0, n++)).toISOString();
const run = (calls: number, connectors?: string[], extra: Partial<ExecutionActivity> = {}): ChatItem => ({
  kind: 'activity',
  key: `activity-${n}`,
  at: at(),
  state: 'completed',
  title: `${calls} tool calls`,
  failed: 0,
  steps: [],
  ...(connectors ? { connectors } : {}),
  ...extra,
});
const say = (text: string, tokens?: boolean): ChatItem => ({
  kind: 'assistant',
  key: `reply-${n}`,
  at: at(),
  text,
  ...(tokens ? { tokens: { input: 10, output: 5 } } : {}),
});
const shape = (items: ChatItem[]) =>
  items.map((i) =>
    i.kind === 'activity'
      ? `[${i.title}${i.note ? ` | ${i.note}` : ''}${i.parts ? ` x${i.parts.length}` : ''}]`
      : i.kind === 'assistant'
        ? i.text
        : i.kind,
  );

const gmail = ['pa_gmail_a'];

describe('groupConnectorRuns', () => {
  it('folds runs of one connector with short notes between them into one row', () => {
    const items = [
      say('Counting your inbox.'),
      run(104, gmail),
      say('Social: 50. Next.'),
      run(102, gmail),
      say('Social: 100. Next.'),
      run(100, gmail),
      say('Social has 199 emails in all.', true),
    ];
    expect(shape(groupConnectorRuns(items))).toEqual([
      'Counting your inbox.',
      '[306 tool calls | Social: 100. Next. x3]',
      'Social has 199 emails in all.',
    ]);
  });

  it('keeps every note inside the group, in order', () => {
    const [group] = groupConnectorRuns([run(1, gmail), say('A.'), say('B.'), run(2, gmail)]);
    expect(group?.kind === 'activity' && group.parts?.map((p) => p.notes.map((r) => r.text))).toEqual([
      [],
      ['A.', 'B.'],
    ]);
  });

  it('does not fold across a long reply, a link, a turn end, another connector or plain commands', () => {
    const cases: ChatItem[][] = [
      [run(1, gmail), say('x'.repeat(200)), run(1, gmail)],
      [run(1, gmail), say('Open https://example.com/approve'), run(1, gmail)],
      [run(1, gmail), say('Done.', true), run(1, gmail)],
      [run(1, gmail), say('Next.'), run(1, ['pa_github_b'])],
      [run(1), say('Next.'), run(1)],
    ];
    for (const items of cases) expect(groupConnectorRuns(items)).toHaveLength(3);
  });

  it('takes how the group ends from its last run and adds up failures', () => {
    const [group] = groupConnectorRuns([
      run(3, gmail, { failed: 1, state: 'failed', errorPreview: 'old' }),
      run(2, gmail, { state: 'running', failed: 1 }),
    ]);
    expect(group).toMatchObject({ state: 'running', failed: 2, title: '5 tool calls' });
    expect(group).not.toHaveProperty('errorPreview');
  });
});
