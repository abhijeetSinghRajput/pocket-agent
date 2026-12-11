import { describe, expect, it } from 'vitest';
import { summarizeToolInput, summarizeToolOutput } from '../src/providers/claude-code/summarize.js';

describe('AskUserQuestion summaries', () => {
  const input = {
    questions: [
      {
        question: 'Idle session: how to handle it?',
        header: 'Idle session',
        multiSelect: false,
        options: [
          { label: 'Resume', description: 'Resume via the SDK' },
          { label: 'Warn', description: 'UI warning only' },
        ],
      },
    ],
  };

  it('forwards the question text and options, bounded', () => {
    const out = JSON.parse(summarizeToolInput('AskUserQuestion', input)) as { questions: unknown[] };
    expect(out.questions).toEqual([
      {
        question: 'Idle session: how to handle it?',
        header: 'Idle session',
        options: [
          { label: 'Resume', description: 'Resume via the SDK' },
          { label: 'Warn', description: 'UI warning only' },
        ],
      },
    ]);
    const many = { questions: Array.from({ length: 9 }, () => input.questions[0]) };
    expect(
      (JSON.parse(summarizeToolInput('AskUserQuestion', many)) as { questions: unknown[] }).questions,
    ).toHaveLength(4);
  });

  it('forwards only the answers from the response', () => {
    const out = summarizeToolOutput('AskUserQuestion', {
      questions: input.questions,
      answers: { 'Idle session: how to handle it?': 'Resume' },
    });
    expect(JSON.parse(out)).toEqual({ answers: { 'Idle session: how to handle it?': 'Resume' } });
    expect(summarizeToolOutput('AskUserQuestion', 'declined')).toBe('');
  });

  it('sends an edit’s size in lines (as the editor shows it), never its text', () => {
    const edit = summarizeToolInput('Edit', {
      file_path: 'C:\\w\\app.ts',
      old_string: 'const SECRET = 1;\nfoo();',
      new_string: 'a\nb\nc',
    });
    expect(JSON.parse(edit)).toEqual({ file_path: 'C:\\w\\app.ts', lines_added: 3, lines_removed: 2 });
    expect(edit).not.toContain('SECRET');
    const multi = summarizeToolInput('MultiEdit', {
      file_path: 'x.ts',
      edits: [
        { old_string: 'a', new_string: 'b\nc' },
        { old_string: 'd\ne\nf', new_string: '' },
      ],
    });
    expect(JSON.parse(multi)).toEqual({ file_path: 'x.ts', edits: 2, lines_added: 2, lines_removed: 4 });
    const write = summarizeToolInput('Write', { file_path: 'n.md', content: 'one\ntwo' });
    expect(JSON.parse(write)).toEqual({ file_path: 'n.md', characters: 7, lines_added: 2 });
  });

  it('still sends only argument names for unknown tools', () => {
    expect(JSON.parse(summarizeToolInput('mcp__x__secret', { token: 'abc' }))).toEqual({
      arguments: ['token'],
    });
  });
});

describe('long command output', () => {
  it('keeps how it ended, not only how it started', () => {
    const progress = Array.from({ length: 400 }, (_, i) => `npm notice file ${i}`).join('\n');
    const out = summarizeToolOutput('Bash', { stdout: `${progress}\n+ @scope/pkg@1.2.3`, stderr: '' });
    expect(out.length).toBeLessThanOrEqual(4000);
    expect(out.startsWith('npm notice file 0')).toBe(true);
    expect(out.endsWith('+ @scope/pkg@1.2.3')).toBe(true);
    expect(out).toContain('characters cut');
  });
});
