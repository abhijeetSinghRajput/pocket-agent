import { describe, expect, it } from 'vitest';
import { linkParts } from '../src/links.js';

describe('linkParts', () => {
  it('finds links in a sentence and leaves the trailing punctuation out', () => {
    expect(
      linkParts('Approve: https://www.npmjs.com/auth/cli/0f45-9a53 — then pick it. See https://x.dev/a.'),
    ).toEqual([
      { text: 'Approve: ' },
      { text: 'https://www.npmjs.com/auth/cli/0f45-9a53', href: 'https://www.npmjs.com/auth/cli/0f45-9a53' },
      { text: ' — then pick it. See ' },
      { text: 'https://x.dev/a', href: 'https://x.dev/a' },
      { text: '.' },
    ]);
  });

  it('plain text and other schemes stay text', () => {
    expect(linkParts('no link, javascript:alert(1) or ftp://x')).toEqual([
      { text: 'no link, javascript:alert(1) or ftp://x' },
    ]);
    expect(linkParts('')).toEqual([]);
  });
});
