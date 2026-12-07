import { spawn, type ChildProcess } from 'node:child_process';
import { isInstallable, type InstallableAgent, type ProviderId } from '@pocket-agent/protocol';

/**
 * Installing a coding agent when the app asks. Each agent has its own adapter: the program its
 * official installer runs on this system. The commands are fixed here (never sent by the backend);
 * the backend only names which agent. Whether it worked is decided afterwards by the agent's own
 * detection, the same one that reports it to the app.
 */

/** One step an adapter runs: a program and its words, or (Windows npm) one shell line. */
export interface InstallStep {
  program: string;
  args: string[];
  /** Run through the shell (npm is a .cmd script on Windows). */
  shell?: boolean;
}

export interface InstallAdapter {
  provider: InstallableAgent;
  /** What to run on this system. */
  step(platform: NodeJS.Platform): InstallStep;
}

/** npm's global install; on Windows npm is a .cmd file, which only a shell runs. */
const npmGlobal =
  (pkg: string) =>
  (platform: NodeJS.Platform): InstallStep =>
    platform === 'win32'
      ? { program: `npm install -g ${pkg}`, args: [], shell: true }
      : { program: 'npm', args: ['install', '-g', pkg] };

export const INSTALLERS: Record<InstallableAgent, InstallAdapter> = {
  codex: { provider: 'codex', step: npmGlobal('@openai/codex') },
  // OpenCode moved from `opencode-ai` (1.x) to `@opencode/cli` (2.x, same maintainers).
  opencode: { provider: 'opencode', step: npmGlobal('@opencode/cli') },
  copilot: { provider: 'copilot', step: npmGlobal('@github/copilot') },
  // Cursor's own installer script, as its docs give it for each system.
  cursor: {
    provider: 'cursor',
    step: (platform) =>
      platform === 'win32'
        ? {
            program: 'powershell.exe',
            args: [
              '-NoProfile',
              '-ExecutionPolicy',
              'Bypass',
              '-Command',
              "irm 'https://cursor.com/install?win32=true' | iex",
            ],
          }
        : { program: 'bash', args: ['-c', 'curl https://cursor.com/install -fsS | bash'] },
  },
};

/** An install that takes longer than this is stopped (the app's command expires a bit later). */
export const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const TAIL = 2_000;

export type InstallResult = { ok: true } | { ok: false; error: string };

export type Spawner = (step: InstallStep) => ChildProcess;

const spawnStep: Spawner = (s) =>
  spawn(s.program, s.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: s.shell ?? false });

/**
 * Runs the agent's installer. Resolves ok when it exited cleanly; otherwise with a short reason
 * (the last line it printed), for the app to show.
 */
export function runInstaller(
  provider: ProviderId,
  opts: { platform?: NodeJS.Platform; spawn?: Spawner; timeoutMs?: number } = {},
): Promise<InstallResult> {
  if (!isInstallable(provider)) return Promise.resolve({ ok: false, error: 'install_not_supported' });
  const step = INSTALLERS[provider].step(opts.platform ?? process.platform);
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (r: InstallResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ChildProcess;
    try {
      child = (opts.spawn ?? spawnStep)(step);
    } catch (err) {
      return finish({ ok: false, error: `install_failed: ${(err as Error).message}`.slice(0, 300) });
    }
    const keep = (d: Buffer) => (out = (out + d.toString()).slice(-TAIL));
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: 'install_timed_out' });
    }, opts.timeoutMs ?? INSTALL_TIMEOUT_MS);
    child.on('error', (err) => finish({ ok: false, error: `install_failed: ${err.message}`.slice(0, 300) }));
    child.on('exit', (code) => {
      if (code === 0) return finish({ ok: true });
      const last = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .pop();
      finish({ ok: false, error: `install_failed: ${last ?? `exited with ${code}`}`.slice(0, 300) });
    });
  });
}
