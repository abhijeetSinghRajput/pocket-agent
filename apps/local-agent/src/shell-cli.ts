import { spawn } from 'node:child_process';
import type { Command } from 'commander';
import type { ShellOwner } from '@pocket-agent/protocol';
import { callLocalAgent } from './local-client.js';
import { agentHome } from './paths.js';
import { shellOwnerClaim } from './shell-owner-env.js';
import { detectShellKind, parseShellKind, shellLaunch, type ShellKind } from './shell-kind.js';
import type { ShellInfo } from './shells.js';

/**
 * `pocket-agent shell`: runs a long command through the running agent, so the user can watch its
 * live output on their phone (and stop it there). Agents are told to use it for long commands.
 *
 *   pocket-agent shell -- npm test            # runs it here, prints its output, exits with its code
 *   pocket-agent shell --detach -- <command>  # starts it and returns at once (prints its id)
 *   pocket-agent shell --tail <id>            # its latest output and status
 *   pocket-agent shell --stop <id>
 *   pocket-agent shell --list
 *   pocket-agent shell --shell bash -- <command>  # the shell it is written for (default: this terminal's)
 *
 * Without the agent running it still works: the command just runs here (not shown on the phone).
 */

type Read = { info: ShellInfo; offset: number; text: string; next: number };

const POLL_MS = 300;

/** One string from what came after `--`: a single argument as is, several joined (quoted if needed). */
export function commandFrom(words: string[]): string {
  if (words.length === 1) return words[0]!;
  return words.map((w) => (/[\s"]/.test(w) ? `"${w.replace(/"/g, '\\"')}"` : w)).join(' ');
}

function note(text: string): void {
  process.stderr.write(`[pocket-agent] ${text}\n`);
}

function describe(i: ShellInfo): string {
  const state =
    i.status === 'running'
      ? 'running'
      : i.status === 'exited'
        ? `exited${i.exitCode === null ? '' : ` (${i.exitCode})`}`
        : i.status;
  return `${i.shellId}  ${state.padEnd(12)} ${i.command.slice(0, 80)}`;
}

/** Runs the command here, without the agent (it isn't running). */
function runHere(command: string, detach: boolean, kind: ShellKind | undefined): void {
  const launch = shellLaunch(command, kind, process.platform, process.env);
  if (launch.note) note(launch.note);
  if (detach) {
    const child = spawn(launch.file, launch.args, {
      shell: launch.shell,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    note(`Pocket Agent isn't running, so this won't show on the phone. Started (PID ${child.pid ?? '?'}).`);
    return;
  }
  note("Pocket Agent isn't running, so this won't show on the phone.");
  const child = spawn(launch.file, launch.args, { shell: launch.shell, stdio: 'inherit' });
  child.on('close', (code) => process.exit(code ?? 1));
}

const scope = (owner: unknown, from?: number) => {
  const query = new URLSearchParams();
  if (owner !== undefined) query.set('owner', JSON.stringify(owner));
  if (from !== undefined) query.set('from', String(from));
  return query.size ? `?${query}` : '';
};

async function follow(home: string, id: string, owner?: ShellOwner): Promise<never> {
  let from = 0;
  for (;;) {
    const r = await callLocalAgent(home, 'GET', `/shells/${id}${scope(owner, from)}`).catch(() => null);
    if (!r || r.status !== 200) {
      note('Lost the connection to Pocket Agent; the command keeps running there.');
      process.exit(1);
    }
    const out = r.body as Read;
    if (out.text) process.stdout.write(out.text);
    from = out.next;
    if (out.info.status !== 'running' && out.next >= out.info.size) {
      process.exit(out.info.exitCode ?? (out.info.status === 'stopped' ? 130 : 0));
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

export function registerShellCommand(program: Command): void {
  program
    .command('shell')
    .description(
      'Run a long command so its live output shows on your phone: pocket-agent shell [--detach] -- <command>',
    )
    .argument('[command...]', 'the command (after --)')
    .option('--detach', 'start it and return at once (prints its id)')
    .option('--launch-ref <ref>', 'use a launch prepared by this chat’s Pocket Agent terminal tool')
    .option(
      '--shell <shell>',
      'the shell the command is written for: bash, powershell or cmd (default: this terminal’s)',
    )
    .option('--tail <id>', 'show a shell’s latest output and status')
    .option('--stop <id>', 'stop a running shell')
    .option('--list', 'list the shells')
    .allowUnknownOption()
    .action(
      async (
        words: string[],
        opts: {
          detach?: boolean;
          tail?: string;
          stop?: string;
          list?: boolean;
          launchRef?: string;
          shell?: string;
        },
      ) => {
        const home = agentHome();
        const owner = shellOwnerClaim(process.env);
        if (opts.list) {
          const r = await callLocalAgent(home, 'GET', `/shells${scope(owner)}`);
          if (r.status !== 200)
            return note('Session-aware terminal routing is unavailable for this invocation.');
          const list = (r.body ?? []) as ShellInfo[];
          if (!list.length) return console.log('No shells.');
          for (const i of list) console.log(describe(i));
          return;
        }
        if (opts.tail) {
          const r = await callLocalAgent(home, 'GET', `/shells/${opts.tail}${scope(owner, 0)}`);
          if (r.status !== 200) return note(`No shell ${opts.tail}.`);
          const out = r.body as Read;
          process.stdout.write(out.text.slice(-8000));
          if (!out.text.endsWith('\n')) process.stdout.write('\n');
          console.log(describe(out.info));
          return;
        }
        if (opts.stop) {
          const r = await callLocalAgent(home, 'POST', `/shells/${opts.stop}/stop${scope(owner)}`);
          console.log(r.status === 204 ? `Stopped ${opts.stop}.` : `${opts.stop} is not running.`);
          return;
        }
        const command = commandFrom(words);
        // The shell the command is written for: as asked, else the one this was typed in (Git Bash).
        const kind = parseShellKind(opts.shell) ?? detectShellKind(process.env);
        if (opts.shell && !parseShellKind(opts.shell)) {
          note(`Unknown shell "${opts.shell}": use bash, powershell or cmd.`);
          process.exit(2);
        }
        if (!command.trim() && !opts.launchRef) {
          note('Give the command after --, e.g. pocket-agent shell --detach -- npm run build');
          process.exit(2);
        }
        const r = await callLocalAgent(home, 'POST', '/shells', {
          command,
          cwd: process.cwd(),
          ...(kind ? { shell: kind } : {}),
          ...(opts.launchRef !== undefined ? { launchRef: opts.launchRef } : { owner }),
        }).catch(() => null);
        if (!r || r.status !== 201) {
          if (command.trim()) return runHere(command, !!opts.detach, kind);
          note(
            'Session-aware terminal routing is unavailable for this invocation. The prepared command was not started.',
          );
          process.exitCode = 1;
          return;
        }
        const info = r.body as ShellInfo;
        if (!info.owner)
          note(
            'Session-aware terminal routing is unavailable for this invocation. The shell is available on this PC by ID.',
          );
        if (opts.detach) {
          console.log(
            `Started ${info.shellId}${info.owner ? "; its live output is on the user's phone" : ''}.\n` +
              `Output so far: pocket-agent shell --tail ${info.shellId}\n` +
              `Stop it: pocket-agent shell --stop ${info.shellId}`,
          );
          return;
        }
        note(
          `${info.owner ? "Live on the user's phone as" : 'Running as'} ${info.shellId}. If this is interrupted the command keeps running; stop it with: pocket-agent shell --stop ${info.shellId}`,
        );
        await follow(home, info.shellId, info.owner ?? undefined);
      },
    );
}
