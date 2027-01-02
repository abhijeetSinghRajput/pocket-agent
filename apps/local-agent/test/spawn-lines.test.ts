import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnLines, TREE_KILL_GRACE_MS } from '../src/providers/codex/rpc.js';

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

  /** Starts agent.mjs through agent.cmd (as npm's codex.cmd); resolves once it runs. */
  async function start(onEof: string) {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pa-spawnlines-'));
    const pidFile = path.join(dir, 'pid');
    writeFileSync(
      path.join(dir, 'agent.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume();
process.stdin.on('end', () => { ${onEof} });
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
    return { t, closed };
  }
  const endsWithin = async (ms: number) => {
    const t0 = Date.now();
    while (alive(agentPid) && Date.now() - t0 < ms) await sleep(50);
    return { gone: !alive(agentPid), after: Date.now() - t0 };
  };

  it('close() ends the agent behind cmd.exe, even one that ignores its input closing', async () => {
    // A turn that never ends and no exit on stdin EOF: only a kill ends it (before the fix, never).
    const { t, closed } = await start('/* ignored */');
    t.close();
    await closed;
    expect((await endsWithin(TREE_KILL_GRACE_MS + 4_000)).gone).toBe(true);
  });

  it('an agent that ends when its input closes ends on its own, before the grace runs out', async () => {
    const { t, closed } = await start('process.exit(0)');
    t.close();
    await closed;
    const r = await endsWithin(TREE_KILL_GRACE_MS + 4_000);
    expect(r.gone).toBe(true);
    expect(r.after).toBeLessThan(TREE_KILL_GRACE_MS);
  });
});
