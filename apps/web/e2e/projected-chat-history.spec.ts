import { CLAUDE_CODE_CAPABILITIES } from '@pocket-agent/protocol';
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test('projected history loads older messages at the top and caches execution details', async ({ page }) => {
  test.skip(
    process.env.PROJECTED_HISTORY_E2E !== 'true',
    'requires a web build with projected history enabled',
  );
  const id = randomUUID();
  const firstBlock = randomUUID();
  const nextBlock = randomUUID();
  const at = Date.now();
  const stamp = (n: number) => new Date(at + n * 1000).toISOString();
  const messages = Array.from({ length: 40 }, (_, i) => ({
    id: randomUUID(),
    role: 'assistant',
    at: stamp(i),
    text: `Projected message ${i + 1}`,
  })).reverse();
  await page.route(new RegExp(`/sessions/${id}$`), (route) =>
    route.fulfill({
      json: {
        session: {
          id,
          deviceId: randomUUID(),
          deviceName: 'Local PC',
          provider: 'cursor',
          mode: 'managed',
          externalSessionId: randomUUID(),
          projectName: 'Projected chat',
          projectPath: 'C:/demo',
          status: 'WaitingForInput',
          capabilities: CLAUDE_CODE_CAPABILITIES.managed,
          metadata: null,
          currentTask: null,
          startedAt: stamp(0),
          lastActivityAt: stamp(39),
          endedAt: null,
        },
      },
    }),
  );
  let olderCalls = 0;
  let detailCalls = 0;
  let legacyCalls = 0;
  let preparing = true;
  const firstCursor = `${at + 10000}~${messages[29]?.id}`;
  await page.route(new RegExp(`/sessions/${id}/messages`), (route) => {
    if (preparing) {
      preparing = false;
      return route.fulfill({ json: { status: 'preparing' } });
    }
    const url = new URL(route.request().url());
    const older = url.searchParams.has('before');
    if (older) olderCalls++;
    if (url.searchParams.has('since') && !older)
      return route.fulfill({ json: { status: 'unchanged', context: [] } });
    const visible = older ? messages.slice(30) : messages.slice(0, 30);
    const timeline = [...visible].reverse().flatMap((message) => {
      const entry = { id: message.id, kind: 'message' };
      const block =
        message.text === 'Projected message 37'
          ? firstBlock
          : message.text === 'Projected message 38'
            ? nextBlock
            : null;
      return block
        ? [
            entry,
            {
              kind: 'activity',
              id: block,
              at: message.at,
              summary: {
                title: block === firstBlock ? 'Ran 1 command' : 'Read 1 file',
                version: 'v1',
                state: 'completed',
                failed: 0,
              },
            },
          ]
        : [entry];
    });
    return route.fulfill({
      json: {
        status: 'ready',
        revision: '1',
        context: [],
        nextCursor: older ? null : firstCursor,
        oldestCursor: older ? `${at}~${messages.at(-1)?.id}` : firstCursor,
        messages: visible,
        turns: [],
        timeline,
      },
    });
  });
  await page.route(new RegExp(`/sessions/${id}/events`), (route) => {
    legacyCalls++;
    return route.fulfill({ json: { events: [], nextCursor: null } });
  });
  await page.route(new RegExp(`/activities/(${firstBlock}|${nextBlock})`), (route) => {
    detailCalls++;
    return route.fulfill({
      json: {
        progressIds: [],
        events: [
          {
            id: randomUUID(),
            sessionId: id,
            createdAt: stamp(36),
            eventType: 'agent.tool.completed',
            payload: {
              toolUseId: 'live',
              toolName: 'Bash',
              input: '{"command":"echo test"}',
              output: route.request().url().includes(firstBlock)
                ? 'First block detail'
                : 'Second block detail',
            },
          },
        ],
      },
    });
  });
  await page.goto(`/chat/${id}`);
  const timeline = page.getByTestId('timeline');
  await expect(timeline.getByText(/^Projected message \d+$/)).toHaveCount(30);
  expect(detailCalls).toBe(0);
  expect(legacyCalls).toBe(0);
  const activity = page.getByTestId('execution-activity');
  await expect(activity).toHaveCount(2);
  await activity.first().click();
  await page.getByRole('dialog').locator('summary').click();
  await expect(page.getByRole('dialog')).toContainText('First block detail');
  await page.keyboard.press('Escape');
  await activity.last().click();
  await page.getByRole('dialog').locator('summary').click();
  await expect(page.getByRole('dialog')).toContainText('Second block detail');
  await page.keyboard.press('Escape');
  await activity.first().click();
  await expect(page.getByRole('dialog').locator('summary')).toBeVisible();
  expect(detailCalls).toBe(2);
  await page.keyboard.press('Escape');

  const anchor = timeline.getByText('Projected message 11', { exact: true });
  await timeline.evaluate((node) => {
    const scroller = node.closest('.overflow-y-auto');
    if (scroller) scroller.scrollTop = 0;
  });
  await expect(timeline.getByText(/^Projected message \d+$/)).toHaveCount(40);
  expect(olderCalls).toBe(1);
  await expect(anchor).toBeInViewport();
});
