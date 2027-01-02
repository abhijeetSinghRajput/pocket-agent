// The Guardian process: `node guardian.js --home <dir>`, started and kept alive by its own Task
// Scheduler task, from its own copy of its code (see paths.ts). Node built-ins only. It works with
// no network: its recovery is local; health reporting is read-only (G1). See brain.ts for the rules.
import { createHash, type KeyObject } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { readDesiredState, resumeStarts, setDesiredStopped } from '../desired-state.js';
import { liveHosts } from '../session-host/protocol.js';
import { callLocalAgent } from '../local-client.js';
import { InstanceLock, queryLock, type LockState } from '../instance-lock.js';
import { readIntent, setIntent } from '../intent.js';
import { processTable } from '../proc.js';
import { ScheduledTask } from '../scheduled-task.js';
import { readSupervisorConfig, supervisorScript } from '../supervisor-config.js';
import {
  decide,
  observe,
  TIMING,
  verifiedBackup,
  type Action,
  type BackupView,
  type LockView,
  type Memory,
  type Snapshot,
} from './brain.js';
import { checkTaskAction, taskTrust, testOverridesAllowed } from './trust.js';
import { readGuardianConfig, type GuardianConfig } from './config.js';
import { packageFingerprint, packageVersion } from './fingerprint.js';
import {
  guardianEventsFile,
  guardianHealthFile,
  guardianLogFile,
  guardianMemoryFile,
  guardianRecoveryFile,
  guardianSlotDir,
  packagePaths,
} from './paths.js';
import { readRecovery, runRollback, startRollback, versionRuns } from './rollback.js';
import {
  GUARDIAN_HEARTBEAT_MS,
  guardianKeyFile,
  guardianPublicKeyFile,
  RevocationLatch,
  guardianKeyRegistered,
  guardianRegisteredFile,
  loadGuardianKey,
  MutedChannel,
  resetGuardianKey,
  sendHeartbeat,
  signHeartbeat,
} from './identity.js';
import type { GuardianHealth } from '@pocket-agent/protocol';
import { GuardianActions } from './actions.js';
import { actionKeys } from './action-keys.js';

export const GUARDIAN_VERSION = '1.2.2';
const MAX_LOG = 512 * 1024;
const arg = (n: string) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
/**
 * Shorter waits, for tests only: <home>/guardian/test-timing.json (or the environment variable)
 * with any of TIMING's fields and tickMs. Nothing in Pocket Agent writes it; the defaults are the
 * design's.
 */
const overrideLoaded = ((): {
  value: Partial<typeof TIMING> & { tickMs?: number };
  ignored: string | null;
} => {
  const home = path.resolve(arg('--home') ?? '');
  const file = path.join(home, 'guardian', 'test-timing.json');
  const env = process.env['POCKET_AGENT_GUARDIAN_TIMING'];
  const present =
    env !== undefined ? 'POCKET_AGENT_GUARDIAN_TIMING' : existsSync(file) ? 'test-timing.json' : null;
  if (!present) return { value: {}, ignored: null };
  // Only a Guardian reporting to a loopback API (a test on this PC) honours them.
  if (!testOverridesAllowed(home)) return { value: {}, ignored: present };
  try {
    return {
      value: JSON.parse(env ?? readFileSync(file, 'utf8')) as Partial<typeof TIMING> & { tickMs?: number },
      ignored: null,
    };
  } catch {
    return { value: {}, ignored: null };
  }
})();
const override = overrideLoaded.value;
const timing = { ...TIMING, ...override };
const TICK_MS = override.tickMs ?? 30_000;

function appendCapped(file: string, line: string): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_LOG) renameSync(file, `${file}.1`);
    appendFileSync(file, line);
  } catch {
    /* never stop for logging */
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}

const lockView = (l: LockState): LockView =>
  l.state === 'held' ? { state: 'held', pid: l.info.pid, version: l.info.version } : { state: l.state };

const sha = (file: string) => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
};

/** Fingerprints are cached by the files' size and time (re-reading the package every tick costs). */
const prints = new Map<string, { key: string; value: string | null }>();
function cachedPrint(dir: string): string | null {
  const stamp = (p: string) => {
    try {
      const s = statSync(p);
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return '-';
    }
  };
  const key = [
    stamp(path.join(dir, 'package.json')),
    stamp(path.join(dir, 'dist', 'cli.js')),
    stamp(path.join(dir, 'dist')),
    stamp(path.join(dir, 'node_modules', '.package-lock.json')),
  ].join('|');
  const hit = prints.get(dir);
  if (hit?.key === key) return hit.value;
  const value = packageFingerprint(dir);
  prints.set(dir, { key, value });
  return value;
}

async function main(): Promise<void> {
  const home = path.resolve(arg('--home') ?? '');
  const cfg0 = readGuardianConfig(home);
  if (!cfg0) return; // not installed (or its config is gone): nothing to guard
  let cfg: GuardianConfig = cfg0;
  const log = (level: 'info' | 'warn' | 'error', msg: string) =>
    appendCapped(
      guardianLogFile(home),
      `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`,
    );
  const event = (kind: string, detail: Record<string, unknown> = {}) =>
    appendCapped(
      guardianEventsFile(home),
      `${JSON.stringify({ at: new Date().toISOString(), kind, ...detail })}\n`,
    );
  for (const s of [process.stdout, process.stderr]) s.on('error', () => undefined);
  process.on('uncaughtException', (e) => log('error', `guardian: ${e.stack ?? e.message}`));
  process.on('unhandledRejection', (e) => log('error', `guardian: ${String((e as Error)?.stack ?? e)}`));

  const got = await InstanceLock.acquire(home, 'guardian', GUARDIAN_VERSION);
  if (!('lock' in got)) return; // another Guardian guards this home
  const lock = got.lock;
  log('info', `guardian ${GUARDIAN_VERSION} started (PID ${process.pid}, home ${home})`);
  if (overrideLoaded.ignored)
    log(
      'warn',
      `${overrideLoaded.ignored} ignored: test overrides are honoured only when the API is a loopback URL`,
    );

  let mem: Memory = { starts: [], bad: [] };
  try {
    mem = { ...mem, ...(JSON.parse(readFileSync(guardianMemoryFile(home), 'utf8')) as Memory) };
  } catch {
    /* first run */
  }
  const remember = () => writeJson(guardianMemoryFile(home), mem);
  /** Session hosts that really run (process alive, pipe held), not their info files: a crashed one leaves its file. */
  const liveHostCount = () =>
    liveHosts(home).then(
      (h) => h.length,
      () => 0,
    );
  const supTask = () => new ScheduledTask(cfg.supervisorTask);
  const ourSupervisor = path.join(guardianSlotDir(home, cfg.slot), 'supervisor.js');
  let lastTick = Date.now();
  let checkedRuns: boolean | undefined;

  const snapshot = async (): Promise<Snapshot> => {
    cfg = readGuardianConfig(home) ?? cfg;
    const { pkgDir, cliPath } = packagePaths(cfg.prefix);
    const desired = readDesiredState(home);
    const [agent, supervisor] = await Promise.all([queryLock(home, 'agent'), queryLock(home, 'supervisor')]);
    const supDown = supervisor.state === 'free';
    const scriptHash = supDown ? sha(supervisorScript(home)) : null;
    const known = [sha(path.join(pkgDir, 'dist', 'supervisor.js')), sha(ourSupervisor)].filter(Boolean);
    const paused = !!desired.pauseUntil && Date.parse(desired.pauseUntil) > Date.now();
    const backupsRoot = path.dirname(pkgDir);
    const backups: BackupView[] = [];
    try {
      for (const n of readdirSync(backupsRoot)) {
        if (!/^pocket-agent\.previous(-\d+)?$/.test(n)) continue;
        const dir = path.join(backupsRoot, n);
        backups.push({ dir, exists: true, version: packageVersion(dir), fingerprint: cachedPrint(dir) });
      }
    } catch {
      /* no prefix */
    }
    let updateRunning = false;
    if (paused) {
      const table = await processTable();
      updateRunning = table.some(
        (p) =>
          p.pid !== process.pid &&
          ((/cli\.js"?\s+update(\s|$)/.test(p.cmd) && p.cmd.includes(cfg.prefix)) ||
            (/npm-cli\.js/.test(p.cmd) && /\binstall\b/.test(p.cmd) && /pocket-agent/.test(p.cmd))),
      );
    }
    const paired = (() => {
      try {
        const c = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')) as { revokedAt?: string };
        if (c.revokedAt) return false;
      } catch {
        return false;
      }
      return existsSync(path.join(home, process.platform === 'win32' ? 'credentials.dpapi' : 'credentials'));
    })();
    return {
      now: Date.now(),
      intent: readIntent(home),
      desired: {
        state: desired.state,
        ...(desired.reason ? { reason: desired.reason } : {}),
        ...(desired.pauseUntil ? { pauseUntil: desired.pauseUntil } : {}),
      },
      paired,
      agent: lockView(agent),
      supervisor: lockView(supervisor),
      // Asking Task Scheduler costs a process: only when the supervisor is down.
      supervisorTask: supDown ? await supTask().status() : { installed: true },
      supervisorScriptOk: !supDown || (!!scriptHash && known.includes(scriptHash)),
      installed: {
        exists: existsSync(cliPath),
        version: packageVersion(pkgDir),
        fingerprint: cachedPrint(pkgDir),
        ...(checkedRuns !== undefined ? { runs: checkedRuns } : {}),
      },
      backups,
      updateRunning,
      updateLocked: (await queryLock(home, 'update')).state !== 'free',
      recoveryPending: existsSync(guardianRecoveryFile(home)),
    };
  };

  // Hosted chats the runtime doesn't show (27 Dec 2026: 3 hosts, "No live sessions", nothing said
  // so). Checked in the background at most once a minute; never slows a recovery tick, and a
  // runtime that doesn't answer is the hang check's business, not this one's.
  let chatsNote: string | undefined;
  let chatsCheckedAt = 0;
  const refreshChats = () => {
    if (Date.now() - chatsCheckedAt < 60_000) return;
    chatsCheckedAt = Date.now();
    void (async () => {
      const hosted = (await liveHosts(home).catch(() => []))
        .map((h) => (h.meta?.provider === 'claude-code' ? h.meta.chatId : undefined))
        .filter((id): id is string => !!id);
      const r = await callLocalAgent(home, 'GET', '/status', undefined, 5_000).catch(() => null);
      const chats = (r?.body as { chats?: { known?: string[] } } | null)?.chats;
      if (!r || r.status !== 200) return; // not answering: unknown, the last note stays
      if (!chats?.known) {
        chatsNote = undefined; // an older runtime: nothing to compare
        return;
      }
      const known = new Set(chats.known);
      const missing = hosted.filter((id) => !known.has(id)).length;
      const next = missing
        ? `${missing} of ${hosted.length} hosted chat(s) not shown by the runtime`
        : undefined;
      if (next !== chatsNote) log(next ? 'warn' : 'info', next ?? 'hosted chats and the runtime agree again');
      chatsNote = next;
    })().catch(() => undefined);
  };

  const health = (s: Snapshot, condition: string, note: string | undefined, hosts: number) => {
    refreshChats();
    note = [note, chatsNote].filter(Boolean).join('; ') || undefined;
    let diskFreeMb: number | null = null;
    try {
      const f = statfsSync(home);
      diskFreeMb = Math.round((f.bavail * f.bsize) / 1048576);
    } catch {
      /* unknown */
    }
    const h: GuardianHealth = {
      schema: 1,
      at: new Date(s.now).toISOString(),
      guardian: { version: GUARDIAN_VERSION, pid: process.pid },
      condition,
      ...(note ? { note } : {}),
      desired: s.desired,
      agent: s.agent,
      supervisor: s.supervisor,
      installed: { version: s.installed.version },
      lastKnownGood: mem.lkg ? { version: mem.lkg.version, at: new Date(mem.lkg.at).toISOString() } : null,
      sessionHosts: hosts,
      diskFreeMb,
    };
    writeJson(guardianHealthFile(home), h);
    lastHealth = h;
    return h;
  };

  // ── Read-only health to the API (G1b), with the Guardian's own key. Never awaited by recovery:
  // no network, a slow API or a refusal changes nothing in what the Guardian does locally.
  let key: KeyObject | null | undefined;
  const latch = new RevocationLatch();
  const muted = new MutedChannel();
  /** A new key pair is made and registered by the runtime once these files are gone. */
  const resetKeys = (why: string) => {
    resetGuardianKey(home);
    key = undefined;
    log('warn', `guardian key reset (${why}): the runtime will make and register a new one`);
    event('guardian-key-reset', { why });
  };
  /** The key, or null; a key file that is there but can't be read is reset (a muted channel otherwise). */
  const loadKey = async () => {
    const k = await loadGuardianKey(home);
    if (!k && existsSync(guardianKeyFile(home))) resetKeys('key.dpapi is unreadable');
    return k;
  };
  const replayed = (r: boolean) => {
    if (muted.observe(r)) resetKeys('the API keeps refusing this key as replayed');
  };
  /**
   * Confirmed: the PC was removed from the account, or its Guardian turned off in the app. Done
   * here even when the runtime can't run (it would do the same on its own connection).
   */
  const revoked = async (what: 'device' | 'guardian') => {
    if (what === 'device') {
      // As the runtime does on revocation: credentials are dead, nothing starts it again.
      for (const f of ['credentials.dpapi', 'credentials']) rmSync(path.join(home, f), { force: true });
      try {
        const file = path.join(home, 'config.json');
        const c = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        writeJson(file, { ...c, revokedAt: new Date().toISOString() });
      } catch {
        /* no config */
      }
      setDesiredStopped(home, 'revoked');
      log(
        'warn',
        'this PC was removed from its account: credentials removed, nothing will start Pocket Agent again',
      );
    } else {
      setIntent(home, { guardian: 'off' });
      log(
        'warn',
        'the Guardian was turned off in the app: turning itself off (only the app can allow it again)',
      );
    }
    event(what === 'device' ? 'device-revoked' : 'guardian-revoked');
    for (const f of [guardianKeyFile(home), guardianPublicKeyFile(home), guardianRegisteredFile(home)])
      rmSync(f, { force: true });
    await new ScheduledTask(cfg.guardianTask).remove().catch(() => false);
    remember();
    lock.release();
    process.exit(0);
  };
  const readPairing = (): { deviceId?: string; apiUrl?: string; revokedAt?: string } => {
    try {
      return JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')) as {
        deviceId?: string;
        apiUrl?: string;
      };
    } catch {
      return {};
    }
  };
  let beating = false;
  let nextBeat = 0;
  let lastHealth: GuardianHealth | null = null;
  let lastCondition = '';
  let lastOutcome = '';
  const beat = async (h: GuardianHealth) => {
    if (beating || (Date.now() < nextBeat && h.condition === lastCondition)) return;
    beating = true;
    try {
      if (!guardianKeyRegistered(home)) {
        nextBeat = Date.now() + GUARDIAN_HEARTBEAT_MS;
        return;
      }
      key ??= await loadKey();
      const conf = readPairing();
      const url = cfg.endpoints?.[0] ?? conf.apiUrl;
      if (!key || !conf.deviceId || !url) {
        nextBeat = Date.now() + 10 * GUARDIAN_HEARTBEAT_MS;
        return;
      }
      const r = await sendHeartbeat(
        url,
        signHeartbeat(key, conf.deviceId, h),
        fetch,
        actionKeys(home, (m) => log('warn', m)),
      );
      lastCondition = h.condition;
      replayed(r === 'replayed');
      // Sent or offline: the normal pace. Revoked: rarely (the runtime ends things). Unknown key:
      // reload it later (it may have been made again and registered).
      const verdict = latch.observe(r, Date.now());
      if (verdict) return void (await revoked(verdict));
      // Sent or offline: the normal pace. A first revocation answer: asked again a minute later to
      // be sure. Unknown key: reload it later (it may have been made again and registered).
      nextBeat =
        Date.now() +
        (r === 'revoked' || r === 'guardian-revoked'
          ? 70_000
          : (r === 'sent' || r === 'offline' || r === 'replayed' ? 1 : 10) * GUARDIAN_HEARTBEAT_MS);
      if (r === 'not-registered') {
        // The API doesn't know this key (removed, or never accepted): the runtime registers it again.
        key = undefined;
        rmSync(guardianRegisteredFile(home), { force: true });
      }
      if (r !== lastOutcome) log(r === 'sent' ? 'info' : 'warn', `health report: ${r}`);
      lastOutcome = r;
    } catch (e) {
      nextBeat = Date.now() + GUARDIAN_HEARTBEAT_MS;
      log('warn', `health report failed: ${(e as Error).message}`);
    } finally {
      beating = false;
    }
  };

  const act = async (a: Action, s: Snapshot): Promise<'exit' | void> => {
    switch (a.kind) {
      case 'exit':
        log('info', 'guardian turned off: exiting');
        return 'exit';
      case 'remove-self':
        log(
          'info',
          `Pocket Agent was ${a.reason === 'revoked' ? 'removed from the account' : a.reason === 'uninstall' ? 'uninstalled' : 'disconnected'}: removing the Guardian task and exiting`,
        );
        event('removed-self', { reason: a.reason });
        await new ScheduledTask(cfg.guardianTask).remove().catch(() => false);
        return 'exit';
      case 'record-lkg':
        mem.lkg = a.lkg;
        log('info', `last known good: ${a.lkg.version}`);
        event('last-known-good', { version: a.lkg.version });
        return;
      case 'restore-supervisor-script': {
        mem.lastScriptRestore = s.now;
        const { pkgDir } = packagePaths(cfg.prefix);
        const fromPkg = path.join(pkgDir, 'dist', 'supervisor.js');
        const source = s.installed.runs !== false && existsSync(fromPkg) ? fromPkg : ourSupervisor;
        if (!existsSync(source)) return void log('warn', 'no good supervisor code to restore');
        const target = supervisorScript(home);
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(source, `${target}.tmp`);
        renameSync(`${target}.tmp`, target);
        log(
          'info',
          `restored the supervisor's code from ${source === ourSupervisor ? "the Guardian's copy" : 'the installed package'}`,
        );
        event('restored-supervisor-script');
        return;
      }
      case 'register-supervisor-task': {
        mem.lastTaskRegister = s.now;
        if (!readSupervisorConfig(home))
          return void log(
            'warn',
            'supervisor task missing, and no supervisor.json for it to start the agent with',
          );
        const action = cfg.supervisorAction;
        // Only an action the runtime itself would write: a tampered guardian.json registers nothing.
        const chk = checkTaskAction(action, taskTrust(cfg));
        if (!chk.ok) return void log('warn', `supervisor task not registered: ${chk.reason}`);
        await supTask().install({ userId: cfg.userId, command: action.command, args: action.args });
        log('info', `re-registered the "${cfg.supervisorTask}" task`);
        event('registered-supervisor-task');
        return;
      }
      case 'run-supervisor-task':
        mem.lastTaskRun = s.now;
        log('info', `supervisor not running: asking Task Scheduler to start "${cfg.supervisorTask}"`);
        event('ran-supervisor-task');
        await supTask().runNow();
        return;
      case 'resume-starts':
        resumeStarts(home);
        log('info', 'an update was cut short and the installed version runs: automatic starts resumed');
        event('resumed-starts');
        return;
      case 'check-runs': {
        const { cliPath, pkgDir } = packagePaths(cfg.prefix);
        const v = packageVersion(pkgDir);
        checkedRuns = !!v && (await versionRuns(cfg.nodePath, cliPath, v));
        return;
      }
      case 'rollback': {
        log('warn', `rolling back ${a.from ?? 'the broken install'} → ${a.to.version}: ${a.why}`);
        event('rollback-started', { from: a.from, to: a.to.version, why: a.why });
        const j = startRollback(
          { home, prefix: cfg.prefix, nodePath: cfg.nodePath, log: (m) => log('info', m) },
          a.from,
          {
            dir: a.to.dir,
            version: a.to.version!,
            fingerprint: a.to.fingerprint!,
          },
        );
        await finishRollback(j);
        return;
      }
      case 'resume-recovery': {
        const j = readRecovery(home);
        if (!j) return;
        log('info', `finishing a rollback to ${j.to.version} (step ${j.step})`);
        await finishRollback(j);
        return;
      }
    }
  };

  const finishRollback = async (j: NonNullable<ReturnType<typeof readRecovery>>) => {
    const r = await runRollback(
      { home, prefix: cfg.prefix, nodePath: cfg.nodePath, log: (m) => log('info', m) },
      j,
    );
    if (r.ok) {
      mem.lastRollbackAt = Date.now();
      if (r.from && !mem.bad.includes(r.from)) mem.bad.push(r.from);
      event('rolled-back', { from: r.from, to: r.version });
    } else if (!existsSync(guardianRecoveryFile(home))) {
      mem.lastRollbackAt = Date.now();
      log('warn', `rollback not done: ${r.reason}`);
      event('rollback-not-done', { reason: r.reason });
    }
    installChanged();
  };
  /** What was seen before a rollback or reinstall says nothing about the version now installed. */
  const installChanged = () => {
    checkedRuns = undefined;
    delete mem.agentDownSince;
    mem.starts = [];
    remember();
  };

  // ── Remote actions (G2): their own loop, never awaited by recovery or heartbeats. Only when the
  // PC's owner turned them on here (intent), the key is registered and the PC is paired.
  const actions = new GuardianActions({
    home,
    guardianVersion: GUARDIAN_VERSION,
    cfg: () => readGuardianConfig(home) ?? cfg,
    identity: async () => {
      if (!guardianKeyRegistered(home)) return null;
      const conf = readPairing();
      const url = cfg.endpoints?.[0] ?? conf.apiUrl;
      const credentials = path.join(home, process.platform === 'win32' ? 'credentials.dpapi' : 'credentials');
      if (!conf.deviceId || !url || conf.revokedAt || !existsSync(credentials)) return null;
      key ??= await loadKey();
      return key ? { apiUrl: url, deviceId: conf.deviceId, key } : null;
    },
    log,
    event,
    // The same latch as heartbeats: only a confirmed revocation, acted on in one place.
    onAuth: async (o) => {
      const verdict = latch.observe(o, Date.now());
      if (verdict) await revoked(verdict);
    },
    freshHealth: async () => {
      const s = await snapshot();
      const d = decide(observe(mem, s, timing), s, timing);
      return health(s, d.condition, d.note, await liveHostCount());
    },
    heartbeatNow: () => {
      nextBeat = 0;
      if (lastHealth) void beat(lastHealth);
    },
    onSupervisorRepair: () => {
      mem.lastTaskRun = Date.now();
      mem.lastTaskRegister = Date.now();
    },
    lastKnownGood: () => mem.lkg?.version ?? null,
    onReplayed: replayed,
    // Repairs (G3): the verified last known good backup, and the memory after a changed install.
    rollbackTarget: async () => {
      const b = verifiedBackup(await snapshot(), mem);
      return b?.version && b.fingerprint
        ? { dir: b.dir, version: b.version, fingerprint: b.fingerprint }
        : null;
    },
    onRollback: (r) => {
      mem.lastRollbackAt = Date.now();
      if (r.from && !mem.bad.includes(r.from)) mem.bad.push(r.from);
      installChanged();
    },
    onInstallChanged: installChanged,
    ...(cfg.npmRegistry ? { npmRegistry: cfg.npmRegistry } : {}),
  });
  void actions.run().catch((e: Error) => log('error', `remote actions stopped: ${e.message}`));

  let last = '';
  for (;;) {
    const started = Date.now();
    try {
      // Back from sleep: what was "down since" before is not evidence of anything now.
      if (started - lastTick > Math.max(3 * TICK_MS, 120_000)) {
        delete mem.agentDownSince;
        delete mem.supervisorDownSince;
        delete mem.pausedSince;
        mem.starts = [];
      }
      lastTick = started;
      let s = await snapshot();
      mem = observe(mem, s, timing);
      let d = decide(mem, s, timing);
      if (d.actions.some((a) => a.kind === 'check-runs')) {
        await act({ kind: 'check-runs' }, s);
        s = await snapshot();
        d = decide(mem, s, timing);
      }
      for (const a of d.actions) {
        if (a.kind === 'check-runs') continue;
        if ((await act(a, s)) === 'exit') {
          remember();
          lock.release();
          process.exit(0);
        }
      }
      if (!s.desired.pauseUntil) checkedRuns = undefined;
      const line = `${d.condition}${d.note ? ` (${d.note})` : ''}`;
      if (line !== last) log('info', `state: ${line}`);
      last = line;
      void beat(health(s, d.condition, d.note, await liveHostCount()));
      remember();
    } catch (e) {
      log('error', `guardian tick: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, Math.max(1_000, TICK_MS - (Date.now() - started))));
  }
}

void main();
