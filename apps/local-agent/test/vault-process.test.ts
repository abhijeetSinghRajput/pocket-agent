import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GoogleTokens } from '../src/integrations/vault.js';

// These are real process/filesystem/DPAPI integration tests, NOT real Google integration tests.
// Only the upstream refresh response is controlled, allowing deterministic concurrency barriers.
const suite = describe.runIf(process.platform === 'win32');
suite('Windows vault lifecycle across real processes', () => {
  let root: string;
  let script: string;
  const workers: ChildProcess[] = [];
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-vault-process-'));
    script = path.join(root, 'worker.mjs');
    await build({
      entryPoints: [fileURLToPath(new URL('./fixtures/vault-worker.ts', import.meta.url))],
      outfile: script,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
    });
  });
  afterEach(async () => {
    await Promise.all(
      workers.splice(0).map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          child.kill();
        });
      }),
    );
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });
  function worker(home: string) {
    const child = fork(script, [home], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    child.stderr!.resume();
    workers.push(child);
    const answers = new Map<string, (value: { result?: unknown; error?: string }) => void>();
    const pending = new Map<string, () => void>();
    child.on('message', (m: { requestId?: string; pending?: string; result?: unknown; error?: string }) => {
      if (m.pending) {
        pending.get(m.pending)?.();
        pending.delete(m.pending);
      }
      if (m.requestId) {
        answers.get(m.requestId)?.(m);
        answers.delete(m.requestId);
      }
    });
    const send = (op: string, extra: Record<string, unknown> = {}) => {
      const requestId = randomUUID();
      const response = new Promise<{ result?: unknown; error?: string }>((resolve) =>
        answers.set(requestId, resolve),
      );
      const waiting = new Promise<void>((resolve) => pending.set(requestId, resolve));
      child.send({ op, requestId, ...extra });
      return { requestId, response, waiting };
    };
    return {
      child,
      send,
      run: async (op: string, extra: Record<string, unknown> = {}) => {
        const answer = await send(op, extra).response;
        if (answer.error) throw new Error(answer.error);
        return answer.result as GoogleTokens | undefined;
      },
    };
  }
  const token = (who = 'one'): GoogleTokens => ({
    refreshToken: `test-refresh-${who}`,
    obtainedAt: 'fixed',
    managed: { clientId: 'test-client', subject: who },
  });
  const reply = {
    clientId: 'test-client',
    accessToken: 'test-late-access',
    refreshToken: 'test-rotated',
    expiresAt: Date.now() + 3600_000,
    scope: 'https://www.googleapis.com/auth/gmail.modify',
    identity: { subject: 'one', email: 'one@example.invalid' },
  };

  it('preserves simultaneous account writes and reloads DPAPI credentials after process restart', async () => {
    const home = path.join(root, randomUUID());
    const a = worker(home),
      b = worker(home);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? a : b).run('set', {
          account: `gmail_${i}`,
          tokens: token(String(i)),
        }),
      ),
    );
    for (let i = 0; i < 8; i++)
      expect((await a.run('read', { account: `gmail_${i}` }))?.refreshToken).toBe(`test-refresh-${i}`);
    expect(await readFile(path.join(home, 'integrations.vault'), 'utf8')).not.toContain('test-refresh');
    await new Promise<void>((resolve) => {
      a.child.once('exit', () => resolve());
      a.child.kill();
    });
    const restarted = worker(home);
    const restored = await restarted.run('read', { account: 'gmail_0' });
    expect(restored?.refreshToken).toBe('test-refresh-0');
    expect(restored?.revision).toBeTruthy();
    const refresh = restarted.send('refresh', {
      account: 'gmail_0',
      result: { ...reply, identity: { subject: '0', email: null } },
    });
    await refresh.waiting;
    await restarted.run('release', { gate: refresh.requestId });
    expect((await refresh.response).error).toBeUndefined();
    expect((await b.run('read', { account: 'gmail_0' }))?.refreshToken).toBe('test-rotated');
  }, 60_000);

  it.each(['signout', 'remove', 'reconnect', 'reset'])(
    'rejects a refresh completed after %s in another process',
    async (action) => {
      const home = path.join(root, randomUUID());
      const agent = worker(home),
        cli = worker(home);
      await agent.run('set', { tokens: token() });
      const refresh = agent.send('refresh', { result: reply });
      await refresh.waiting;
      if (action === 'remove') await cli.run('remove');
      else if (action === 'reset') await cli.run('reset');
      else await cli.run('set', action === 'reconnect' ? { tokens: token() } : {});
      const afterChange = await cli.run('read');
      const file = path.join(home, 'integrations.vault');
      const encryptedAfterChange = action === 'reset' ? undefined : await readFile(file, 'utf8');
      await agent.run('release', { gate: refresh.requestId });
      expect((await refresh.response).error).toContain('credentials changed');
      expect(await cli.run('read')).toEqual(afterChange);
      if (action === 'reset') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(file, 'utf8')).toBe(encryptedAfterChange);
    },
    40_000,
  );

  it('does not lose deletion while another process writes a different account', async () => {
    const home = path.join(root, randomUUID());
    const agent = worker(home),
      cli = worker(home);
    await agent.run('set', { tokens: token() });
    await cli.run('read'); // Populate the other process's cache before deletion.
    await Promise.all([
      agent.run('remove'),
      cli.run('set', { account: 'gmail_other', tokens: token('two') }),
    ]);
    expect(await cli.run('read')).toBeUndefined();
    expect((await agent.run('read', { account: 'gmail_other' }))?.refreshToken).toBe('test-refresh-two');
  }, 40_000);

  it('releases an OS lock when its owner process is killed', async () => {
    const home = path.join(root, randomUUID());
    const owner = worker(home),
      contender = worker(home);
    const lock = owner.send('hold-lock');
    await lock.waiting;
    await new Promise<void>((resolve) => {
      owner.child.once('exit', () => resolve());
      owner.child.kill();
    });
    await contender.run('set', { tokens: token() });
    expect((await contender.run('read'))?.refreshToken).toBe('test-refresh-one');
  }, 40_000);

  it('waits for an active lock without stealing it', async () => {
    const home = path.join(root, randomUUID());
    const owner = worker(home),
      contender = worker(home);
    const lock = owner.send('hold-lock');
    await lock.waiting;
    let finished = false;
    const write = contender.run('set', { tokens: token() }).then(() => {
      finished = true;
    });
    await delay(750);
    expect(finished).toBe(false);
    await owner.run('release', { gate: lock.requestId });
    await write;
    expect((await contender.run('read'))?.revision).toBeTruthy();
  }, 40_000);

  it('accepts only one of two responses for the same credential revision', async () => {
    const home = path.join(root, randomUUID());
    const a = worker(home),
      b = worker(home);
    await a.run('set', { tokens: token() });
    const first = a.send('refresh', { result: reply }),
      second = b.send('refresh', { result: reply });
    await Promise.all([first.waiting, second.waiting]);
    await Promise.all([
      a.run('release', { gate: first.requestId }),
      b.run('release', { gate: second.requestId }),
    ]);
    const answers = await Promise.all([first.response, second.response]);
    expect(answers.filter((r) => !r.error)).toHaveLength(1);
    expect(answers.filter((r) => r.error?.includes('credentials changed'))).toHaveLength(1);
  }, 40_000);

  it('does not let stale invalidation overwrite a reconnect', async () => {
    const home = path.join(root, randomUUID());
    const a = worker(home),
      b = worker(home);
    await a.run('set', { tokens: { ...token(), accessToken: 'old' } });
    const invalidate = a.send('invalidate');
    await invalidate.waiting;
    await b.run('set', { tokens: { ...token(), accessToken: 'new' } });
    const current = await b.run('read');
    await a.run('release', { gate: invalidate.requestId });
    expect((await invalidate.response).error).toBeUndefined();
    expect(await b.run('read')).toEqual(current);
  }, 40_000);
});
