import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The per-user Windows Task Scheduler task that keeps the supervisor running. No administrator
 * rights: it runs as the signed-in user, with their environment, only while they are signed in
 * (the same as the agent always did). Triggers: at sign-in, and every minute (a reconciliation
 * trigger: Task Scheduler ignores it while the supervisor is running, and starts it again within
 * a minute when it isn't). Failed runs are retried every minute.
 *
 * The task's process is the supervisor itself (through a windowless console host), a long-running
 * foreground process, so Task Scheduler sees it running for as long as it supervises.
 */

export type Run = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The task exists but this session may not change it: it belongs to an administrator (set up from an
 * elevated session, e.g. an SSH login, which is elevated for administrators). Seen 2 Jan 2027: the
 * Guardian's task, created over SSH, could then neither be removed nor replaced from a normal session.
 */
export class TaskAccessDeniedError extends Error {
  readonly task: string;
  constructor(task: string, doing: 'replace' | 'remove') {
    super(
      `The scheduled task "${task}" belongs to an administrator, so this session can't ${doing} it ` +
        '(it was probably set up from an elevated session, such as SSH). Remove it once as administrator: ' +
        `schtasks /Delete /TN "${task}" /F, then run this again from a normal (not elevated) session.`,
    );
    this.name = 'TaskAccessDeniedError';
    this.task = task;
  }
}

const accessDenied = (r: { stdout: string; stderr: string }) => /access is denied/i.test(`${r.stderr} ${r.stdout}`);

export const runFile: Run = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

/** The task's name: one per state directory (the default one is plain "Pocket Agent"). */
export function taskName(home: string, defaultHome: string): string {
  const norm = (p: string) => path.resolve(p).toLowerCase();
  if (norm(home) === norm(defaultHome)) return 'Pocket Agent';
  const h = createHash('sha256').update(norm(home)).digest('hex').slice(0, 8);
  return `Pocket Agent ${h}`;
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Quotes one argument for a Windows command line (CommandLineToArgvW rules). */
export function quoteArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export interface TaskSpec {
  /** DOMAIN\user of the signed-in user. */
  userId: string;
  command: string;
  args: string[];
  description?: string;
  workingDirectory?: string;
}

export function taskXml(spec: TaskSpec, start = new Date('2026-01-01T00:00:00')): string {
  const args = spec.args.map(quoteArg).join(' ');
  const boundary = start.toISOString().slice(0, 19);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(spec.description ?? 'Keeps Pocket Agent running: starts it at sign-in and again whenever it stops.')}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlEscape(spec.userId)}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${boundary}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(spec.userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(spec.command)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>${spec.workingDirectory ? `\n      <WorkingDirectory>${xmlEscape(spec.workingDirectory)}</WorkingDirectory>` : ''}
    </Exec>
  </Actions>
</Task>
`;
}

/** DOMAIN\user of whoever runs this (USERDOMAIN is the machine name on a local account). */
export function currentUserId(env: NodeJS.ProcessEnv = process.env): string {
  const user = env['USERNAME'] ?? os.userInfo().username;
  const domain = env['USERDOMAIN'];
  return domain ? `${domain}\\${user}` : user;
}

export interface TaskStatus {
  installed: boolean;
  /** "Running" / "Ready" / "Disabled" … as schtasks reports it. */
  status?: string;
  /** The action's command + arguments, as registered. */
  command?: string;
}

export class ScheduledTask {
  constructor(
    readonly name: string,
    private readonly run: Run = runFile,
    /** schtasks.exe; inside WSL the Windows one is reached by its full /mnt/c path. */
    private readonly schtasks = 'schtasks.exe',
    /** Converts a path to the Windows form for /XML (WSL: wslpath -w). */
    private readonly toWinPath: (p: string) => Promise<string> = async (p) => p,
  ) {}

  async install(spec: TaskSpec): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pocket-agent-task-'));
    const file = path.join(dir, 'task.xml');
    try {
      // Task Scheduler wants UTF-16 (with a byte order mark) for the encoding the XML declares.
      await writeFile(
        file,
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(spec), 'utf16le')]),
      );
      const r = await this.run(this.schtasks, [
        '/Create',
        '/TN',
        this.name,
        '/XML',
        await this.toWinPath(file),
        '/F',
      ]);
      if (r.code !== 0) {
        if (accessDenied(r)) throw new TaskAccessDeniedError(this.name, 'replace');
        throw new Error(`Task Scheduler refused the task: ${(r.stderr || r.stdout).trim()}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async remove(): Promise<boolean> {
    if (!(await this.status()).installed) return false;
    const r = await this.run(this.schtasks, ['/Delete', '/TN', this.name, '/F']);
    if (r.code !== 0) {
      if (accessDenied(r)) throw new TaskAccessDeniedError(this.name, 'remove');
      throw new Error(`Could not remove the task: ${(r.stderr || r.stdout).trim()}`);
    }
    return true;
  }

  /** Starts it now (Task Scheduler starts it, outside whatever process asked: a chat, a job object). */
  async runNow(): Promise<boolean> {
    return (await this.run(this.schtasks, ['/Run', '/TN', this.name])).code === 0;
  }

  /** Ends the running instance (only the task's own process; the agent is stopped separately). */
  async end(): Promise<void> {
    await this.run(this.schtasks, ['/End', '/TN', this.name]);
  }

  async status(): Promise<TaskStatus> {
    const r = await this.run(this.schtasks, ['/Query', '/TN', this.name, '/XML']);
    if (r.code !== 0) return { installed: false };
    const cmd = /<Command>([^<]*)<\/Command>/.exec(r.stdout)?.[1] ?? '';
    const args = /<Arguments>([^<]*)<\/Arguments>/.exec(r.stdout)?.[1] ?? '';
    const unescape = (s: string) =>
      s
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const list = await this.run(this.schtasks, ['/Query', '/TN', this.name, '/FO', 'CSV', '/NH']);
    const status = /"[^"]*","[^"]*","([^"]*)"/.exec(list.stdout)?.[1];
    return {
      installed: true,
      ...(status ? { status } : {}),
      command: `${unescape(cmd)} ${unescape(args)}`.trim(),
    };
  }
}

/** The action for the supervisor on Windows: windowless console host → node → supervisor.js. */
export function windowsSupervisorAction(
  nodePath: string,
  supervisorPath: string,
  home: string,
  defaultHome: string,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
): { command: string; args: string[] } {
  const conhost = `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\conhost.exe`;
  const args = ['--headless', nodePath, supervisorPath];
  if (path.resolve(home).toLowerCase() !== path.resolve(defaultHome).toLowerCase()) args.push('--home', home);
  return { command: conhost, args };
}

// ── WSL: the agent runs inside a Linux distro; Windows keeps it (and the distro) running ──────

/** True inside WSL (a Linux kernel built by Microsoft). */
export function insideWsl(platform = process.platform): boolean {
  if (platform !== 'linux') return false;
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

/** Where Windows' own tools are reachable from WSL. */
export function wslWindowsTool(name: string): string {
  for (const dir of ['/mnt/c/Windows/System32', '/mnt/c/WINDOWS/System32']) {
    const p = `${dir}/${name}`;
    if (existsSync(p)) return p;
  }
  return name;
}

/**
 * The action for a supervisor inside WSL: Windows starts `wsl.exe` (windowless), which runs the
 * supervisor in the distro. As long as it runs, wsl.exe stays attached, so Windows doesn't stop
 * the distro as idle; if the distro or the supervisor stops, the task's next run starts both.
 */
export function wslSupervisorAction(
  distro: string,
  nodePath: string,
  supervisorPath: string,
  home: string,
  defaultHome: string,
): { command: string; args: string[] } {
  const args = [
    '--headless',
    'C:\\Windows\\System32\\wsl.exe',
    '-d',
    distro,
    '--exec',
    nodePath,
    supervisorPath,
  ];
  if (path.posix.resolve(home) !== path.posix.resolve(defaultHome)) args.push('--home', home);
  return { command: 'C:\\Windows\\System32\\conhost.exe', args };
}
