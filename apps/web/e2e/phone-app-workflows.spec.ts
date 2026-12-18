import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { API, PASSWORD, registerViaApi } from './helpers';
import { DEFINITION, pairPc, startPc, WEB } from './support/workflow-pc';

/**
 * The phone app's workflow screens (apps/mobile, React Native rendered with react-native-web from
 * its own web export), in a Pixel 7-sized browser, against the real API and a PC running the real
 * workflow feature. Nothing about the screens is mocked. The app keeps its session in memory on
 * the web (no secure storage), so the test moves inside the app instead of reloading.
 */

const PHONE = 'http://localhost:8081';
const SHOTS = path.resolve(import.meta.dirname, '../test-results/phone-app');
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

test.describe.configure({ timeout: 240_000 });

test('phone: approve, run, PC offline, offline draft', async ({ page }) => {
  const creds = await registerViaApi(page.request, 'Phone User');
  const { deviceId, deviceSecret } = await pairPc(page);
  const pc = startPc(deviceId, deviceSecret);
  try {
    await pc.waitFor('features');
    // A workflow made on the web (a draft the PC turns into revision 1).
    const draft = await page.request.post(`${API}/workflows/drafts`, {
      headers: { origin: WEB },
      data: {
        draftId: crypto.randomUUID(),
        deviceId,
        workflowId: null,
        baseRev: null,
        baseRevHash: null,
        body: { definition: DEFINITION },
      },
    });
    expect(draft.status(), await draft.text()).toBe(201);
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`${API}/workflows`)).json()) as { workflows: unknown[] }).workflows
            .length,
        { timeout: 30_000 },
      )
      .toBe(1);

    // ── Sign in on the phone ──
    await page.goto(`${PHONE}/login`);
    await page.getByTestId('email').fill(creds.email);
    await page.getByTestId('password').fill(PASSWORD);
    await page.getByTestId('submit').click();
    // Signed in: the app leaves the login screen. (Its chats home uses expo-notifications calls that
    // exist only natively, so on the web that one screen shows an error; workflow screens don't.)
    await expect(page.getByTestId('submit')).toHaveCount(0, { timeout: 30_000 });
    // In-app navigation (the session lives in memory on the web: no reload).
    const go = (to: string) =>
      page.evaluate((u) => {
        history.pushState({}, '', u);
        dispatchEvent(new PopStateEvent('popstate'));
      }, to);
    await go('/devices');
    await page.getByLabel('Workflows of Scheduler PC').click();
    await expect(page.getByText('PC online').filter({ visible: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText('E2E inbox check').filter({ visible: true }).first()).toBeVisible();
    await shot(page, '01-list');

    // ── Approve revision 1 on the phone ──
    await page.getByText('E2E inbox check').filter({ visible: true }).first().click();
    await page.getByRole('button', { name: 'Review and approve' }).first().click();
    // In plain words first; the hashes are behind "Technical details".
    await expect(page.getByText('What you are approving').filter({ visible: true }).first()).toBeVisible();
    await expect(
      page
        .getByText(/always refused/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await page.getByTestId('approval-technical').filter({ visible: true }).first().click();
    await expect(page.getByText('Policy hash').filter({ visible: true }).first()).toBeVisible();
    await shot(page, '02-approval-sheet');
    await page.getByTestId('approve-revision').click();
    await expect(page.getByText('Active', { exact: true }).filter({ visible: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    // ── Run now ──
    await page.getByText('Run now', { exact: true }).filter({ visible: true }).first().click();
    await expect(page.getByRole('button', { name: /Succeeded/ }).first()).toBeVisible({ timeout: 30_000 });
    await shot(page, '03-run-succeeded');

    // ── PC offline: last-synced view, execution actions off ──
    pc.cmd('disconnect');
    await pc.waitFor('disconnected');
    await expect(
      page
        .getByText(/PC offline/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page
        .getByText(/Last synced/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await expect(page.getByTestId('needs-pc-online').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Succeeded/ }).first()).toBeVisible();
    await shot(page, '04-offline');

    // ── Edit offline: a pending draft, the active revision unchanged ──
    await page.getByText('Edit', { exact: true }).filter({ visible: true }).first().click();
    await page.getByTestId('wf-name').filter({ visible: true }).first().fill('Edited on the phone');
    await page.getByText(/^Save/).filter({ visible: true }).first().click();
    await expect(
      page
        .getByText(/Saved as a draft/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 20_000 });
    await shot(page, '05-offline-draft-saved');
  } finally {
    pc.cmd('quit');
    pc.proc.kill();
  }
});

// A workflow an AI set up in a chat on the PC: on the phone it is marked as such and approved in plain words.
test('phone: approve a workflow an AI set up in a chat', async ({ page }) => {
  const creds = await registerViaApi(page.request, 'Phone AI User');
  const { deviceId, deviceSecret } = await pairPc(page);
  const pc = startPc(deviceId, deviceSecret);
  try {
    await pc.waitFor('features');
    pc.cmd('ai-create');
    await pc.waitFor('ai-created');
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`${API}/workflows`)).json()) as { workflows: unknown[] }).workflows
            .length,
        { timeout: 30_000 },
      )
      .toBe(1);
    await page.goto(`${PHONE}/login`);
    await page.getByTestId('email').fill(creds.email);
    await page.getByTestId('password').fill(PASSWORD);
    await page.getByTestId('submit').click();
    await expect(page.getByTestId('submit')).toHaveCount(0, { timeout: 30_000 });
    await page.evaluate((u) => {
      history.pushState({}, '', u);
      dispatchEvent(new PopStateEvent('popstate'));
    }, '/devices');
    await page.getByLabel('Workflows of Scheduler PC').click();
    await page.getByText('E2E evening digest').filter({ visible: true }).first().click();
    await expect(
      page
        .getByText(/Set up by AI in a chat/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'Review and approve' }).first().click();
    await expect(page.getByText('What you are approving').filter({ visible: true }).first()).toBeVisible();
    await expect(
      page
        .getByText(/AI step/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await expect(page.getByText(/pa_gmail/).filter({ visible: true })).toHaveCount(0);
    await shot(page, '06-ai-workflow-approval');
    await page.getByTestId('approve-revision').click();
    await expect(page.getByText('Active', { exact: true }).filter({ visible: true }).first()).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    pc.cmd('quit');
    pc.proc.kill();
  }
});
