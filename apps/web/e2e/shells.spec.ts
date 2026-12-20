// Live shells, full stack: a long command started through `pocket-agent shell` (and a Claude Code
// background command seen through hooks) is listed for its chat, its output is read live through
// the API, and Stop ends it on the PC.
import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentEnv, CLI, cli, hookPayloads, relay, startAgent } from './agent';
import { API, registerViaApi, WEB } from './helpers';

test.describe.configure({ mode: 'serial' });

type Shell = { shellId: string; status: string; source: string; command: string; canStop: boolean };
type Shells = { shells: Shell[]; output?: { offset: number; text: string; next: number } };

test('long commands show live for their chat, and Stop ends them', async ({ page }) => {
  test.setTimeout(150_000);
  await registerViaApi(page.request, 'Shells E2E');
  const env = agentEnv();
  // Run from inside a Pocket Agent chat, this would make the hook relay ignore the test's hooks.
  delete env.POCKET_AGENT_MANAGED_SESSION;
  const res = await page.request.post(`${API}/devices/pairing-codes`, { headers: { origin: WEB } });
  cli(env, 'pair', ((await res.json()) as { code: string }).code, '--api', API, '--name', 'Shells PC');
  cli(env, 'hooks', 'install');
  const agent = startAgent(env);
  await expect.poll(() => agent.output()).toContain('Connected to');

  // A chat the user started on the PC, in a real folder.
  const project = mkdtempSync(path.join(os.tmpdir(), 'pa-shells-project-'));
  const sessionId = randomUUID();
  const h = hookPayloads(sessionId, project);
  relay(env, h['SessionStart']!);
  relay(env, h['UserPromptSubmit']!);
  const deviceId = (
    (await (await page.request.get(`${API}/devices`)).json()) as { devices: Array<{ id: string }> }
  ).devices[0]!.id;
  // Shells are read and stopped for their owner: the agent and its session (server since 2026-12-08).
  const owner = `sessionId=${sessionId}&providerId=claude-code`;
  const ownerJson = JSON.stringify({ providerId: 'claude-code', sessionId });
  const shells = async (q: string) => {
    const r = await page.request.get(`${API}/devices/${deviceId}/shells?${q}`);
    expect(r.status(), await r.text()).toBe(200);
    return (await r.json()) as Shells;
  };

  // 1. A detached long command, started the way agents are told to.
  const node = JSON.stringify(process.execPath);
  const started = execFileSync(
    process.execPath,
    [CLI, 'shell', '--detach', '--', `${node} -e "let i=0;setInterval(()=>console.log('tick '+i++),250)"`],
    // Its owner, as Claude Code's shell has it (the relay exports it at SessionStart through CLAUDE_ENV_FILE).
    { env: { ...env, POCKET_AGENT_SHELL_OWNER: ownerJson }, cwd: project, encoding: 'utf8' },
  );
  const shellId = /Started (sh_[\w-]+)/.exec(started)![1]!;
  await expect.poll(async () => (await shells(owner)).shells.map((s) => s.shellId)).toContain(shellId);
  // Its output, read the way the phone does (watching it).
  await expect
    .poll(async () => (await shells(`${owner}&shellId=${shellId}&from=0&watch=1`)).output?.text ?? '')
    .toContain('tick 4');
  const listed = (await shells(owner)).shells.find((s) => s.shellId === shellId)!;
  expect(listed).toMatchObject({ status: 'running', source: 'wrapper', canStop: true });

  // Stop from the "phone".
  const stop = await page.request.post(`${API}/devices/${deviceId}/shells/${shellId}/stop`, {
    headers: { origin: WEB },
    data: { sessionId, providerId: 'claude-code' },
  });
  expect(stop.status(), await stop.text()).toBe(200);
  await expect
    .poll(async () => (await shells(owner)).shells.find((s) => s.shellId === shellId)?.status)
    .toBe('stopped');
  const again = await page.request.post(`${API}/devices/${deviceId}/shells/${shellId}/stop`, {
    headers: { origin: WEB },
    data: { sessionId, providerId: 'claude-code' },
  });
  expect(again.status()).toBe(409);

  // 2. In the foreground it behaves like the command itself: its output and its exit code.
  const fg = spawnSync(
    process.execPath,
    [CLI, 'shell', '--', `${node} -e "console.log('hello');process.exit(4)"`],
    {
      env: { ...env, POCKET_AGENT_SHELL_OWNER: ownerJson },
      cwd: project,
      encoding: 'utf8',
    },
  );
  expect(fg.status).toBe(4);
  expect(fg.stdout).toContain('hello');
  expect(fg.stderr).toContain('Live on the user');

  // 3. A Claude Code background command, seen through hooks (which carry only its task id).
  const taskRoot = path.join(os.tmpdir(), 'claude', `e2e-${randomUUID().slice(0, 8)}`);
  const taskDir = path.join(taskRoot, sessionId, 'tasks');
  mkdirSync(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'e2etask1.output');
  writeFileSync(taskFile, 'game 1: 1-0\n');
  try {
    relay(env, {
      ...h['PostToolUse']!,
      tool_name: 'Bash',
      tool_use_id: 'toolu_e2e_bg_1',
      tool_input: { command: 'chanakya-match --games 284', run_in_background: true },
      tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'e2etask1' },
    });
    await expect
      .poll(async () => (await shells(owner)).shells.find((s) => s.source === 'claude')?.command)
      .toBe('chanakya-match --games 284');
    const claude = (await shells(owner)).shells.find((s) => s.source === 'claude')!;
    appendFileSync(taskFile, 'game 2: 0-1\n');
    await expect
      .poll(
        async () => (await shells(`${owner}&shellId=${claude.shellId}&from=0&watch=1`)).output?.text ?? '',
      )
      .toBe('game 1: 1-0\ngame 2: 0-1\n');
  } finally {
    rmSync(taskRoot, { recursive: true, force: true });
  }

  // Another user can't see this PC's shells.
  const other = await page.context().browser()!.newContext();
  await registerViaApi(other.request, 'Someone else');
  expect((await other.request.get(`${API}/devices/${deviceId}/shells`)).status()).toBe(404);
  await other.close();

  agent.kill();
  await agent.exited;
});
