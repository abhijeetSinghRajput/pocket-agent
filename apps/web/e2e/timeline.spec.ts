// The chat's run of steps, end to end: real Claude Code hook payloads go through the real hook
// relay and Local Agent to the API, and the browser draws them as a run (rings, a spinner on the step
// at work, its lines on a curved branch, git and GitHub marks, an accordion).
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { agentEnv, cli, hookPayloads, relay, startAgent } from './agent';
import { API, registerViaApi } from './helpers';

test.describe.configure({ mode: 'serial' });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function shot(page: Page, name: string, project: string) {
  await page.screenshot({ path: `test-results/timeline-${name}-${project}.png` });
}

test('a run of tool calls reads as steps on a line, the one at work spinning', async ({ page }, info) => {
  test.setTimeout(180_000);
  await registerViaApi(page.request, 'Timeline E2E');
  const env = agentEnv();
  const res = await page.request.post(`${API}/devices/pairing-codes`, {
    headers: { origin: 'http://localhost:3000' },
  });
  cli(env, 'pair', ((await res.json()) as { code: string }).code, '--api', API, '--name', 'E2E PC');
  cli(env, 'hooks', 'install');
  const agent = startAgent(env);
  await expect.poll(() => agent.output()).toContain('Connected to');

  const h = hookPayloads(randomUUID(), String.raw`C:\work\settings-app`);
  relay(env, h['SessionStart']!);
  relay(env, { ...h['UserPromptSubmit']!, prompt: 'Ship dark mode for Settings, then open a pull request' });

  let n = 0;
  const call = async (tool_name: string, tool_input: object, tool_response: object | null, ms = 1100) => {
    const tool_use_id = `toolu_${++n}${randomUUID().slice(0, 6)}`;
    relay(env, { ...h['PreToolUse']!, tool_name, tool_input, tool_use_id });
    if (tool_response === null) return tool_use_id;
    await pause(ms);
    relay(env, { ...h['PostToolUse']!, tool_name, tool_input, tool_use_id, tool_response });
    return tool_use_id;
  };

  await call('Grep', { pattern: 'color: #', path: 'src/settings' }, {});
  await call('Read', { file_path: String.raw`C:\work\settings-app\src\theme\tokens.json` }, {});
  await call(
    'Edit',
    {
      file_path: String.raw`C:\work\settings-app\src\settings\Toggles.tsx`,
      old_string: 'a\nb\nc',
      new_string: 'a\nb\nc\nd\ne\nf\ng',
    },
    {},
  );
  await call(
    'Bash',
    { command: 'pnpm vitest run src/settings', description: 'Run the visual tests' },
    {
      stdout: ' ✓ settings/light.test.ts (48)\n ✓ settings/dark.test.ts (48)\n\n Tests  96 passed (96)',
      stderr: '',
    },
    1600,
  );
  await call(
    'Bash',
    { command: 'git push origin dark-settings', description: 'Push the branch' },
    {
      stdout: 'To github.com:me/settings-app.git\n * [new branch] dark-settings -> dark-settings',
      stderr: '',
    },
  );
  // Still at work: opening the pull request.
  const prId = await call(
    'Bash',
    { command: 'gh pr create --fill', description: 'Open a pull request' },
    null,
  );

  await page.goto('/chat');
  await page.getByText('settings-app').first().click();
  const run = page.getByTestId('tool-run');
  await expect(run).toBeVisible({ timeout: 15_000 });
  const steps = run.getByTestId('run-step');
  await expect(steps).toHaveCount(6);
  // The step at work spins and says what it does; the others are done, folded away.
  const live = steps.last();
  await expect(live).toHaveAttribute('data-tool-state', 'running');
  await expect(live).toContainText('Opening');
  await expect(live.getByRole('button').first()).toHaveAttribute('aria-expanded', 'true');
  await expect(steps.nth(2).getByRole('button').first()).toHaveAttribute('aria-expanded', 'false');
  // Edit size as the editor shows it; git and GitHub commands with their own marks.
  await expect(steps.nth(2)).toContainText('Edit Toggles.tsx');
  await expect(steps.nth(2)).toContainText('+7');
  await expect(steps.nth(2)).toContainText('−3');
  await expect(live).toContainText('gh pr create --fill');
  await page.waitForTimeout(700);
  await shot(page, 'live', info.project.name);

  // Accordion: a finished step opens on a tap, showing its lines on the branch.
  await steps.nth(3).getByRole('button').first().click();
  await expect(steps.nth(3).getByRole('button').first()).toHaveAttribute('aria-expanded', 'true');
  await expect(steps.nth(3)).toContainText('Tests  96 passed');
  await page.waitForTimeout(500);
  await shot(page, 'open', info.project.name);

  // Done: the last step ticks, and the turn ends.
  relay(env, {
    ...h['PostToolUse']!,
    tool_name: 'Bash',
    tool_input: { command: 'gh pr create --fill', description: 'Open a pull request' },
    tool_use_id: prId,
    tool_response: { stdout: 'https://github.com/me/settings-app/pull/482', stderr: '' },
  });
  relay(env, {
    ...h['Stop']!,
    last_assistant_message: 'Dark mode is in, and the pull request is open: #482.',
  });
  await expect(steps.last()).toHaveAttribute('data-tool-state', 'done', { timeout: 10_000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(600);
  await shot(page, 'done-dark', info.project.name);

  agent.kill();
  await agent.exited;
});
