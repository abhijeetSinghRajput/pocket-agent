import { describe, expect, it } from 'vitest';
import {
  closeMarkdown,
  REVEAL_LAG_MS,
  revealCut,
  revealStep,
  settledLength,
  splitStreamBlocks,
  withFadeMarks,
} from '../src/stream-text.js';

describe('revealing a streamed reply', () => {
  it('drains a backlog in about REVEAL_LAG_MS, and never stalls on a short one', () => {
    let cursor = 0;
    for (let t = 0; t < REVEAL_LAG_MS; t += 16) cursor = revealStep(cursor, 200, 16);
    expect(cursor).toBeGreaterThan(180);
    expect(revealStep(0, 3, 16)).toBeGreaterThan(0.5);
    expect(revealStep(5, 5, 16)).toBe(5);
  });

  it('flushes faster once the reply is complete, and skips a huge backlog', () => {
    expect(revealStep(0, 100, 50, true)).toBeGreaterThan(revealStep(0, 100, 50));
    expect(revealStep(0, 5000, 16)).toBeGreaterThan(4000);
  });

  it('cuts at whole words', () => {
    const text = 'Hello there friend';
    expect(revealCut(text, 3)).toBe(0);
    expect(revealCut(text, 7)).toBe(5);
    expect(revealCut(text, 5)).toBe(5);
    expect(revealCut(text, 12)).toBe(11);
    expect(revealCut(text, 99)).toBe(text.length);
  });

  it('reveals a long word in pieces', () => {
    const text = 'See https://vercel.com/docs/projects/environment-variables now';
    expect(revealCut(text, 20)).toBe(20);
  });
});

describe('half-written Markdown', () => {
  it('closes bold, code spans and fences for now', () => {
    expect(closeMarkdown('Use **Token').text).toBe('Use **Token**');
    expect(closeMarkdown('Open `vercel.com/').text).toBe('Open `vercel.com/`');
    expect(closeMarkdown('```ts\nconst a = 1').text).toBe('```ts\nconst a = 1\n```');
    expect(closeMarkdown('Done **bold** and `x`').text).toBe('Done **bold** and `x`');
    expect(closeMarkdown('See [docs](https://x.co').text).toBe('See [docs](https://x.co)');
  });

  it('drops an opener with nothing after it yet', () => {
    expect(closeMarkdown('Text **').text).toBe('Text');
    expect(closeMarkdown('Text `').text).toBe('Text');
  });

  it('holds back a bare list marker, a heading mark and a setext line', () => {
    expect(closeMarkdown('1. One\n2').text).toBe('1. One');
    expect(closeMarkdown('- a\n-').text).toBe('- a');
    expect(closeMarkdown('Intro\n##').text).toBe('Intro');
    expect(closeMarkdown('Title\n-').text).toBe('Title');
  });

  it('holds a table header until the rule under it is complete', () => {
    expect(closeMarkdown('Look:\n| a | b |').text).toBe('Look:');
    expect(closeMarkdown('Look:\n| a | b |\n|---|--').text).toBe('Look:');
    expect(closeMarkdown('| a | b |\n|---|---|').text).toBe('| a | b |\n|---|---|');
  });

  it('only ever changes the end (keep is an unchanged prefix)', () => {
    for (const t of ['Use **Token', '1. One\n2', '```js\nx', 'Text **']) {
      const r = closeMarkdown(t);
      expect(r.text.slice(0, r.keep)).toBe(t.slice(0, r.keep));
    }
  });
});

describe('streamed blocks', () => {
  it('splits at blank lines, but not inside fences or across a list', () => {
    expect(splitStreamBlocks('One\n\nTwo\n\n```\na\n\nb\n```\n\nEnd')).toEqual([
      'One',
      'Two',
      '```\na\n\nb\n```',
      'End',
    ]);
    expect(splitStreamBlocks('1. a\n\n2. b\n\nAfter')).toEqual(['1. a\n\n2. b', 'After']);
    expect(splitStreamBlocks('- a\n\n  more\n\nNext')).toEqual(['- a\n\n  more', 'Next']);
  });
});

describe('fade marks', () => {
  it('marks new pieces between words only', () => {
    expect(withFadeMarks('old new more', [3, 7])).toBe('old\ue000 new\ue001 more');
    // Not after a bare list number, nor mid-word.
    expect(withFadeMarks('1. item', [2])).toBe('1. item');
    expect(withFadeMarks('abc def', [1])).toBe('abc def');
  });
});

describe('settled text', () => {
  it('leaves out a last word that may be half here', () => {
    expect(settledLength('Hello wor')).toBe(5);
    expect(settledLength('Hello world ')).toBe(11);
    expect(settledLength('word')).toBe(0);
  });
});
