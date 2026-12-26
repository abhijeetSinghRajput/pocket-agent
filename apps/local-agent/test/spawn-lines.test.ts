import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnLines } from '../src/providers/codex/rpc.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Codex on Windows is npm's codex.cmd: spawned through cmd.exe, the agent is cmd's child.
describe.skipIf(process.platform !== 'win32')('spawnLines through a .cmd shim (Windows)', () => {
  let dir = '';
  let agentPid = 0;
  afterEach(() => {
    if (agentPid && alive(agentPid)) process.kill(agentPid);
    agentPid = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  it('close() ends the agent behind cmd.exe, even one that ignores its input closing', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pa-spawnlines-'));
    const pidFile = path.join(dir, 'pid');
    // A turn that never ends and no exit on stdin EOF: only a kill ends it.
    writeFileSync(
      path.join(dir, 'agent.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 100);
console.log('ready');`,
    );
    const shim = path.join(dir, 'agent.cmd');
    writeFileSync(shim, `@"${process.execPath}" "${path.join(dir, 'agent.mjs')}" %*\r\n`);
    const t = spawnLines(`"${shim}"`, ['app-server'], true);
    const closed = new Promise<string>((r) => t.onClose(r));
    await new Promise<void>((r) => t.onLine(() => r()));
    expect(existsSync(pidFile)).toBe(true);
    agentPid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(agentPid)).toBe(true);

    t.close();
    await closed;
    for (let i = 0; i < 50 && alive(agentPid); i++) await sleep(100);
    expect(alive(agentPid)).toBe(false);
  });
});
