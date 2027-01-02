// The supervisor process: `node supervisor.js [--home <dir>]`, started and kept alive by the OS
// (Task Scheduler on Windows, also for WSL). See supervisor.ts for what it does.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pidFileAgent, spawnBackground, writePidFile } from './background.js';
import { readDesiredState } from './desired-state.js';
import { ensureGuardianTask } from './guardian/install.js';
import { InstanceLock, queryLock } from './instance-lock.js';
import { callLocalAgent } from './local-client.js';
import { agentHome } from './paths.js';
import { killTree } from './proc.js';
import { memoryPressure, Supervisor } from './supervisor.js';
import { readSupervisorConfig, supervisorLogFile } from './supervisor-config.js';

const SUPERVISOR_EXIT_RELAUNCH = 75;
const TICK_MS = 3_000;
const MAX_LOG = 1024 * 1024;

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const home = path.resolve(argValue('--home') ?? agentHome());
  mkdirSync(home, { recursive: true });
  const logPath = supervisorLogFile(home);
  const log = (level: 'info' | 'warn' | 'error', msg: string) => {
    try {
      if (existsSync(logPath) && statSync(logPath).size > MAX_LOG) renameSync(logPath, `${logPath}.1`);
      appendFileSync(logPath, `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`);
    } catch {
      /* logging must never stop supervision */
    }
  };
  for (const s of [process.stdout, process.stderr]) s.on('error', () => undefined);
  process.on('uncaughtException', (e) => log('error', `supervisor: ${e.stack ?? e.message}`));
  process.on('unhandledRejection', (e) => log('error', `supervisor: ${String((e as Error)?.stack ?? e)}`));

  const cfg0 = readSupervisorConfig(home);
  const got = await InstanceLock.acquire(home, 'supervisor', cfg0?.version ?? '0');
  if (!('lock' in got)) return; // another supervisor runs for this home
  const lock = got.lock;
  log('info', `supervisor started (PID ${process.pid}, home ${home})`);

  const self = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const selfStamp = () => {
    try {
      return statSync(self).mtimeMs;
    } catch {
      return 0;
    }
  };
  const started = selfStamp();
  const stateFile = path.join(home, 'supervisor-state.json');
  const readState = (): { handledRestart?: string } => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8')) as { handledRestart?: string };
    } catch {
      return {};
    }
  };

  const memNow = () => memoryPressure(os.freemem(), os.totalmem());
  const sup = new Supervisor({
    now: Date.now,
    log,
    // Short of memory, the agent gets longer to answer each check (paging is slow, not a hang).
    agentLock: () => queryLock(home, 'agent', memNow().under ? 10_000 : 2_000),
    memory: () => memNow(),
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    paired: () => {
      try {
        const c = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')) as { revokedAt?: string };
        if (c.revokedAt) return false;
      } catch {
        return false;
      }
      return existsSync(path.join(home, process.platform === 'win32' ? 'credentials.dpapi' : 'credentials'));
    },
    desired: () => readDesiredState(home),
    spawnAgent: async () => {
      const cfg = readSupervisorConfig(home);
      if (!cfg || !existsSync(cfg.cliPath))
        throw new Error(`agent not found at ${cfg?.cliPath ?? '(not configured)'}`);
      const pid = spawnBackground(home, cfg.cliPath, cfg.nodePath, {
        cwd: home,
        env: { ...cfg.env, POCKET_AGENT_HOME: home, POCKET_AGENT_SUPERVISED: '1' },
      });
      await writePidFile(home, pid);
      return pid;
    },
    requestShutdown: () =>
      // A restart: chats in session hosts keep running for the new agent.
      callLocalAgent(home, 'POST', '/shutdown', { keepChats: true })
        .then((r) => r.status >= 200 && r.status < 300)
        .catch(() => false),
    killTree: (pid) => killTree(pid),
    hungAgentPid: () => pidFileAgent(home),
    handledRestart: {
      get: () => readState().handledRestart ?? null,
      set: (id) => {
        try {
          writeFileSync(stateFile, JSON.stringify({ ...readState(), handledRestart: id }));
        } catch (e) {
          log('warn', `could not save supervisor state: ${(e as Error).message}`);
        }
      },
    },
    selfChanged: () => !!started && selfStamp() !== started,
  });

  let last = '';
  const stop = () => {
    lock.release();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // The other half of the mutual watch (see guardian/install.ts): the Guardian's task, if the user
  // turned the Guardian on and it went missing. Once a minute; never its code or its process.
  let guardianCheck = 0;
  const checkGuardian = async () => {
    const d = readDesiredState(home);
    if (d.state === 'stopped' && d.reason && ['disconnect', 'uninstall', 'revoked'].includes(d.reason)) return;
    const r = await ensureGuardianTask(home).catch((e: Error) => {
      log('warn', `guardian task check: ${e.message}`);
      return 'ok' as const;
    });
    if (r === 'restored') log('info', 'the Guardian task was missing: put back and started');
  };
  for (;;) {
    if (Date.now() - guardianCheck >= 60_000) {
      guardianCheck = Date.now();
      await checkGuardian();
    }
    const r = await sup.tick().catch((e: Error) => {
      log('error', `supervisor tick: ${e.message}`);
      return 'idle' as const;
    });
    if (r === 'exit') {
      log('info', 'supervisor code changed on disk: exiting so the new one starts');
      lock.release();
      process.exit(SUPERVISOR_EXIT_RELAUNCH);
    }
    if (r !== last && r !== 'starting') log('info', `state: ${r}`);
    last = r;
    await new Promise((res) => setTimeout(res, TICK_MS));
  }
}

void main();
