import { CLAUDE_CODE_CAPABILITIES } from '@pocket-agent/protocol';
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { addFakePc, registerViaApi } from './helpers';

test('compact activity and email card retain details and send only from the selected account', async ({
  page,
}) => {
  await registerViaApi(page.request, 'Chat UI E2E');
  await addFakePc(page.request);
  const personal = randomUUID();
  const work = randomUUID();
  const mailPc = randomUUID();
  const cors = {
    'access-control-allow-origin': 'http://localhost:3000',
    'access-control-allow-credentials': 'true',
  };
  await page.route('**/integrations/gmail/senders', (route) =>
    route.fulfill({
      headers: cors,
      json: [
        {
          deviceId: mailPc,
          deviceName: 'PC',
          connectionId: personal,
          name: 'Personal',
          email: 'personal@example.com',
          available: true,
        },
        {
          deviceId: mailPc,
          deviceName: 'PC',
          connectionId: work,
          name: 'Work',
          email: 'work@example.com',
          available: true,
        },
      ],
    }),
  );
  const sends: string[] = [];
  await page.route('**/gmail/send', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'content-type',
        },
      });
    }
    expect(route.request().url()).toContain(`/${work}/gmail/send`);
    const body = route.request().postDataJSON() as { idempotencyKey: string; senderEmail: string };
    expect(body.senderEmail).toBe('work@example.com');
    sends.push(body.idempotencyKey);
    await route.fulfill(
      sends.length === 1
        ? { status: 504, headers: cors, json: { error: 'pc_timeout', message: 'Waiting for the PC' } }
        : { headers: cors, json: { messageId: 'confirmed-message', senderEmail: 'work@example.com' } },
    );
  });
  const id = randomUUID();
  const now = Date.now();
  const at = (offset: number) => new Date(now + offset).toISOString();
  const session = {
    id,
    deviceId: mailPc,
    deviceName: 'PC',
    provider: 'claude-code',
    mode: 'managed',
    externalSessionId: randomUUID(),
    projectName: 'Draft test',
    projectPath: 'C:/projects/draft-test',
    status: 'WaitingForInput',
    capabilities: CLAUDE_CODE_CAPABILITIES.managed,
    metadata: null,
    currentTask: null,
    startedAt: at(0),
    lastActivityAt: at(6),
    endedAt: null,
  };
  const event = (offset: number, eventType: string, payload: Record<string, unknown>) => ({
    id: randomUUID(),
    sessionId: id,
    eventType,
    payload,
    createdAt: at(offset),
  });
  const events = [
    event(0, 'agent.output', { role: 'user', text: 'Read the report and draft an email.' }),
    event(1, 'agent.tool.started', {
      toolUseId: 'read',
      toolName: 'Read',
      input: '{"file_path":"report.txt"}',
    }),
    event(2, 'agent.tool.completed', { toolUseId: 'read', output: 'Full report output' }),
    event(3, 'agent.tool.failed', {
      toolUseId: 'bash',
      toolName: 'Bash',
      error: 'Command failure',
      input: '{"command":"example"}',
    }),
    event(4, 'agent.output', {
      role: 'assistant',
      text: [
        '```email',
        JSON.stringify({
          to: ['recipient@example.com'],
          cc: ['cc@example.com'],
          subject: 'Draft for review',
          body: 'Hello **world**.',
        }),
        '```',
      ].join('\n'),
    }),
    event(5, 'agent.session.updated', { status: 'WaitingForInput' }),
  ];
  await page.route(new RegExp('/sessions/' + id + '$'), (route) =>
    route.fulfill({ headers: cors, json: { session } }),
  );
  await page.route(new RegExp('/sessions/' + id + '/events'), (route) =>
    route.fulfill({ headers: cors, json: { events, nextCursor: null } }),
  );
  await page.goto('/chat/' + id);
  const timeline = page.getByTestId('timeline');
  const activity = timeline.getByTestId('execution-activity');
  await expect(activity).toHaveCount(1);
  await expect(activity).toContainText('Read 1 file · Ran 1 command');
  await expect(activity).toContainText('1 failed');
  await expect(timeline).not.toContainText('Full report output');
  await activity.click();
  const sheet = page.getByTestId('execution-sheet');
  await sheet.getByText(/Read.*report.txt/).click();
  await expect(sheet.getByText('Full report output')).toBeVisible();
  await sheet.getByText(/Bash.*failed/).click();
  await expect(sheet.getByText('Command failure')).toBeVisible();
  await page.keyboard.press('Escape');
  const mail = timeline.getByTestId('email-card');
  await expect(mail).toContainText('cc@example.com');
  await mail.getByRole('button', { name: 'Send email' }).click();
  await expect(page.getByRole('radio', { name: /Personal/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm send' })).toHaveCount(0);
  await page.getByRole('radio', { name: /Work/ }).click();
  await page.getByRole('button', { name: 'Confirm send' }).click();
  await expect(mail.getByRole('alert')).toContainText('Waiting for the PC');
  await mail.getByRole('button', { name: 'Retry safely' }).click();
  await expect(mail.getByRole('status')).toHaveText('Sent');
  expect(sends).toHaveLength(2);
  expect(sends[0]).toBe(sends[1]);
});
