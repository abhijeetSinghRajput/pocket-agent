import { createEvent, type BackendToAgent } from '@pocket-agent/protocol';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CommandRouter } from '../src/command-router.js';
import { INSTALLERS, runInstaller, type InstallStep } from '../src/installers.js';
import { ObservedInstructions } from '../src/providers/claude-code/instructions.js';
import { ManagedSessions } from '../src/providers/claude-code/managed.js';
import { SessionRegistry } from '../src/sessions/registry.js';

/** A stand-in installer process: prints `out`, then exits with `code`. */
function fakeChild(code: number, out = '') {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
  setTimeout(() => {
    if (out) stdout.write(out);
    setTimeout(() => child.emit('exit', code), 5);
  }, 5);
  return child;
}

describe('install adapters', () => {
  it('each agent has its own installer, for the PC’s system', () => {
    expect(INSTALLERS.codex.step('win32')).toEqual({
      program: 'npm install -g @openai/codex',
      args: [],
      shell: true,
    });
    expect(INSTALLERS.opencode.step('linux')).toEqual({
      program: 'npm',
      args: ['install', '-g', '@opencode/cli'],
    });
    expect(INSTALLERS.copilot.step('darwin').args).toContain('@github/copilot');
    expect(INSTALLERS.cursor.step('win32').program).toBe('powershell.exe');
    expect(INSTALLERS.cursor.step('darwin').args.join(' ')).toContain('cursor.com/install');
  });

  it('runs the installer and reports how it went', async () => {
    const ran: InstallStep[] = [];
    const ok = await runInstaller('codex', {
      platform: 'linux',
      spawn: (s) => (ran.push(s), fakeChild(0)),
    });
    expect(ok).toEqual({ ok: true });
    expect(ran[0]).toEqual({ program: 'npm', args: ['install', '-g', '@openai/codex'] });

    const bad = await runInstaller('opencode', {
      platform: 'linux',
      spawn: () => fakeChild(1, 'npm ERR! code EACCES\nnpm ERR! permission denied\n'),
    });
    expect(bad).toEqual({ ok: false, error: 'install_failed: npm ERR! permission denied' });
  });

  it('never installs an agent without an installer, and stops one that hangs', async () => {
    expect(await runInstaller('antigravity')).toEqual({ ok: false, error: 'install_not_supported' });
    expect(await runInstaller('claude-code')).toEqual({ ok: false, error: 'install_not_supported' });
    const hung = new EventEmitter() as ChildProcess;
    Object.assign(hung, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    expect(await runInstaller('codex', { spawn: () => hung, timeoutMs: 20 })).toEqual({
      ok: false,
      error: 'install_timed_out',
    });
  });
});

describe('agent.install command', () => {
  type Exec = Extract<BackendToAgent, { eventType: 'command.execute' }>;
  const exec = (provider: string) =>
    createEvent('command.execute', {
      commandId: crypto.randomUUID(),
      commandType: 'agent.install',
      provider,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }) as unknown as Exec;

  function router(install?: (p: string) => Promise<{ ok: true } | { ok: false; error: string }>) {
    const acks: Array<{ id: string; status: string; error?: string }> = [];
    const ack = (id: string, status: string, extra?: { error?: string }) =>
      acks.push({ id, status, ...(extra?.error ? { error: extra.error } : {}) });
    const registry = new SessionRegistry(() => undefined);
    const r = new CommandRouter({
      registry,
      managed: new ManagedSessions(registry, (() => undefined) as never, () => undefined, ack as never),
      observed: new ObservedInstructions(registry, ack as never),
      policy: () => ({
        projects: [],
        folderAccess: 'allowed',
        observedInstructions: false,
        shareAttachments: false,
        remoteApproval: false,
      }),
      ack: ack as never,
      ...(install ? { install } : {}),
    });
    return { r, acks };
  }

  it('runs the install and is done only when the agent is there', async () => {
    const asked: string[] = [];
    const { r, acks } = router(async (p) => (asked.push(p), { ok: true }));
    const m = exec('codex');
    await r.handle(m);
    expect(asked).toEqual(['codex']);
    expect(acks.map((a) => a.status)).toEqual(['Delivered', 'Executing', 'Completed']);
  });

  it('reports why it failed', async () => {
    const { r, acks } = router(async () => ({ ok: false, error: 'installed_but_not_found' }));
    await r.handle(exec('cursor'));
    expect(acks.at(-1)).toMatchObject({ status: 'Failed', error: 'installed_but_not_found' });
  });

  it('fails on a PC agent that can’t install', async () => {
    const { r, acks } = router();
    await r.handle(exec('codex'));
    expect(acks.at(-1)).toMatchObject({ status: 'Failed', error: 'not_supported' });
  });
});
