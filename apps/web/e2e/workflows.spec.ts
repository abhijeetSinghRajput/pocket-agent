import { expect, test, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API, registerViaApi } from './helpers';

// The origin the API checks on writes: this run's web server.
const WEB = process.env['E2E_WEB'] ?? 'http://localhost:3100';

/**
 * Workflow scheduler, end to end: the real dashboard in a real browser, the real API and database,
 * and a PC running the real workflow feature (store, draft checker, approvals, runner, sync) over
 * the real agent WebSocket (apps/local-agent/test/e2e/workflow-pc.ts). Only tool calls are faked.
 */

const PC_SCRIPT = path.resolve(import.meta.dirname, '../../local-agent/test/e2e/workflow-pc.ts');
const SHOTS = path.resolve(import.meta.dirname, '../test-results/workflows');

const DEFINITION = {
  name: 'E2E inbox check',
  agent: { id: 'claude-code', continuity: 'fresh' },
  trigger: { kind: 'manual' },
  catchUp: 'skip',
  overlap: 'skip',
  instructions: '',
  skills: [],
  steps: [
    { kind: 'mcp', id: 'search', integration: 'gmail', tool: 'search_threads', args: { query: 'is:unread' } },
    { kind: 'notify', id: 'tell', title: 'Inbox', body: '{{steps.search.output.count}} unread' },
  ],
  policy: {
    paths: [],
    tools: [{ tool: 'pa_gmail.search_threads', decision: 'allow' }],
    commands: [],
    onAskTimeout: 'deny',
    askTimeoutMin: 10,
  },
  retry: { maxAttempts: 0, backoffMin: 5, retryOn: [] },
  limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 24 },
  notify: { onSuccess: false, onFailure: true },
  memory: { keepLastRuns: 20, passPreviousResult: false },
};

interface Pc {
  proc: ChildProcess;
  lines: Array<Record<string, unknown>>;
  cmd(c: 'connect' | 'disconnect' | 'quit'): void;
  waitFor(event: string, n?: number): Promise<void>;
}

function startPc(deviceId: string, secret: string): Pc {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pa-e2e-wf-'));
  const proc = spawn(
    process.execPath,
    [
      path.resolve(import.meta.dirname, '../../local-agent/node_modules/tsx/dist/cli.mjs'),
      PC_SCRIPT,
      '--api',
      API,
      '--device',
      deviceId,
      '--secret',
      secret,
      '--home',
      home,
    ],
    { cwd: path.resolve(import.meta.dirname, '../../local-agent'), stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const lines: Array<Record<string, unknown>> = [];
  let buf = '';
  proc.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        lines.push(JSON.parse(line));
      } catch {
        /* not JSON */
      }
    }
  });
  proc.stderr!.on('data', (d: Buffer) => process.stderr.write(`[pc] ${d}`));
  return {
    proc,
    lines,
    cmd: (c) => proc.stdin!.write(`${c}\n`),
    waitFor: async (event, n = 1) => {
      await expect
        .poll(() => lines.filter((l) => l['event'] === event).length, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(n);
    },
  };
}

async function pairPc(page: Page) {
  const codeRes = await page.request.post(`${API}/devices/pairing-codes`, { headers: { origin: WEB } });
  expect(codeRes.status()).toBe(201);
  const { code } = (await codeRes.json()) as { code: string };
  const pair = await page.request.post(`${API}/devices/pair`, {
    data: { code, name: 'Scheduler PC', platform: 'windows', agentVersion: '3.14.0' },
  });
  expect(pair.status(), await pair.text()).toBe(201);
  return (await pair.json()) as { deviceId: string; deviceSecret: string };
}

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
    await page.locator('textarea').fill(JSON.stringify(DEFINITION, null, 2));
    await page.getByRole('button', { name: 'Save as draft' }).click();
    await expect(page.getByText(/Saved as a draft/)).toBeVisible();
    await shot(page, '02-new-draft-saved');

    await expect(async () => {
      await page.goto('/workflows');
      await expect(page.getByText('E2E inbox check').first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
    await page.getByText('E2E inbox check').first().click();
    await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}$/);
    await expect(page.getByText('PC online').first()).toBeVisible();
    await shot(page, '03-detail-waiting-approval');

    // ── Approve the exact revision ──
    await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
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
    await page
      .locator('textarea')
      .fill(JSON.stringify({ ...DEFINITION, name: 'E2E inbox check (edited offline)' }, null, 2));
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
