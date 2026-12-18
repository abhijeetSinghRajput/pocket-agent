import { expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API } from '../helpers';

/** The origin the API checks on writes. */
export const WEB = process.env['E2E_WEB'] ?? 'http://localhost:3100';

export const PC_SCRIPT = path.resolve(import.meta.dirname, '../../../local-agent/test/e2e/workflow-pc.ts');

export const DEFINITION = {
  name: 'E2E inbox check',
  // No AI agent: the scheduler runs this workflow with no AI provider at all.
  agent: null,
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

export interface Pc {
  proc: ChildProcess;
  lines: Array<Record<string, unknown>>;
  cmd(c: 'connect' | 'disconnect' | 'quit' | 'ai-create'): void;
  waitFor(event: string, n?: number): Promise<void>;
}

export function startPc(deviceId: string, secret: string): Pc {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pa-e2e-wf-'));
  const proc = spawn(
    process.execPath,
    [
      path.resolve(import.meta.dirname, '../../../local-agent/node_modules/tsx/dist/cli.mjs'),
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
    { cwd: path.resolve(import.meta.dirname, '../../../local-agent'), stdio: ['pipe', 'pipe', 'pipe'] },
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

export async function pairPc(page: Page) {
  const codeRes = await page.request.post(`${API}/devices/pairing-codes`, { headers: { origin: WEB } });
  expect(codeRes.status()).toBe(201);
  const { code } = (await codeRes.json()) as { code: string };
  const pair = await page.request.post(`${API}/devices/pair`, {
    data: { code, name: 'Scheduler PC', platform: 'windows', agentVersion: '3.14.0' },
  });
  expect(pair.status(), await pair.text()).toBe(201);
  return (await pair.json()) as { deviceId: string; deviceSecret: string };
}
