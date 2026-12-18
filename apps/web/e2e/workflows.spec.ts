import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { API, registerViaApi } from './helpers';
import { DEFINITION, pairPc, startPc } from './support/workflow-pc';

/**
 * Workflow scheduler, end to end: the real dashboard in a real browser, the real API and database,
 * and a PC running the real workflow feature (store, draft checker, approvals, runner, sync) over
 * the real agent WebSocket (apps/local-agent/test/e2e/workflow-pc.ts). Only tool calls are faked.
 */

const SHOTS = path.resolve(import.meta.dirname, '../test-results/workflows');

const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(SHOTS, `${test.info().project.name}-${name}.png`), fullPage: true });

test.describe.configure({ mode: 'serial', timeout: 240_000 });

test('create, approve, run, go offline, edit offline, reconnect', async ({ page }) => {
  await registerViaApi(page.request, 'Workflow User');
  const { deviceId, deviceSecret } = await pairPc(page);
  const pc = startPc(deviceId, deviceSecret);
  try {
    await pc.waitFor('features');
    expect(pc.lines.find((l) => l['event'] === 'features')).toMatchObject({ workflows: true });

    // ── Create: a new workflow is a draft; the PC checks it and makes revision 1 ──
    await page.goto('/workflows');
    await expect(page.getByText('PC online').first()).toBeVisible();
    await shot(page, '01-list-empty');
    await page.getByRole('link', { name: 'New workflow' }).first().click();
    // The form first: a blank workflow already reads in plain words.
    await expect(page.getByTestId('workflow-form')).toBeVisible();
    await expect(page.getByTestId('wf-schedule-words')).toContainText('Every day at 9:00 AM');
    await page.getByText('Advanced: edit as JSON').click();
    await page.getByTestId('definition-editor').fill(JSON.stringify(DEFINITION, null, 2));
    // The form and the summary follow the JSON.
    await expect(page.getByTestId('wf-name')).toHaveValue(DEFINITION.name);
    await expect(page.getByTestId('editor-summary')).toContainText('Use gmail to search threads');
    await page.getByRole('button', { name: 'Save as draft' }).click();
    await expect(page.getByText(/Saved as a draft/)).toBeVisible();
    await shot(page, '02-new-draft-saved');

    await expect(async () => {
      await page.goto('/workflows');
      await expect(page.getByText('E2E inbox check').first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await page
      .getByRole('link', { name: /E2E inbox check/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}$/);
    await expect(page.getByText('PC online').first()).toBeVisible();
    await expect(page.getByText(/No AI/).first()).toBeVisible();
    await shot(page, '03-detail-waiting-approval');

    // ── Approve the exact revision ──
    await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    // In plain words first; the exact hashes are one tap away.
    await expect(dialog.getByTestId('workflow-overview')).toContainText('Use gmail to search threads');
    await expect(dialog.getByTestId('workflow-overview')).toContainText('always refused');
    await expect(dialog.getByTestId('approval-fingerprint')).toBeVisible();
    await dialog.getByText('Technical details').click();
    await expect(dialog.getByText('Revision hash')).toBeVisible();
    await expect(dialog.getByText('Policy hash')).toBeVisible();
    await shot(page, '04-approve-dialog');
    await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('Active', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    // ── Run now: the PC runs it (no agent) and the run syncs back ──
    await page.getByRole('button', { name: 'Run now' }).click();
    await expect(page.getByTestId('run-row').first()).toContainText('Succeeded', { timeout: 30_000 });
    expect(pc.lines.some((l) => l['event'] === 'tool' && l['tool'] === 'search_threads')).toBe(true);
    await shot(page, '05-run-succeeded');
    const workflowUrl = page.url();
    await page.getByTestId('run-row').first().click();
    await expect(page.getByText('search', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('tell', { exact: true }).first()).toBeVisible();
    await shot(page, '06-run-detail');

    // ── The PC goes offline: the last-synced copy stays readable, execution actions are off ──
    pc.cmd('disconnect');
    await pc.waitFor('disconnected');
    await expect(async () => {
      await page.goto(workflowUrl);
      await expect(page.getByText(/PC offline/).first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await expect(page.getByText(/Last synced/).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run now' })).toBeDisabled();
    await expect(page.getByTestId('run-row').first()).toContainText('Succeeded');
    await shot(page, '07-offline-detail');

    // ── Edit while offline: saved as a pending draft, the active revision is unchanged ──
    await page.getByRole('link', { name: 'Edit' }).click();
    await page.getByTestId('wf-name').fill('E2E inbox check (edited offline)');
    await page.getByRole('button', { name: /Save/ }).click();
    await expect(page.getByText(/Saved as a draft/)).toBeVisible();
    await page.goto(workflowUrl);
    await expect(page.getByText('Pending: waiting for your PC').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'E2E inbox check', exact: true })).toBeVisible();
    await shot(page, '08-offline-draft-pending');

    // ── Reconnect: the PC checks the draft; revision 2 waits for approval, revision 1 stays active ──
    pc.cmd('connect');
    await pc.waitFor('features', 2);
    await expect(async () => {
      await page.goto(workflowUrl);
      await expect(page.getByText('PC online').first()).toBeVisible({ timeout: 2000 });
      await expect(page.getByText(/Accepted/).first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 45_000 });
    await expect(page.getByText('Can be approved').first()).toBeVisible();
    await shot(page, '09-reconnected-rev2-pending');

    // ── Reject revision 2: nothing else becomes eligible (rev 1 is already active) ──
    await page.getByRole('button', { name: 'Reject', exact: true }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(page.getByText('Rejected', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Restore', exact: true }).first()).toBeVisible();
    await shot(page, '10-rev2-rejected');
  } finally {
    pc.cmd('quit');
    pc.proc.kill();
  }
});

// docs/workflow-ai-first-plan.md: a workflow an AI wrote in a chat on the PC reaches the dashboard as a pending
// revision, with a "Review workflow" notification; it reads in plain words and approves like any other.
test('a workflow an AI set up in a chat: notified, reviewed, approved', async ({ page }) => {
  await registerViaApi(page.request, 'AI Workflow User');
  const { deviceId, deviceSecret } = await pairPc(page);
  const pc = startPc(deviceId, deviceSecret);
  try {
    await pc.waitFor('features');
    pc.cmd('ai-create');
    await pc.waitFor('ai-created');
    expect(pc.lines.find((l) => l['event'] === 'ai-created')).toMatchObject({ ok: true });
    // The review notification (only for revisions the PC wrote itself).
    await expect
      .poll(
        async () =>
          JSON.stringify(await (await page.request.get(`${API}/notifications`)).json()).includes(
            'Review workflow: E2E evening digest',
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    await expect(async () => {
      await page.goto('/workflows');
      await expect(page.getByText('E2E evening digest').first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await page
      .getByRole('link', { name: /E2E evening digest/ })
      .first()
      .click();
    await expect(page.getByText(/by AI in a chat on the PC/).first()).toBeVisible();
    await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    const overview = dialog.getByTestId('workflow-overview');
    await expect(overview).toContainText('Every day at 9:00 PM');
    await expect(overview).toContainText('AI step');
    await expect(overview).not.toContainText('pa_gmail');
    await shot(page, '09-ai-workflow-approve');
    await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('Active', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  } finally {
    pc.cmd('quit');
    pc.proc.kill();
  }
});
