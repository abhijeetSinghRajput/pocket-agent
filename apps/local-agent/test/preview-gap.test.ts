import { describe, expect, it } from 'vitest';
import {
  buildPreview,
  emailPreviewGap,
  notionFields,
  notionPreviewGap,
} from '../src/integrations/preview.js';
import { refusedSummary } from '../src/scheduler/runner.js';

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

describe('notion page update previews', () => {
  const page = { page_id: 'abc123', command: 'update_properties' };

  it('shows the page and each property change', () => {
    const args = { ...page, properties: { Status: 'Closed', Applied: '__YES__', Notes: null } };
    expect(notionPreviewGap('notion-update-page', args)).toBeNull();
    const p = buildPreview({
      integrationId: 'notion',
      integrationName: 'Notion',
      template: 'remote',
      tool: 'notion-update-page',
      args,
      kind: 'tool',
      sensitive: true,
    });
    expect(p.action).toBe('change a Notion page');
    expect(p.fields).toEqual([
      { label: 'Page', value: 'abc123' },
      { label: 'Change', value: 'Change properties' },
      { label: 'Status', value: 'Closed' },
      { label: 'Applied', value: 'checked' },
      { label: 'Notes', value: '(cleared)' },
    ]);
  });

  it('refuses what a preview cannot show', () => {
    expect(notionPreviewGap('notion-update-page', { ...page, properties: {} })).toMatch(/nothing/);
    const many = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((k) => [k, 'x']));
    expect(notionPreviewGap('notion-update-page', { ...page, properties: many })).toMatch(/5 things/);
    expect(notionPreviewGap('notion-update-page', { page_id: 'p', command: 'apply_template' })).toMatch(
      /apply_template/,
    );
    expect(
      notionPreviewGap('notion-update-page', { ...page, properties: { a: 1 }, template_id: 't' }),
    ).toMatch(/template_id/);
    expect(notionPreviewGap('notion-update-page', { command: 'insert_content', content: 'x' })).toMatch(
      /no page/,
    );
    expect(notionPreviewGap('notion-create-pages', {})).toBeNull();
  });

  it('shows text edits', () => {
    const args = {
      page_id: 'p',
      command: 'update_content',
      content_updates: [{ old_str: 'Open', new_str: 'Closed' }],
    };
    expect(notionPreviewGap('notion-update-page', args)).toBeNull();
    expect(notionFields('notion-update-page', args)).toContainEqual({
      label: 'Replace',
      value: 'Open → Closed',
    });
  });
});

describe('refused actions in a run', () => {
  it('names each refused tool once, with a count', () => {
    expect(refusedSummary([{ tool: 'a', ran: true }])).toBeNull();
    expect(
      refusedSummary([
        { tool: 'pa_notion.notion-update-page', ran: false },
        { tool: 'pa_notion.notion-update-page', ran: false },
        { tool: 'pa_workspace.read', ran: false },
        { tool: 'pa_workspace.read', ran: true },
      ]),
    ).toBe(
      'Some actions were not allowed or not approved: pa_notion.notion-update-page ×2, pa_workspace.read.',
    );
  });
});
