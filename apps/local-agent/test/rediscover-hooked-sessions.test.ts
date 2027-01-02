import { createEvent, type BackendToAgent } from '@pocket-agent/protocol';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRouter } from '../src/command-router.js';
import { ClaudeDiscovery } from '../src/providers/claude-code/discovery.js';
import {
  hookCommandHome,
  HookedSessions,
  hooksProven,
  transcriptShowsOurHooks,
} from '../src/providers/claude-code/hooked-sessions.js';
import { ClaudeHookHandler, MONITOR_ONLY } from '../src/providers/claude-code/hooks.js';
import { relayCommand } from '../src/providers/claude-code/install.js';
import { ObservedInstructions } from '../src/providers/claude-code/instructions.js';
import { ManagedSessions } from '../src/providers/claude-code/managed.js';
import { SessionRegistry } from '../src/sessions/registry.js';

/**
 * 1 Jan 2027: after the agent's update (a restart), two idle VS Code sessions that had run our hooks
 * since 29 Dec were shown as "started before Pocket Agent hooks were installed", and the phone could
 * not message them. These tests restart the agent (new registry, handler and discovery on the same
 * home) with such a session still running.
 */

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const SID = '0b7f3c2e-1d4a-4e8b-9c6f-2a5d8e1b4c70';
const CWD = 'C:\\work\\demo-app';
const STARTED = Date.parse('2026-12-29T04:08:14.965Z');

function setup() {
  const home = tmp('pa-rediscover-home-');
  const claudeDir = tmp('pa-rediscover-claude-');
  mkdirSync(path.join(claudeDir, 'sessions'));
  // The editor's process, idle, started before the agent's restart.
  writeFileSync(
    path.join(claudeDir, 'sessions', '22260.json'),
    JSON.stringify({ pid: 22260, sessionId: SID, cwd: CWD, status: 'idle', entrypoint: 'claude-vscode', startedAt: STARTED }),
  );
  const transcriptDir = path.join(claudeDir, 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(transcriptDir, { recursive: true });
  const transcript = path.join(transcriptDir, `${SID}.jsonl`);
  writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-12-29T04:09:00.000Z', cwd: CWD }) + '\n');
  return { home, claudeDir, transcript };
}

const stopSummary = (home: string, at: string) =>
  JSON.stringify({
    type: 'system',
    subtype: 'stop_hook_summary',
    hookCount: 1,
    hookInfos: [{ command: relayCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\npm\\hook-relay.js', home), durationMs: 111 }],
    timestamp: at,
    sessionId: SID,
  }) + '\n';

/** One run of the agent: what service.ts wires together for observed Claude sessions. */
function agentRun(home: string, claudeDir: string, now = () => Date.parse('2027-01-01T11:16:12.000Z')) {
  const events: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const registry = new SessionRegistry((e) => events.push(e as never));
  const hooked = new HookedSessions(home, now);
  const hooks = new ClaudeHookHandler(registry, () => false, {
    instructionsAllowed: () => true,
    wakeIdleAllowed: () => true,
    hooked,
  });
  const discovery = new ClaudeDiscovery(path.join(claudeDir, 'sessions'), registry, {
    isManaged: () => false,
    hooksInstalled: () => true,
    alive: () => true,
    restoreHooked: async (d, status) => {
      const proven = await hooksProven(d, { hooked, claudeDir, home });
      if (!proven) return false;
      hooks.restore(d.sessionId, d.cwd, status, d.pid, proven.transcript ?? undefined);
      return true;
    },
  });
  const scanTwice = async () => {
    await discovery.scan();
    await discovery.scan();
  };
  return { registry, hooks, discovery, events, scanTwice, hooked };
}

describe('sessions with our hooks get them back after the agent restarts', () => {
  it('an idle session that sent a hook to the last run: connected, messages allowed, no hook needed', async () => {
    const { home, claudeDir } = setup();
    // Run 1: the session's prompt reached us through its hooks (29 Dec).
    const run1 = agentRun(home, claudeDir, () => Date.parse('2026-12-29T06:21:00.000Z'));
    run1.hooks.handle({ session_id: SID, hook_event_name: 'UserPromptSubmit', cwd: CWD, prompt: 'hi' });
    expect(existsSync(path.join(home, 'hooked-sessions.json'))).toBe(true);

    // Run 2 after the update: the session stays idle and sends nothing.
    const run2 = agentRun(home, claudeDir);
    await run2.scanTwice();
    const s = run2.registry.get(SID)!;
    expect(s.sources.has('hooks')).toBe(true);
    expect(s.status).toBe('WaitingForInput');
    expect(s.metadata).toMatchObject({ hooks: 'connected' });
    expect(s.capabilities).toMatchObject({ instructAnytime: true, instructBetweenTurns: true, interrupt: true });
    expect(s.capabilities).not.toEqual(MONITOR_ONLY);
  });

  it('a session hooked before hooked-sessions.json existed: proven by its own transcript (this home)', async () => {
    const { home, claudeDir, transcript } = setup();
    writeFileSync(transcript, readFileSync(transcript, 'utf8') + stopSummary(home, '2026-12-29T06:21:13.454Z'));
    const run = agentRun(home, claudeDir);
    await run.scanTwice();
    expect(run.registry.get(SID)?.metadata).toMatchObject({ hooks: 'connected' });
  });

  it('never claims hooks without proof: another home, a hook before this process, or nothing at all', async () => {
    for (const line of [
      // A live test's own install (30 Dec) is not this agent.
      (home: string) => stopSummary(path.join(path.dirname(home), 'pa-live-50d69b', 'home'), '2026-12-30T08:00:00.000Z'),
      // Before this process started: the hooks of an earlier process of the same conversation.
      (home: string) => stopSummary(home, '2026-12-28T10:00:00.000Z'),
      () => '',
    ]) {
      const { home, claudeDir, transcript } = setup();
      writeFileSync(transcript, readFileSync(transcript, 'utf8') + line(home));
      const run = agentRun(home, claudeDir);
      await run.scanTwice();
      const s = run.registry.get(SID)!;
      expect(s.metadata).toMatchObject({ hooks: 'not-connected' });
      expect(s.capabilities).toEqual(MONITOR_ONLY);
    }
  });

  it('a recorded hook from before the current process started proves nothing (the session was restarted since)', async () => {
    const { home, claudeDir } = setup();
    const run1 = agentRun(home, claudeDir, () => STARTED - 60_000);
    run1.hooks.handle({ session_id: SID, hook_event_name: 'UserPromptSubmit', cwd: CWD, prompt: 'hi' });
    const run2 = agentRun(home, claudeDir);
    await run2.scanTwice();
    expect(run2.registry.get(SID)?.capabilities).toEqual(MONITOR_ONLY);
  });

  it('a phone message to the restored idle session wakes it (no "hooks_not_connected")', async () => {
    const { home, claudeDir } = setup();
    const run1 = agentRun(home, claudeDir, () => Date.parse('2026-12-29T06:21:00.000Z'));
    run1.hooks.handle({ session_id: SID, hook_event_name: 'Stop', cwd: CWD });
    const run2 = agentRun(home, claudeDir);
    await run2.scanTwice();

    const acks: Array<{ id: string; status: string; extra?: Record<string, unknown> }> = [];
    const ack = (id: string, status: string, extra?: Record<string, unknown>) => acks.push({ id, status, ...(extra ? { extra } : {}) });
    const woken: Array<{ sid: string; cwd: string; text: string }> = [];
    const wake = {
      isRunning: () => false,
      run: (sid: string, cwd: string, item: { text: string }) => void woken.push({ sid, cwd, text: item.text }),
    };
    const router = new CommandRouter({
      registry: run2.registry,
      managed: new ManagedSessions(run2.registry, (() => undefined) as never, () => undefined, ack as never),
      observed: new ObservedInstructions(run2.registry, ack as never),
      policy: () => ({ projects: [], folderAccess: 'allowed', observedInstructions: true, shareAttachments: false, remoteApproval: false }),
      ack: ack as never,
      wake: wake as never,
    });
    const c = createEvent(
      'command.execute',
      { commandId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString(), commandType: 'instruction', text: 'pong?' },
      { sessionId: SID },
    ) as unknown as Extract<BackendToAgent, { eventType: 'command.execute' }>;
    await router.handle(c);
    expect(acks.find((a) => a.extra?.['error'] === 'hooks_not_connected')).toBeUndefined();
    expect(woken).toEqual([{ sid: SID, cwd: CWD, text: 'pong?' }]);
  });

  it('a session that ends is forgotten', () => {
    const { home, claudeDir } = setup();
    const run = agentRun(home, claudeDir);
    run.hooks.handle({ session_id: SID, hook_event_name: 'SessionStart', cwd: CWD, source: 'startup' });
    expect(run.hooked.get(SID)).toBeDefined();
    run.hooks.handle({ session_id: SID, hook_event_name: 'SessionEnd', cwd: CWD, reason: 'exit' });
    expect(new HookedSessions(home).get(SID)).toBeUndefined();
  });
});

describe('hooked-sessions.json', () => {
  it('survives a restart, is pruned by age and bounded in size', () => {
    const home = tmp('pa-hooked-');
    let now = Date.parse('2027-01-01T00:00:00Z');
    const a = new HookedSessions(home, () => now);
    a.seen('old', 'C:\\a');
    now += 15 * 24 * 60 * 60_000; // older than two weeks by the time it is read again
    for (let i = 0; i < 205; i++) a.seen(`s${i}`, 'C:\\b', 1000 + i);
    const b = new HookedSessions(home, () => now);
    expect(b.get('old')).toBeUndefined();
    expect(b.get('s0')).toBeUndefined(); // the oldest of 205 went
    expect(b.get('s204')).toMatchObject({ cwd: 'C:\\b', pid: 1204, at: now });
    const raw = JSON.parse(readFileSync(path.join(home, 'hooked-sessions.json'), 'utf8')) as unknown[];
    expect(raw).toHaveLength(200);
  });

  it('without a process start time, only the same pid counts', () => {
    const h = new HookedSessions(tmp('pa-hooked-'));
    h.seen('x', 'C:\\x', 42);
    expect(h.hookedDuring('x', { pid: 42 })).toBe(true);
    expect(h.hookedDuring('x', { pid: 43 })).toBe(false);
    h.seen('y', 'C:\\y');
    expect(h.hookedDuring('y', { pid: 42 })).toBe(false);
  });

  it('reads the home a hook command sends to, in any spelling', async () => {
    const home = 'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent';
    const cmd = relayCommand('node', 'C:\\x\\hook-relay.js', home);
    expect(hookCommandHome(cmd)).toBe(hookCommandHome(relayCommand('node', 'y', 'C:/Users/tester/AppData/Roaming/PocketAgent')));
    expect(hookCommandHome('node something-else.js --home "C:/x"')).toBeNull();
    const f = path.join(tmp('pa-tr-'), 't.jsonl');
    writeFileSync(f, '{"partial', 'utf8');
    expect(await transcriptShowsOurHooks(f, home, 0)).toBe(false);
    expect(await transcriptShowsOurHooks(path.join(path.dirname(f), 'missing.jsonl'), home, 0)).toBe(false);
  });
});
