// Regression tests for the 27 Dec 2026 incident (3.18.3). On a PC out of memory the supervisor
// killed the runtime as hung; the new runtime started so slowly that its process scan saw the
// hosted chats before they were picked up, then ended them ("Session ended (process exited)").
// Their output was then dropped (and its host lines acknowledged), and their next messages were
// refused as "busy" (session_running). Unit level here; real hosts in incident-2026-12-27-hosts.test.ts.
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalAsks } from '../src/approval-journal.js';
import type { LockState } from '../src/instance-lock.js';
import { ClaudeDiscovery } from '../src/providers/claude-code/discovery.js';
import { HostAcker, SETTLE_TICKS } from '../src/session-host/acks.js';
import { removeStaleEnvFiles } from '../src/session-host/protocol.js';
import { SessionRegistry, type SessionEventOut, type SessionInfo } from '../src/sessions/registry.js';
import { memoryPressure, Supervisor, type SupervisorDeps } from '../src/supervisor.js';
// @ts-expect-error: plain ESM script without types
import { mayStart, planConcurrency, suiteMemoryMb } from '../scripts/e2e-resources.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'pa-incident-'));
  dirs.push(d);
  return d;
};

const chat = (id: string, status: SessionInfo['status'] = 'Running'): SessionInfo => ({
  externalSessionId: id,
  provider: 'claude-code',
  mode: 'managed',
  projectPath: 'C:\\work\\p',
  status,
  capabilities: { monitor: true, remoteApproval: true, instructBetweenTurns: true, instructAnytime: false, interrupt: true },
  metadata: { entrypoint: 'pocket-agent' },
});

function recorder() {
  const events: SessionEventOut[] = [];
  const registry = new SessionRegistry((e) => events.push(e));
  const types = () => events.map((e) => `${e.eventType}:${e.sessionId}`);
  return { events, registry, types };
}

describe('a hosted chat is never ended by the process scan (the race of 27 Dec 2026)', () => {
  it('replays the incident: seen by the scan before the pick-up, then picked up: not ended', async () => {
    // Claude Code's own session file for the hosted chat, its process alive.
    const dir = tmp();
    writeFileSync(path.join(dir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'c1', cwd: 'C:\\work\\p', status: 'busy' }));
    const { registry, types } = recorder();
    const owned = new Set<string>();
    registry.isOwned = (id) => owned.has(id);
    // The 3.18.2 wiring: the scan only knows chats already picked up (none yet: a slow start).
    const disc = new ClaudeDiscovery(dir, registry, {
      isManaged: (id) => owned.has(id),
      hooksInstalled: () => true,
      alive: () => true,
    });
    await disc.scan(); // 12:14:43 (candidate)
    await disc.scan(); // 12:14:53 announced as an editor session
    expect(types()).toEqual(['agent.session.started:c1']);
    // 12:14:57: picked up (re-attached) by the managed runtime.
    owned.add('c1');
    registry.announce(chat('c1'), 'managed');
    await disc.scan(); // 12:15:05: in 3.18.2 this ended the chat ("process exited")
    await disc.scan();
    expect(types().filter((t) => t.startsWith('agent.session.ended'))).toEqual([]);
    expect(registry.has('c1')).toBe(true);
  });

  it('with the 3.18.3 wiring the scan never even announces a claimed chat', async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, '4242.json'), JSON.stringify({ pid: 4242, sessionId: 'c1', cwd: 'C:\\work\\p', status: 'busy' }));
    const { registry, types } = recorder();
    const claimed = new Set(['c1']); // claimHosted(): from the host records, before any scan
    const disc = new ClaudeDiscovery(dir, registry, { isManaged: (id) => claimed.has(id), hooksInstalled: () => true, alive: () => true });
    for (let i = 0; i < 4; i++) await disc.scan();
    expect(types()).toEqual([]);
  });

  it('an observer may still end what no runtime owns; the owner always may', () => {
    const { registry } = recorder();
    const owned = new Set(['c1']);
    registry.isOwned = (id) => owned.has(id);
    registry.announce({ ...chat('ed'), mode: 'observed' }, 'discovery', { pid: 1 });
    registry.announce(chat('c1'), 'managed');
    expect(registry.end('ed', 'process_exited', { by: 'observer' })).toBe(true);
    expect(registry.end('c1', 'process_exited', { by: 'observer' })).toBe(false);
    expect(registry.end('c1', 'completed')).toBe(true); // the runtime ends its own chat
  });
});

describe('output of a running chat is never dropped, and never acknowledged before it is stored', () => {
  it('a chat missing from the live sessions while it runs is announced again before its event', () => {
    const { registry, events } = recorder();
    const owned = new Set(['c1']);
    registry.isOwned = (id) => owned.has(id);
    registry.announce(chat('c1'), 'managed');
    // Something removed it (as the scan did on 27 Dec) while the chat still runs.
    (registry as unknown as { sessions: Map<string, unknown> }).sessions.delete('c1');
    registry.event('c1', 'agent.output', { role: 'assistant', text: 'still here' });
    expect(events.slice(-2).map((e) => e.eventType)).toEqual(['agent.session.started', 'agent.output']);
    expect(registry.dropped).toBe(0);
  });

  it('an event that cannot be sent holds its host line (and every later one) back', () => {
    const { registry } = recorder();
    const sent: number[] = [];
    let t = 0;
    const acker = new HostAcker('h#1', (s) => void sent.push(s), () => t, 1000);
    registry.onKeyHandled = (k) => acker.handled(Number(k.split('#')[2]));
    registry.onKeyedEvent = (k, id) => acker.eventMade(Number(k.split('#')[2]), id);
    registry.onDroppedKeyed = (k) => acker.hold(Number(k.split('#')[2]));
    registry.announce(chat('c1'), 'managed');
    registry.isOwned = (id) => id === 'c1';
    // line 1 for the known chat: stored, acknowledged
    acker.deliveredLine(1);
    let id1 = '';
    registry.onKeyedEvent = (k, id) => {
      id1 = id;
      acker.eventMade(Number(k.split('#')[2]), id);
    };
    registry.withEventKey('h#1#1', () => registry.event('c1', 'agent.output', { role: 'assistant', text: 'a' }));
    // line 2 for a chat nobody owns: cannot be sent
    acker.deliveredLine(2);
    registry.withEventKey('h#1#2', () => registry.event('ghost', 'agent.output', { role: 'assistant', text: 'b' }));
    acker.deliveredLine(3);
    registry.withEventKey('h#1#3', () => undefined);
    acker.serverAcked(id1);
    t = 10_000;
    for (let i = 0; i <= SETTLE_TICKS; i++) acker.flush();
    expect(sent).toEqual([1]); // never 2 or 3: the next runtime gets them again
    expect(acker.holding).toBe(true);
  });

  it('a runtime that barely runs (paged out) does not acknowledge on wall time alone', () => {
    const sent: number[] = [];
    let t = 0;
    const acker = new HostAcker('h#1', (s) => void sent.push(s), () => t, 1500);
    acker.deliveredLine(1); // a line that makes no event, not handled yet
    t = 60_000; // a minute passed while the process was starved
    acker.flush();
    expect(sent).toEqual([]);
    for (let i = 0; i < SETTLE_TICKS; i++) acker.flush();
    expect(sent).toEqual([1]); // only after the event loop really turned
  });
});

describe('supervisor recovery is memory-aware, bounded, and still recovers real hangs', () => {
  function world(mem: { under: boolean }) {
    const w = { t: 1_000_000, lock: { state: 'unresponsive' } as LockState, killed: [] as number[], alive: false, logs: [] as string[] };
    const deps: SupervisorDeps = {
      now: () => w.t,
      log: (_l, m) => void w.logs.push(m),
      agentLock: async () => w.lock,
      paired: () => true,
      desired: () => ({ state: 'running', at: '' }) as ReturnType<SupervisorDeps['desired']>,
      spawnAgent: async () => 200,
      requestShutdown: async () => true,
      killTree: async (pid) => {
        w.killed.push(pid);
        if (!w.alive) w.lock = { state: 'free' };
      },
      hungAgentPid: async () => 77,
      handledRestart: { get: () => null, set: () => undefined },
      memory: () => ({ freeMb: mem.under ? 150 : 8000, totalMb: 16000, under: mem.under }),
      alive: () => w.alive,
    };
    return { w, deps };
  }

  it('no memory pressure: a hang is killed after 60 s, as before', async () => {
    const { w, deps } = world({ under: false });
    const s = new Supervisor(deps, { hangMs: 60_000 });
    expect(await s.tick()).toBe('running');
    w.t += 61_000;
    expect(await s.tick()).toBe('killed-hung');
    expect(w.killed).toEqual([77]);
    expect(w.logs.at(-1)).toContain('8000 MB of 16000 MB');
  });

  it('memory pressure (the incident: ~150 MB free): waits, logs why, then kills at the bound', async () => {
    const { w, deps } = world({ under: true });
    const s = new Supervisor(deps, { hangMs: 60_000, maxGraceMs: 240_000 });
    await s.tick();
    w.t += 65_000; // the 12:13:47 kill would have happened here
    expect(await s.tick()).toBe('waiting-memory');
    expect(w.killed).toEqual([]);
    expect(w.logs.at(-1)).toMatch(/short of memory.*150 MB of 16000 MB.*waiting up to 240s/);
    w.t += 100_000;
    expect(await s.tick()).toBe('waiting-memory');
    w.t += 80_000; // 245 s: a genuine hang under pressure still recovers
    expect(await s.tick()).toBe('killed-hung');
    expect(w.killed).toEqual([77]);
  });

  it('an agent that answers again during the grace is left alone', async () => {
    const { w, deps } = world({ under: true });
    const s = new Supervisor(deps, { hangMs: 60_000 });
    await s.tick();
    w.t += 90_000;
    expect(await s.tick()).toBe('waiting-memory');
    w.lock = { state: 'held', info: { role: 'agent', pid: 77, version: '1', since: 0 } } as LockState;
    expect(await s.tick()).toBe('running');
    expect(w.killed).toEqual([]);
  });

  it('a kill that does not take is tried again at once (12:11:02 on 27 Dec)', async () => {
    const { w, deps } = world({ under: false });
    w.alive = true;
    const s = new Supervisor(deps, { hangMs: 60_000 });
    await s.tick();
    w.t += 61_000;
    expect(await s.tick()).toBe('killed-hung');
    expect(w.logs.at(-1)).toContain('did not end; trying again');
    w.alive = false;
    w.t += 2_000;
    expect(await s.tick()).toBe('killed-hung');
    expect(w.killed).toEqual([77, 77]);
  });

  it('memoryPressure: the incident counts as pressure, a normal PC does not', () => {
    expect(memoryPressure(150 * 2 ** 20, 16_076 * 2 ** 20).under).toBe(true);
    expect(memoryPressure(497 * 2 ** 20, 16_076 * 2 ** 20).under).toBe(true);
    expect(memoryPressure(4_000 * 2 ** 20, 16_076 * 2 ** 20).under).toBe(false);
  });
});

describe('expired approvals are never replayed', () => {
  it('a request keeps its first deadline across restarts (kept on disk)', () => {
    const home = tmp();
    let t = 1_000;
    const a = new ApprovalAsks(home, () => t);
    expect(a.firstAsked('perm:c1:tu1')).toBe(1_000);
    t = 900_000;
    expect(new ApprovalAsks(home, () => t).firstAsked('perm:c1:tu1')).toBe(1_000); // a new runtime
    a.done('perm:c1:tu1');
    expect(new ApprovalAsks(home, () => t).firstAsked('perm:c1:tu1')).toBe(900_000);
  });
});

describe('secrets in session-host environment files', () => {
  it('old environment files are removed; one a host is starting with is kept', () => {
    const home = tmp();
    const hosts = path.join(home, 'hosts');
    fs.mkdirSync(hosts, { recursive: true });
    writeFileSync(path.join(hosts, 'claude-old.env.json'), '{"SECRET":"x"}');
    const old = Date.now() - 10 * 60_000;
    fs.utimesSync(path.join(hosts, 'claude-old.env.json'), old / 1000, old / 1000);
    writeFileSync(path.join(hosts, 'claude-new.env.json'), '{}');
    writeFileSync(path.join(hosts, 'claude-old.json'), '{}');
    expect(removeStaleEnvFiles(home)).toBe(1);
    expect(fs.readdirSync(hosts).sort()).toEqual(['claude-new.env.json', 'claude-old.json']);
  });
});

describe('e2e runner resource limits', () => {
  it('the incident setup (3 real suites with a live agent on a 16 GB PC) runs one at a time', () => {
    expect(planConcurrency({ requested: 3, freeMb: 9000, reserveMb: 3072, perSuiteMb: 2250, livePc: true })).toBe(1);
    expect(planConcurrency({ requested: 3, freeMb: 9000, reserveMb: 3072, perSuiteMb: 2250, livePc: false })).toBe(2);
    expect(planConcurrency({ requested: 4, freeMb: 30000, reserveMb: 3072, perSuiteMb: 1500, livePc: false })).toBe(4);
    expect(planConcurrency({ requested: 3, freeMb: 9000, reserveMb: 3072, perSuiteMb: 2250, livePc: true, allowLivePc: true })).toBe(2);
  });

  it('a suite only starts when it fits above the reserve', () => {
    expect(mayStart({ freeMb: 400, reserveMb: 3072, needMb: suiteMemoryMb('delivery-e2e', { api: true, timing: 'real' }) })).toBe(false);
    expect(mayStart({ freeMb: 6000, reserveMb: 3072, needMb: suiteMemoryMb('session-host-e2e') })).toBe(true);
  });
});
