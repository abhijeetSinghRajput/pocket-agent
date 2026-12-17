import { describe, expect, it } from 'vitest';
import { emailPreviewGap } from '../src/integrations/preview.js';

describe('email preview gaps (workflow approvals)', () => {
  const send = { to: ['a@example.com'], subject: 's', body: 'b' };
  it('accepts a plain email the preview fully shows', () => {
    expect(emailPreviewGap('send_message', send)).toBeNull();
    expect(emailPreviewGap('send_message', { to: ['a@example.com'], htmlBody: '<p>x</p>' })).toBeNull();
    expect(emailPreviewGap('reply', { messageId: 'm', to: ['a@example.com'], body: 'b' })).toBeNull();
    expect(emailPreviewGap('search_threads', {})).toBeNull();
  });
  it('flags whatever the preview would not show', () => {
    expect(emailPreviewGap('send_message', { ...send, draftId: 'd' })).toMatch(/saved draft/);
    expect(emailPreviewGap('forward', { messageId: 'm', to: ['a@example.com'] })).toMatch(/forwards/);
    expect(emailPreviewGap('reply', { messageId: 'm', body: 'b' })).toMatch(/original email/);
    expect(
      emailPreviewGap('reply', { messageId: 'm', to: ['a@example.com'], replyAll: true, body: 'b' }),
    ).toMatch(/original email/);
    expect(emailPreviewGap('send_message', { ...send, attachments: [{ content: 'x' }] })).toMatch(
      /attachments/,
    );
    expect(emailPreviewGap('send_message', { ...send, htmlBody: '<p>other</p>' })).toMatch(/HTML body/);
    expect(emailPreviewGap('send_message', { subject: 's', body: 'b' })).toMatch(/no recipient/);
  });
});
