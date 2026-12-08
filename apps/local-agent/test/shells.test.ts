import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { summarizeToolOutput } from '../src/providers/claude-code/summarize.js';
import {
  claudeBackgroundFile,
  claudeBackgroundTask,
  findClaudeTaskFile,
  commandNeedle,
  findCommandProcess,
  MAX_CHUNK,
  Shells,
  type ProcessRow,
} from '../src/shells.js';

type Sent = { type: string; payload: Record<string, unknown> };

const node = JSON.stringify(process.execPath);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(25);
  }
}

let shells: Shells | null = null;
afterEach(() => shells?.dispose());

function make(extra: Partial<ConstructorParameters<typeof Shells>[0]> = {}) {
  const sent: Sent[] = [];
  shells = new Shells({ send: (type, payload) => sent.push({ type, payload }), ...extra });
  return { shells, sent };
}

describe('wrapper shells', () => {
  it('runs a command, keeps its output and exit code, and tells the backend', async () => {
    const { shells, sent } = make();
    const info = shells.start(
      `${node} -e "console.log('one');console.error('two');process.exit(3)"`,
      os.tmpdir(),
      { providerId: 'codex', sessionId: 'chat-1' },
    );
    expect(info).toMatchObject({ status: 'running', source: 'wrapper', sessionId: 'chat-1', canStop: true });
    await until(() => shells.get(info.shellId)!.status !== 'running');
    const done = shells.get(info.shellId)!;
    expect(done).toMatchObject({ status: 'exited', exitCode: 3, canStop: false });
    const out = shells.read(info.shellId, 0)!;
    expect(out.text).toContain('one');
    expect(out.text).toContain('two');
    expect(out.next).toBe(done.size);
    // Started and ended were reported; no output was streamed (nobody watched).
    expect(sent.filter((s) => s.type === 'shell.updated').map((s) => s.payload['status'])).toEqual([
      'running',
      'exited',
    ]);
    expect(sent.some((s) => s.type === 'shell.output')).toBe(false);
  });

  it('streams new output only while watched, with offsets that line up', async () => {
    const { shells, sent } = make();
    const info = shells.start(
      `${node} -e "let i=0;const t=setInterval(()=>{console.log('line'+i++);if(i>5){clearInterval(t)}},80)"`,
      os.tmpdir(),
    );
    shells.watch(info.shellId);
    await until(() => shells.get(info.shellId)!.status !== 'running');
    const chunks = sent.filter((s) => s.type === 'shell.output').map((s) => s.payload);
    expect(chunks.length).toBeGreaterThan(0);
    let at = 0;
    for (const c of chunks) {
      expect(c['offset']).toBe(at);
      at += (c['text'] as string).length;
    }
    expect(chunks.map((c) => c['text']).join('')).toBe(shells.read(info.shellId, 0)!.text);
  });

  it('reads from an offset, and only the newest part when there is too much', async () => {
    const { shells } = make();
    const info = shells.start(
      `${node} -e "process.stdout.write('x'.repeat(${MAX_CHUNK + 500}))"`,
      os.tmpdir(),
    );
    await until(() => shells.get(info.shellId)!.status !== 'running');
    const all = shells.read(info.shellId, 0)!;
    expect(all.text.length).toBe(MAX_CHUNK);
    expect(all.offset).toBe(500);
    const tail = shells.read(info.shellId, MAX_CHUNK + 400)!;
    expect(tail.text.length).toBe(100);
    expect(tail.next).toBe(MAX_CHUNK + 500);
  });

  it('stops a running command and everything it started', async () => {
    const { shells, sent } = make();
    const owner = { providerId: 'antigravity', sessionId: 'chat-1' } as const;
    const info = shells.start(`${node} -e "setInterval(()=>console.log('tick'),100)"`, os.tmpdir(), owner);
    await until(() => shells.read(info.shellId, 0)!.text.includes('tick'));
    expect(await shells.stop(info.shellId, { ...owner, providerId: 'codex' })).toBe(false);
    expect(await shells.stop(info.shellId, owner)).toBe(true);
    await until(() => !!shells.get(info.shellId)!.endedAt);
    expect(shells.get(info.shellId)!.status).toBe('stopped');
    // The app hears the end too (once).
    const ends = sent.filter((m) => m.type === 'shell.updated' && m.payload['endedAt']);
    expect(ends.map((m) => m.payload['status'])).toEqual(['stopped']);
    expect(await shells.stop(info.shellId)).toBe(false);
  });

  it('lists a chat’s shells, newest first', async () => {
    let n = 0;
    const { shells } = make({ now: () => 1_700_000_000_000 + ++n * 1000 });
    const codex = { providerId: 'codex', sessionId: 'same-id' } as const;
    const claude = { providerId: 'claude-code', sessionId: 'same-id' } as const;
    const first = shells.start(`${node} -e ""`, os.tmpdir(), codex);
    const second = shells.start(`${node} -e ""`, os.tmpdir(), claude);
    expect(shells.list(codex).map((s) => s.shellId)).toEqual([first.shellId]);
    expect(shells.list().map((s) => s.shellId)).toEqual([second.shellId, first.shellId]);
    expect(shells.read(first.shellId, 0, claude)).toBeNull();
    expect(shells.read(first.shellId, 0, codex)).toMatchObject({ info: { owner: codex } });
    expect(await shells.stop(first.shellId, claude)).toBe(false);
    await until(() => shells.list().every((s) => s.status !== 'running'));
  });
});

describe('Claude Code background commands', () => {
  it('finds the file in a Bash result', () => {
    expect(
      claudeBackgroundFile(
        'Command running in background with ID: bxicelapr. Output is being written to: C:\\Users\\u\\AppData\\Local\\Temp\\claude\\x\\tasks\\bxicelapr.output. You will be notified when it completes.',
      ),
    ).toBe('C:\\Users\\u\\AppData\\Local\\Temp\\claude\\x\\tasks\\bxicelapr.output');
    expect(claudeBackgroundFile('hello')).toBeUndefined();
  });

  it('through hooks: the task id, then its file in the temp folder', async () => {
    const out = summarizeToolOutput('Bash', {
      stdout: '',
      stderr: '',
      interrupted: false,
      backgroundTaskId: 'bxicelapr',
    });
    expect(out).toBe('Running in the background (task bxicelapr).');
    expect(claudeBackgroundTask(out)).toBe('bxicelapr');
    expect(claudeBackgroundTask('plain output')).toBeUndefined();

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'pa-tmp-'));
    const dir = path.join(tmp, 'claude', 'b3a28218f5026183', 'sess-1', 'tasks');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'bxicelapr.output'), 'x');
    expect(await findClaudeTaskFile('sess-1', 'bxicelapr', tmp, 1)).toBe(path.join(dir, 'bxicelapr.output'));
    expect(await findClaudeTaskFile('sess-2', 'bxicelapr', tmp, 1)).toBeUndefined();
    // Nothing outside the temp folder is looked at.
    expect(await findClaudeTaskFile('../..', 'bxicelapr', tmp, 1)).toBeUndefined();
  });

  it('finds the outermost shell running a command, as Claude quotes it', () => {
    const cmd = `for i in 1 2; do echo "tick $i"; done`;
    const winLine = `"C:\\Program Files\\Git\\bin\\bash.exe" -c "source x && eval '${commandNeedle(cmd, 'win32')}' < /dev/null"`;
    const rows: ProcessRow[] = [
      { pid: 10, ppid: 1, commandLine: winLine },
      { pid: 11, ppid: 10, commandLine: winLine.replace('bin\\bash', 'usr\\bin\\bash') },
      { pid: 12, ppid: 1, commandLine: 'bash -c something else' },
    ];
    expect(findCommandProcess(rows, cmd, 'win32')).toBe(10);
    expect(findCommandProcess(rows, 'not running', 'win32')).toBeUndefined();
    // Two separate matches: ambiguous, so none.
    expect(
      findCommandProcess([...rows, { pid: 20, ppid: 2, commandLine: winLine }], cmd, 'win32'),
    ).toBeUndefined();
  });

  it('follows the output file, can stop once the process is found, and ends when it is gone', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-shell-'));
    const file = path.join(dir, 'abc.output');
    writeFileSync(file, 'first\n');
    const command = 'my-engine --games 10';
    // A real process stands in for Claude's shell: found by its command line, then it exits.
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},1500)'], { stdio: 'ignore' });
    const { shells, sent } = make({
      processes: async () => [{ pid: child.pid!, ppid: 1, commandLine: `bash -c "eval '${command}'"` }],
      platform: 'linux',
    });
    const info = shells.followClaude({ sessionId: 'chat-9', command, file });
    expect(info).toMatchObject({ source: 'claude', sessionId: 'chat-9', canStop: false });
    shells.watch(info.shellId);
    await until(() => shells.get(info.shellId)!.canStop);
    appendFileSync(file, 'second\n');
    await until(() => shells.read(info.shellId, 0)!.text === 'first\nsecond\n');
    await until(() => shells.get(info.shellId)!.status === 'exited', 10_000);
    expect(
      sent
        .filter((s) => s.type === 'shell.output')
        .map((s) => s.payload['text'])
        .join(''),
    ).toBe('first\nsecond\n');
    // The same file again is the same shell.
    expect(shells.followClaude({ sessionId: 'chat-9', command, file }).shellId).toBe(info.shellId);
  }, 20_000);
});
