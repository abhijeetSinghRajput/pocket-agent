import { describe, expect, it } from 'vitest';
import { emailBodies } from '../src/email-format.js';

describe('emails from Markdown drafts', () => {
  const md = [
    '# Weekly update',
    '',
    'Hi **Ravi**, here is the _plan_ for `v2`:',
    '- Ship the [app](https://example.com/app)',
    '- Fix *two* bugs',
    '',
    '1. Review',
    '2. Release',
    '',
    '> Thanks!',
  ].join('\n');

  it('sends rich HTML, never the Markdown markers', () => {
    const { htmlBody } = emailBodies(md);
    expect(htmlBody).toContain('<h1>Weekly update</h1>');
    expect(htmlBody).toContain('<b>Ravi</b>');
    expect(htmlBody).toContain('<i>plan</i>');
    expect(htmlBody).toContain('<code>v2</code>');
    expect(htmlBody).toContain('<ul><li>Ship the <a href="https://example.com/app">app</a></li><li>Fix <i>two</i> bugs</li></ul>');
    expect(htmlBody).toContain('<ol><li>Review</li><li>Release</li></ol>');
    expect(htmlBody).toContain('<blockquote>Thanks!</blockquote>');
    expect(htmlBody).not.toMatch(/\*\*|^#|\]\(/m);
  });

  it('and the same words as clean plain text', () => {
    expect(emailBodies(md).body).toBe(
      'Weekly update\n\nHi Ravi, here is the plan for v2:\n\n• Ship the app (https://example.com/app)\n• Fix two bugs\n\n1. Review\n2. Release\n\n> Thanks!',
    );
  });

  it('escapes HTML and keeps only safe links', () => {
    const { htmlBody } = emailBodies('a <script>x</script> & [bad](javascript:alert(1))');
    expect(htmlBody).toContain('a &lt;script&gt;x&lt;/script&gt; &amp;');
    expect(htmlBody).not.toContain('href="javascript');
  });

  it('keeps line breaks inside a paragraph and snake_case words as they are', () => {
    const { htmlBody, body } = emailBodies('Thanks,\nAbhijeet\n\nuse my_var_name here');
    expect(htmlBody).toContain('<p>Thanks,<br>Abhijeet</p>');
    expect(body).toContain('use my_var_name here');
  });
});
