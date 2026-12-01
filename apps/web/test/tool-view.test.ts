import { describe, expect, it } from 'vitest';
import { commandIcon, commandVerb, duration, toolView } from '../src/lib/tool-view';

const tool = (
  toolName: string,
  input: object,
  extra: Partial<{ output: string; state: 'running' | 'done' | 'failed' }> = {},
) => ({
  kind: 'tool' as const,
  key: 'k',
  at: '2026-12-01T10:00:00.000Z',
  toolName,
  target: '',
  state: extra.state ?? ('done' as const),
  output: extra.output ?? '',
  input: JSON.stringify(input),
});

describe('tool steps in the timeline', () => {
  it('git and GitHub commands get their own marks, past cd and env prefixes', () => {
    expect(commandIcon('git push origin dark-settings')).toBe('git');
    expect(commandIcon('cd C:\\w\\app && git status')).toBe('git');
    expect(commandIcon('gh pr create --fill')).toBe('github');
    expect(commandIcon('GIT_TRACE=1 git fetch')).toBe('git');
    expect(commandIcon('curl https://github.com/x/y')).toBe('github');
    expect(commandIcon('npm test')).toBe('terminal');
    expect(commandIcon('"C:\\Program Files\\Git\\cmd\\git.exe" log')).toBe('git');
    expect(commandIcon('& "C:\\Program Files\\GitHub CLI\\gh.exe" pr list')).toBe('github');
  });

  it('says what a command is doing; testing shimmers', () => {
    expect(commandVerb('git push')).toEqual({ verb: 'Pushing', shimmer: false });
    expect(commandVerb('git commit -m "x"').verb).toBe('Committing');
    expect(commandVerb('gh pr create').verb).toBe('Opening');
    expect(commandVerb('pnpm vitest run')).toEqual({ verb: 'Testing', shimmer: true });
    expect(commandVerb('npx playwright test e2e/x.spec.ts').verb).toBe('Testing');
    expect(commandVerb('npx tsc --noEmit').verb).toBe('Checking');
    expect(commandVerb('g++ main.cpp -o main').verb).toBe('Building');
    expect(commandVerb('pnpm add zod').verb).toBe('Installing');
    expect(commandVerb('ls -la').verb).toBe('Running');
  });

  it('a command is titled by its description, with the command and its output as lines', () => {
    const v = toolView(
      tool('Bash', { command: 'git push origin main', description: 'Push the branch' }, { output: 'a\nb' }),
    );
    expect(v.title).toBe('Push the branch');
    expect(v.icon).toBe('git');
    expect(v.rows[0]).toMatchObject({ text: 'git push origin main', mono: true, icon: 'git' });
    expect(v.rows[0]!.meta).toBeUndefined(); // the mark says it
    expect(v.rows[1]).toMatchObject({ text: 'a\nb', output: true, meta: '2 lines' });
  });

  it('an edit shows its file and its size as + and −', () => {
    const v = toolView(tool('Edit', { file_path: 'C:\\w\\src\\app.ts', lines_added: 64, lines_removed: 41 }));
    expect(v.title).toBe('Edit app.ts');
    expect(v.verb).toBe('Editing');
    expect(v.shimmer).toBe(true);
    expect(v.rows[0]).toMatchObject({ meta: '+64 −41', diff: { added: 64, removed: 41 } });
    // From an older PC (no counts): just the file.
    expect(toolView(tool('Edit', { file_path: 'a.ts' })).rows[0]!.meta).toBeUndefined();
    expect(toolView(tool('Write', { file_path: 'n.md', lines_added: 9 })).rows[0]).toMatchObject({
      meta: '+9 −0',
    });
  });

  it('reads, searches and the rest read as plain words', () => {
    expect(toolView(tool('Read', { file_path: '/a/b.ts', offset: 10, limit: 50 })).rows[0]!.meta).toBe(
      'lines 11–60',
    );
    expect(toolView(tool('Grep', { pattern: 'TODO', path: 'src' })).title).toBe('Search for TODO');
    expect(toolView(tool('WebFetch', { url: 'https://github.com/o/r' })).icon).toBe('github');
    expect(toolView(tool('mcp__x__y', { arguments: ['a'] })).title).toBe('mcp__x__y');
  });

  it('durations read like the timeline: 2s, 1m 05s', () => {
    expect(duration(2400)).toBe('2s');
    expect(duration(65_000)).toBe('1m 05s');
  });
});
