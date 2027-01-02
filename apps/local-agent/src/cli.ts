#!/usr/bin/env node
import { deviceAuthHeader, PROTOCOL_VERSION } from '@pocket-agent/protocol';
import { Command } from 'commander';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApiRequestError,
  confirmSecret,
  createPairingRequest,
  pairDevice,
  pollPairingRequest,
  rotateSecret,
} from './api-client.js';
import QRCode from 'qrcode';
import { autostartValueName, disableAutostart } from './autostart.js';
import {
  clearPidFileSync,
  isEphemeralInstall,
  logFile,
  pidFileAgent,
  runningPid,
  stopRunning,
  writePidFile,
} from './background.js';
import { keepsChats, readDesiredState, setDesiredRunning, setDesiredStopped } from './desired-state.js';
import { InstanceLock, queryLock } from './instance-lock.js';
import { liveHosts } from './session-host/protocol.js';
import { outsideLauncher, stopHosts } from './session-host/client.js';
import { insidePocketAgent, restartAgent, restartHelper, startAgent, stopAgent } from './lifecycle.js';
import {
  installSupervision,
  legacyAutostartOn,
  removeSupervision,
  supervisionKind,
  supervisionStatus,
} from './supervision.js';
import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { guardianStatus, installGuardian, removeGuardian, uninstallGuardian } from './guardian/install.js';
import { guardianHealthFile } from './guardian/paths.js';
import {
  ensureGuardianKey,
  guardianKeyRegistered,
  registerGuardianKey,
  unregisterGuardianKey,
} from './guardian/identity.js';
import { ActionJournal, actionsJournalFile } from './guardian/actions.js';
import { decideRevoke, revokeThisDevice } from './device-revoke.js';
import { decideGuardian } from './connect-guardian.js';
import { safeInstallPackage } from './install-core.js';
import { readIntent, setIntent } from './intent.js';
import {
  currentPlatform,
  DEFAULT_API_URL,
  deleteConfig,
  loadConfig,
  saveConfig,
  validateApiUrl,
} from './config.js';
import { callLocalAgent } from './local-client.js';
import { agentHome, defaultAgentHome } from './paths.js';
import { isAllowedProject, loadPolicy, normalizeProjectPath, savePolicy, type Policy } from './policy.js';
import {
  defaultSettingsPath,
  hooksStatus,
  PERMISSION_HOOK_TIMEOUT_S,
  uninstallHooks,
} from './providers/claude-code/install.js';
import type { QueryFn } from './providers/claude-code/managed.js';
import { antigravityCommand, detectAntigravity } from './providers/antigravity/detect.js';
import { detectCodex } from './providers/codex/detect.js';
import { copilotCommand, detectCopilot } from './providers/copilot/copilot.js';
import { findCodex, spawnAppServer } from './providers/codex/rpc.js';
import { createSecretStore } from './secret-store.js';
import { AgentService } from './service.js';
import { registerMcpCommands } from './integrations/cli.js';
import { registerShellCommand } from './shell-cli.js';
import { ensurePcKey } from './integrations/pc-key.js';
import { Vault } from './integrations/vault.js';
import { bridgeLauncher } from './integrations/agent-servers.js';
import {
  autostartCurrent,
  checkApi,
  claudeCodeDetected,
  ensureAutostart,
  ensureHooks,
  ensureRunning,
  hooksCurrent,
  liveStatus,
  MIN_NODE,
  missingWorkspaces,
  nodeSupported,
  pairingState,
  stableInstall,
  waitOnline,
  type SetupContext,
} from './setup.js';
import { ask, bold, confirm, dim, green, heading, interactive, line, red, withSpinner } from './ui.js';

const { name: PACKAGE_NAME, version } = createRequire(import.meta.url)('../package.json') as {
  name: string;
  version: string;
};
/** This file. Hooks and auto-start point at the installed copy, so it must be a stable path. */
const CLI_PATH = fileURLToPath(import.meta.url);
const RELAY_PATH = path.join(path.dirname(CLI_PATH), 'hook-relay.js');

// The agent is long-running: losing its console (terminal closed, parent process gone) must not
// kill it. Writes to a closed stdout/stderr raise EPIPE asynchronously; ignore them.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);

const log = (level: 'info' | 'warn' | 'error', msg: string) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  if (level === 'info') console.log(line);
  else console.error(line);
};

function fail(msg: string, code = 1): never {
  console.error(`Error: ${msg}`);
  process.exit(code);
}

const CONNECT_HINT =
  'Run `pocket-agent connect` and scan the QR code with the Pocket Agent app (or get a code in the app: Add device, then `pocket-agent connect <code>`).';

async function requirePaired(home: string) {
  const config = await loadConfig(home);
  if (!config) fail(`This PC is not connected. ${CONNECT_HINT}`);
  if (config.revokedAt) fail(`This PC was removed from your account. ${CONNECT_HINT}`);
  const secret = await createSecretStore(home).load();
  if (!secret) fail(`This PC's credentials are missing. ${CONNECT_HINT}`);
  return { config, secret };
}

/** The session host's code: the published package ships it bundled; a dev build runs it in place. */
function sessionHostScript(): string {
  const dist = path.dirname(CLI_PATH);
  const bundle = path.join(dist, 'session-host.js');
  return existsSync(bundle) ? bundle : path.join(dist, 'session-host', 'host-main.js');
}

/**
 * Session hosts (Phase 4a) are off unless turned on: POCKET_AGENT_SESSION_HOSTS=1|0, else
 * features.json {"sessionHosts": true} in the state folder (`pocket-agent session-hosts on|off`).
 */
function sessionHostsOn(home: string): boolean {
  const env = process.env['POCKET_AGENT_SESSION_HOSTS'];
  if (env === '1' || env === '0') return env === '1';
  try {
    return (
      (JSON.parse(readFileSync(path.join(home, 'features.json'), 'utf8')) as { sessionHosts?: boolean })
        .sessionHosts === true
    );
  } catch {
    return false;
  }
}

const setupContext = (): SetupContext => ({
  home: agentHome(),
  cliPath: CLI_PATH,
  relayPath: RELAY_PATH,
  nodePath: process.execPath,
  version,
});

/** Saves what pairing gave this PC: its id (in the config) and its secret (in the secret store). */
async function savePairing(apiUrl: string, name: string, res: { deviceId: string; deviceSecret: string }) {
  const home = agentHome();
  await saveConfig(home, {
    apiUrl,
    deviceId: res.deviceId,
    deviceName: name,
    pairedAt: new Date().toISOString(),
  });
  await createSecretStore(home).save(res.deviceSecret);
  // The integration key's fingerprint (plan §9.1): the app asks the user to compare it with this.
  const key = await ensurePcKey(Vault.inHome(home)).catch(() => null);
  if (key) {
    console.log(`Integration key of this PC: ${bold(key.fingerprint)}`);
    console.log(dim('When the app asks you to verify this PC, check that it shows exactly this code.'));
  }
}

/**
 * Pairing without typing: shows a QR code for the app to scan (and a check code to compare), then
 * waits until you approve it on your phone. Ctrl+C stops waiting.
 */
async function pairWithQr(apiUrl: string, name: string): Promise<void> {
  const ask = { name: name.slice(0, 100), platform: currentPlatform(), agentVersion: version };
  try {
    const r = await createPairingRequest(apiUrl, ask);
    const qr = await QRCode.toString(r.link, { type: 'terminal', small: true, errorCorrectionLevel: 'L' });
    console.log(`
Scan this with the Pocket Agent app (Devices → Add device → Scan the PC’s QR code):

${qr}`);
    console.log(`  Check code: ${bold(r.check)}  ${dim('(the app shows the same code)')}`);
    console.log(dim(`  Or open on your phone: ${r.link}`));
    console.log(
      dim(`  It expires in 10 minutes.
`),
    );
    const until = Date.parse(r.expiresAt);
    const got = await withSpinner('Waiting for you to approve it on your phone…', async () => {
      while (Date.now() < until) {
        const done = await pollPairingRequest(apiUrl, r.requestId, r.pollToken);
        if (done) return done;
        await new Promise((res) => setTimeout(res, 2500));
      }
      return null;
    });
    if (!got) fail('The QR code expired. Run `pocket-agent connect` again.');
    await savePairing(apiUrl, name, got);
  } catch (e) {
    fail(e instanceof ApiRequestError ? e.message : `Pairing failed: ${(e as Error).message}`);
  }
}

async function pairThisPc(code: string, apiUrl: string, name: string): Promise<void> {
  try {
    validateApiUrl(apiUrl);
  } catch (e) {
    fail((e as Error).message);
  }
  try {
    const res = await pairDevice(apiUrl, {
      code,
      name: name.slice(0, 100),
      platform: currentPlatform(),
      agentVersion: version,
    });
    await savePairing(apiUrl, name, res);
  } catch (e) {
    fail(e instanceof ApiRequestError ? e.message : `Pairing failed: ${(e as Error).message}`);
  }
}

async function installClaudeHooks(settings?: string): Promise<void> {
  if (!existsSync(RELAY_PATH)) fail(`Hook relay not found at ${RELAY_PATH}. Build the agent first.`);
  const file = settings ?? defaultSettingsPath();
  try {
    const r = await ensureHooks(setupContext(), file);
    if (!r.changed)
      return void console.log(`Pocket Agent hooks are already installed and up to date in ${file}`);
    console.log(`Installed Pocket Agent hooks in ${file}`);
    if (r.backupPath) console.log(`Backup of the previous file: ${r.backupPath}`);
    console.log('The hooks only report activity; they never answer permission prompts.');
    console.log('Sessions that are already running pick this up after a restart.');
  } catch (e) {
    fail((e as Error).message);
  }
}

/** Refuses when running from npx's temporary cache: hooks/auto-start would point at a path that vanishes. */
function requireStableInstall(what: string): void {
  if (isEphemeralInstall(CLI_PATH)) {
    fail(
      `${what} needs Pocket Agent installed, not run through npx. Install it: npm install -g ${PACKAGE_NAME}`,
    );
  }
}

async function startInBackground(): Promise<void> {
  const home = agentHome();
  await requirePaired(home);
  const r = await startAgent(setupContext());
  if (r.state === 'already') return void console.log(`Pocket Agent is already running (PID ${r.pid}).`);
  if (!r.pid) fail(`Pocket Agent did not start. Log: ${logFile(home)}`);
  console.log(`Pocket Agent is running in the background (PID ${r.pid}). Log: ${logFile(home)}`);
}

const supervisionContext = () => {
  const c = setupContext();
  return { home: c.home, cliPath: c.cliPath, nodePath: c.nodePath, version: c.version };
};

async function enableStartAtSignIn(): Promise<boolean> {
  const kind = supervisionKind();
  if (!kind) {
    console.log(
      'Keeping Pocket Agent running automatically is supported on Windows (and WSL) for now. Run: pocket-agent start --background',
    );
    return false;
  }
  requireStableInstall('Starting at sign-in');
  setIntent(agentHome(), { supervision: 'on' });
  await installSupervision(supervisionContext());
  console.log(
    kind === 'wsl'
      ? 'Windows now starts Pocket Agent in this WSL distro at sign-in, and again whenever it stops.'
      : 'Pocket Agent now starts when you sign in to Windows, and again whenever it stops.',
  );
  return true;
}

/**
 * Keeps supervision current when the agent starts: refreshes it after an update (new supervisor
 * code, new paths), and moves PCs that had the older sign-in entry (Run key) to it. Only where
 * start at sign-in was already on: never turns it on by itself.
 */
async function refreshSupervision(): Promise<void> {
  const ctx = setupContext();
  if (!supervisionKind() || !stableInstall(ctx)) return;
  try {
    const sc = supervisionContext();
    const st = await supervisionStatus(sc);
    if (!st.task.installed && !(await legacyAutostartOn(sc))) return;
    // Supervision set up before choices were recorded: it is on, by the user's earlier choice.
    if (!readIntent(ctx.home).supervision) setIntent(ctx.home, { supervision: 'on' });
    const r = await installSupervision(sc);
    if (r !== 'unchanged')
      log(
        'info',
        st.task.installed
          ? 'Supervision updated.'
          : 'Start at sign-in now also restarts Pocket Agent whenever it stops.',
      );
  } catch (e) {
    log('warn', `Could not update supervision: ${(e as Error).message}`);
  }
}

interface ConnectOptions {
  api?: string;
  name: string;
  workspace?: string[];
  approvals?: boolean;
  yes?: boolean;
  hooks: boolean;
  autostart: boolean;
  /** false with --no-guardian. */
  guardian: boolean;
}

/** Adds folders to the allowlist; returns the ones newly added. */
async function addWorkspaces(policy: Policy, dirs: string[]): Promise<string[]> {
  const added: string[] = [];
  for (const dir of dirs) {
    const full = path.resolve(dir);
    const st = await stat(full).catch(() => null);
    if (!st?.isDirectory()) {
      line('warn', 'Workspace', `not a folder, skipped: ${full}`);
      continue;
    }
    if (isAllowedProject(policy, full) || policy.projects.length >= 50) continue;
    policy.projects.push({ name: path.basename(full).slice(0, 200) || full, path: full });
    added.push(full);
  }
  return added;
}

/**
 * The one command a user needs: pair (when given a code), connect Claude Code, configure the
 * background service and start at sign-in, optionally allow a workspace and phone approvals, then
 * wait until the server actually sees this PC online. Safe to re-run: finished steps are skipped.
 */
async function connectThisPc(codeArg: string | undefined, opts: ConnectOptions): Promise<void> {
  // Run through npx (the one command the app shows): install for good, then continue with the
  // installed copy, since hooks and start-at-sign-in must point at a path that stays.
  if (isEphemeralInstall(CLI_PATH)) return installThenConnect();

  const ctx = setupContext();
  const ask_ = !opts.yes && interactive();
  heading('Connect this PC to Pocket Agent');

  // 1. Environment
  if (!nodeSupported()) {
    line('fail', 'Node.js', `v${process.versions.node} (needs ${MIN_NODE.join('.')} or newer)`);
    fail('Update Node.js from https://nodejs.org, then run this again.');
  }
  line('ok', 'Node.js', `v${process.versions.node}`);
  const claude = claudeCodeDetected();
  line(
    claude ? 'ok' : 'warn',
    'Claude Code',
    claude ? 'found' : 'not found yet; install it and Pocket Agent picks it up automatically',
  );

  // 2. Which server
  const before = await pairingState(ctx.home);
  const code = codeArg?.trim();
  // Not paired and no code: pair with a QR code instead.
  const qr = !code && before.kind !== 'paired';
  const previousApi = before.kind === 'not-paired' ? undefined : before.apiUrl;
  const apiUrl = opts.api ?? process.env['POCKET_AGENT_API_URL'] ?? previousApi ?? DEFAULT_API_URL;
  try {
    validateApiUrl(apiUrl);
  } catch (e) {
    fail((e as Error).message);
  }
  const reach = await withSpinner('Reaching the Pocket Agent server…', () => checkApi(apiUrl));
  if (!reach.ok) {
    line('fail', 'Server', reach.reason);
    console.error(
      `\n${red("Can't reach Pocket Agent.")} Check your internet connection, then run this again.`,
    );
    if (opts.api) console.error(dim(`Also check the server address: ${apiUrl}`));
    process.exit(1);
  }
  line('ok', 'Server', new URL(apiUrl).host);

  // 3. Pairing
  let repaired = false;
  if (code) {
    // Re-pairing while an old agent runs would leave it on stale credentials.
    await stopRunning(ctx.home).catch(() => false);
    await withSpinner('Pairing…', () => pairThisPc(code, apiUrl, opts.name));
    repaired = true;
    line('ok', 'Paired', `as "${opts.name}"`);
    if (before.kind === 'paired') {
      line(
        'info',
        'Note',
        `replaced the previous pairing; remove "${before.deviceName}" in the app if it's still listed`,
      );
    }
  } else if (qr) {
    await stopRunning(ctx.home).catch(() => false);
    await pairWithQr(apiUrl, opts.name);
    repaired = true;
    line('ok', 'Paired', `as "${opts.name}"`);
  } else if (before.kind === 'paired') {
    line('ok', 'Paired', `already, as "${before.deviceName}"`);
  }

  // 4. Claude Code integration
  if (opts.hooks) {
    try {
      const r = await ensureHooks(ctx);
      line('ok', 'Claude Code link', r.changed ? 'set up' : 'already set up');
    } catch (e) {
      line('warn', 'Claude Code link', (e as Error).message);
    }
  }

  // 5. Workspace and phone approvals (asked once; re-runs keep what you chose)
  const policy = await loadPolicy(ctx.home);
  const policyBefore = JSON.stringify(policy);
  const requested = opts.workspace ?? [];
  if (!requested.length && !policy.projects.length && policy.folderAccess !== 'all' && ask_) {
    const cwd = process.cwd();
    const suggestion = normalizeProjectPath(cwd) === normalizeProjectPath(os.homedir()) ? '' : cwd;
    const answer = await ask(
      'Folder where your phone may start Claude sessions (Enter to skip):',
      suggestion,
    );
    if (answer) requested.push(answer);
  }
  const added = await addWorkspaces(policy, requested);
  if (added.length) for (const p of added) line('ok', 'Workspace', p);
  else if (policy.folderAccess === 'all') line('ok', 'Folders', 'all (home + drives, not system folders)');
  else if (policy.projects.length) line('ok', 'Workspaces', `${policy.projects.length} allowed`);
  else line('info', 'Workspace', 'none yet (add one later: pocket-agent projects add <folder>)');

  if (opts.approvals) policy.remoteApproval = true;
  else if (!policy.remoteApproval && ask_) {
    policy.remoteApproval = await confirm('Approve Claude’s permission requests from your phone?', true);
  }
  line(
    policy.remoteApproval ? 'ok' : 'info',
    'Phone approvals',
    policy.remoteApproval ? 'on' : 'off (turn on later: pocket-agent approvals enable)',
  );

  // Messages from the phone to chats started on this PC (VS Code, terminal). On unless declined:
  // asked on every setup while off; `--yes` on a first setup turns it on.
  const firstSetup = !existsSync(path.join(ctx.home, 'policy.json'));
  if (!policy.observedInstructions && (ask_ || firstSetup)) {
    const on = ask_
      ? await confirm(
          'Send messages from your phone to chats you start on this PC (VS Code, terminal)?',
          true,
        )
      : true;
    // Idle chats run the message at once (they are woken), instead of waiting for your next turn.
    if (on) policy.observedInstructions = true;
  }
  line(
    policy.observedInstructions ? 'ok' : 'info',
    'Phone messages',
    policy.observedInstructions ? 'on' : 'off (turn on later: pocket-agent instructions enable)',
  );
  const policyChanged = JSON.stringify(policy) !== policyBefore;
  if (policyChanged) await savePolicy(ctx.home, policy);

  // 6. Background service and start at sign-in
  if (opts.autostart) {
    try {
      const a = await ensureAutostart(ctx);
      if (a === 'unsupported') line('info', 'Start at sign-in', 'not supported on this OS yet');
      else line('ok', 'Start at sign-in', a === 'enabled' ? 'on' : 'already on');
    } catch (e) {
      line('warn', 'Start at sign-in', (e as Error).message);
    }
  }
  let run;
  try {
    run = await ensureRunning(ctx, repaired);
  } catch (e) {
    line('fail', 'Background service', (e as Error).message);
    fail('Could not start Pocket Agent. Run: pocket-agent doctor');
  }
  if (run.state === 'already' && policyChanged) {
    await callLocalAgent(ctx.home, 'POST', '/policy/reload').catch(() => undefined);
  }
  line('ok', 'Background service', run.state === 'already' ? 'already running' : 'running');

  // 7. Verify: the server must actually see this PC.
  const online = await withSpinner('Connecting…', () => waitOnline(ctx.home));
  if (!online.ok) {
    line('fail', 'Online', online.reason === 'exited' ? 'the agent stopped' : 'not connected yet');
    console.error(`\n${red("Pocket Agent couldn't connect to the server.")}`);
    if (online.logTail.length) console.error(dim(online.logTail.map((l) => `  ${l}`).join('\n')));
    console.error(`\nCheck your internet connection, then run: ${bold('pocket-agent doctor --fix')}`);
    process.exit(1);
  }
  line('ok', 'Online', 'connected');

  // 8. Automatic recovery: the Guardian (Node), recommended; Skip is always possible.
  const recovery = await decideGuardian({
    platform: process.platform,
    current: readIntent(ctx.home).guardian,
    allowed: opts.guardian,
    interactive: ask_,
    ask: confirm,
  });
  if (recovery === 'turn-on') {
    const r = await withSpinner('Turning on automatic recovery…', () => turnGuardianOn(ctx.home, {}));
    if (r.ok) line('ok', 'Automatic recovery', `on (the Guardian); ${r.reporting}`);
    else line('warn', 'Automatic recovery', `not turned on: ${r.message} Turn it on later: pocket-agent guardian on`);
  } else if (recovery === 'skip') {
    // Recorded, so scripted re-runs keep it off; an interactive re-run asks again.
    setIntent(ctx.home, { guardian: 'off' });
    line('info', 'Automatic recovery', 'skipped (turn it on later: pocket-agent guardian on)');
  } else if (recovery === 'keep-on') {
    line('ok', 'Automatic recovery', 'already on');
  } else if (recovery === 'keep-off') {
    line('info', 'Automatic recovery', 'off (turn it on: pocket-agent guardian on)');
  } else {
    line('info', 'Automatic recovery', 'not available on this OS yet');
  }

  console.log(`\n${green(bold('Your PC is connected!'))} Open Pocket Agent on your phone.`);
  console.log(
    dim(
      'Pocket Agent runs in the background and starts with Windows. Check it any time: pocket-agent status',
    ),
  );
}

type GuardianOnResult =
  | { ok: true; impl: 'node' | 'go'; task: string; nativeVersion?: string; reporting: string }
  | { ok: false; message: string };

/**
 * Turns the Guardian on (Node unless `impl: 'go'`) and registers its reporting key. Never exits
 * the process: `guardian on` turns a failure into an error, `connect` into a warning (the PC is
 * connected either way).
 */
async function turnGuardianOn(home: string, opts: { impl?: 'go'; binary?: string }): Promise<GuardianOnResult> {
  const whoami = await new Promise<string>((r) =>
    execFile('whoami.exe', [], { windowsHide: true }, (_e, out) => r(String(out ?? '').trim())),
  );
  if (!whoami) return { ok: false, message: 'Could not tell which Windows user this is (whoami).' };
  let cfg;
  try {
    const apiUrl = (await loadConfig(home))?.apiUrl;
    cfg = await installGuardian({
      home,
      defaultHome: defaultAgentHome(),
      cliPath: CLI_PATH,
      nodePath: process.execPath,
      userId: whoami,
      version,
      ...(apiUrl ? { apiUrl } : {}),
      ...(opts.impl === 'go' ? { impl: 'go' as const, ...(opts.binary ? { goBinary: opts.binary } : {}) } : {}),
    });
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
  // Its own identity for reporting health (read-only): registered with this PC's credentials.
  let reporting = 'health reporting starts when the PC agent next connects';
  try {
    await ensureGuardianKey(home);
    const conf = await loadConfig(home);
    const secret = await createSecretStore(home).load();
    if (conf?.deviceId && conf.apiUrl && secret) {
      const r = await registerGuardianKey({
        home,
        apiUrl: conf.apiUrl,
        authorization: deviceAuthHeader(conf.deviceId, secret),
        guardianVersion: cfg.version,
      });
      if (r.ok) reporting = 'it reports its health to your account (read-only)';
      if (r.status === 403) {
        // Turned off in the app: only the app can allow it again.
        await removeGuardian(home, defaultAgentHome()).catch(() => false);
        return {
          ok: false,
          message:
            'The Guardian was turned off for this PC in the Pocket Agent app. Allow it there first, then run this again.',
        };
      }
    }
  } catch {
    /* the runtime registers it later */
  }
  return {
    ok: true,
    impl: cfg.impl === 'go' ? 'go' : 'node',
    task: cfg.guardianTask,
    ...(cfg.native?.version ? { nativeVersion: cfg.native.version } : {}),
    reporting,
  };
}

/** Undoes what `connect` set up on this PC. Each part is independent; failures are reported, not fatal. */
async function disconnectThisPc(reason: 'disconnect' | 'uninstall' = 'disconnect'): Promise<void> {
  const home = agentHome();
  const step = async (label: string, work: () => Promise<string>) => {
    try {
      line('ok', label, await work());
    } catch (e) {
      line('warn', label, (e as Error).message);
    }
  };
  setDesiredStopped(home, reason);
  setIntent(home, { supervision: 'off', guardian: 'off', guardianActions: 'off' });
  if (supervisionKind()) {
    // First, so nothing starts the agent again while it is being stopped.
    await step('Start at sign-in', async () => {
      const task = await removeSupervision(supervisionContext());
      const runKey =
        supervisionKind() === 'windows'
          ? await disableAutostart(undefined, autostartValueName(home, defaultAgentHome())).catch(() => false)
          : false;
      return task || runKey ? 'off' : 'was off';
    });
  }
  await step('Background service', async () => ((await stopRunning(home)) ? 'stopped' : 'was not running'));
  await step('Chats kept running', async () => {
    const n = await stopHosts(home);
    return n ? `${n} session host(s) stopped` : 'none';
  });
  await step('Guardian', async () =>
    (await uninstallGuardian(home, defaultAgentHome()).catch(() => false)) ? 'removed' : 'was off',
  );
  await step('Claude Code link', async () =>
    (await uninstallHooks(defaultSettingsPath())).removed ? 'removed' : 'was not set up',
  );
  await step('Credentials', async () => {
    await createSecretStore(home).clear();
    await deleteConfig(home);
    return 'removed';
  });
}

/** `npx … connect`: installs this version globally, then re-runs the same command from there. */
async function installThenConnect(): Promise<never> {
  const prefix = (await npmOutput(['prefix', '-g'])).trim();
  const modules =
    process.platform === 'win32'
      ? path.join(prefix, 'node_modules')
      : path.join(prefix, 'lib', 'node_modules');
  const pkgDir = path.join(modules, ...PACKAGE_NAME.split('/'));
  const installed = path.join(pkgDir, 'dist', 'cli.js');
  const current = await readFile(path.join(pkgDir, 'package.json'), 'utf8')
    .then((t) => (JSON.parse(t) as { version?: string }).version)
    .catch(() => undefined);
  if (!prefix || current !== version) {
    console.log(`Installing Pocket Agent ${version} on this PC…`);
    // A running older agent holds its files open; it is restarted by connect anyway.
    await stopRunning(agentHome()).catch(() => false);
    const code = await npmGlobal([
      'install',
      '-g',
      `${PACKAGE_NAME}@${version}`,
      '--no-fund',
      '--no-audit',
      '--loglevel=error',
    ]);
    if (code !== 0)
      fail(`Could not install Pocket Agent (npm exited with ${code}). Try: npm install -g ${PACKAGE_NAME}`);
  }
  if (!existsSync(installed))
    fail(`Installed, but not found at ${installed}. Run: pocket-agent connect <code>`);
  const child = spawn(process.execPath, [installed, ...process.argv.slice(2)], { stdio: 'inherit' });
  const exit = await new Promise<number>((r) => child.on('exit', (c) => r(c ?? 1)));
  process.exit(exit);
}

/**
 * npm is a .cmd script on Windows, which Node runs only through a shell. Passing args separately
 * with `shell: true` is deprecated (DEP0190), so give the shell one command line; every arg here
 * is a fixed word or the package name, never user input.
 */
function spawnNpm(args: string[], opts: SpawnOptions) {
  return process.platform === 'win32'
    ? spawn(['npm', ...args].join(' '), { ...opts, shell: true })
    : spawn('npm', args, opts);
}

/**
 * Replaces the installed version with `spec` through the shared safe-install core (install-core.ts,
 * the same path the Guardian's reinstall and update use), never leaving the PC without a version
 * that runs:
 * - one change to the install at a time (the `update` lock, also taken by a Guardian rollback);
 * - nothing starts the agent while files are replaced (the supervisor is paused);
 * - the running agent is stopped first (chats kept); if it won't stop, nothing is changed;
 * - the current install is moved aside (one rename, same folder), not overwritten;
 * - the new install must answer `--version` (with the expected version) before it is kept;
 * - it must then come online within two minutes, else the previous install is put back.
 */
async function safeUpdate(
  home: string,
  spec: string,
  target: string,
): Promise<{ ok: boolean; message: string }> {
  const ctx = setupContext();
  const pkgDir = path.resolve(path.dirname(CLI_PATH), '..');
  return safeInstallPackage({
    home,
    // <prefix>/node_modules/@mrcodium/pocket-agent (npm's command shims live in the prefix).
    prefix: path.resolve(pkgDir, '..', '..', '..'),
    pkgDir,
    nodePath: process.execPath,
    spec,
    expectVersion: target,
    lockVersion: version,
    log: () => undefined,
    stopAgent: (keepChats) => stopRunning(home, 20_000, keepChats),
    // npm through the shell, with its output shown (as before the core existed).
    npmInstall: (s) => npmGlobal(['install', '-g', s, '--no-fund', '--no-audit', '--loglevel=error']),
    startAgent: (v, restart) =>
      startAgent(v ? { ...ctx, version: v } : ctx, restart ? { restart: true } : {}),
    waitOnline: async (installed) => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const live = await liveStatus(home);
        if (live?.connected && live.version === installed) return true;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      return false;
    },
    notOnlineHint: `Log: ${logFile(home)}`,
  });
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function npmOutput(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawnNpm(args, { windowsHide: true });
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => resolve(''));
    child.on('exit', () => resolve(out));
  });
}

/** Runs npm (global install/uninstall) with its output shown; resolves with the exit code. */
function npmGlobal(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnNpm(args, { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

interface Check {
  label: string;
  mark: 'ok' | 'warn' | 'fail' | 'info';
  detail: string;
  /** Safe automatic repair, run by `doctor --fix`. Returns what it did. */
  fix?: () => Promise<string>;
  /** What the user can do when there is no automatic repair. */
  hint?: string;
}

/** Every piece of the setup, checked; used by `status` (no repairs) and `doctor`. */
/**
 * Codex as the background service will see it: where its program is, and whether it answers and
 * is signed in. The app only says "not installed" when this fails, so the reason is spelled out here.
 */
async function codexCheck(): Promise<Check> {
  const program = findCodex();
  if (!program)
    return {
      label: 'Codex',
      mark: 'info',
      detail: 'not found',
      hint: 'Optional. To chat with Codex: npm install -g @openai/codex, then codex login. Installed some other way? Set CODEX_PATH to its program.',
    };
  const found = await withSpinner('Asking Codex…', () => detectCodex(spawnAppServer, version));
  if (!found)
    return {
      label: 'Codex',
      mark: 'warn',
      detail: `found at ${program} but it didn't answer`,
      hint: 'Run "codex --version" here. Update Codex (npm install -g @openai/codex@latest), then restart Pocket Agent: pocket-agent stop, then pocket-agent start --background.',
    };
  return found.signedIn
    ? {
        label: 'Codex',
        mark: 'ok',
        detail: `${found.version}, signed in${found.account?.email ? ` as ${found.account.email}` : ''}`,
      }
    : { label: 'Codex', mark: 'warn', detail: `${found.version}, signed out`, hint: 'Sign in: codex login' };
}

/**
 * Antigravity CLI as the background service will see it. The Antigravity IDE is a different
 * program (no `agy`), which is the usual reason it isn't found.
 */
async function antigravityCheck(): Promise<Check> {
  const program = antigravityCommand();
  const found = await withSpinner('Asking Antigravity…', () => detectAntigravity({ command: program }));
  if (!found)
    return {
      label: 'Antigravity CLI',
      mark: 'info',
      detail: 'not found (no agy program)',
      hint: 'Optional. Pocket Agent needs Antigravity CLI (the agy program), not the Antigravity IDE. Install it from antigravity.google, then run agy once to sign in. Installed somewhere else? Make sure agy is on your PATH, then: pocket-agent stop, then pocket-agent start --background.',
    };
  return found.signedIn
    ? { label: 'Antigravity CLI', mark: 'ok', detail: `${found.version}, signed in (${program})` }
    : {
        label: 'Antigravity CLI',
        mark: 'warn',
        detail: `found at ${program}, but it lists no models (signed out?)`,
        hint: 'Run agy once and sign in with your Google account.',
      };
}

/** Copilot CLI as the background service will see it: found, and really signed in. */
async function copilotCheck(): Promise<Check> {
  const program = copilotCommand();
  const found = await withSpinner('Asking Copilot…', () => detectCopilot({ command: program }));
  if (!found)
    return {
      label: 'Copilot CLI',
      mark: 'info',
      detail: 'not found',
      hint: 'Optional. To chat with Copilot: npm install -g @github/copilot, then copilot login.',
    };
  return found.signedIn
    ? { label: 'Copilot CLI', mark: 'ok', detail: `${found.version}, signed in` }
    : {
        label: 'Copilot CLI',
        mark: 'warn',
        detail: `${found.version}, not signed in`,
        hint: 'Sign in: copilot login (then wait a few minutes, or restart Pocket Agent, for the app to see it).',
      };
}

async function runChecks(full: boolean): Promise<Check[]> {
  const ctx = setupContext();
  const checks: Check[] = [];
  const pairing = await pairingState(ctx.home);
  const paired = pairing.kind === 'paired';

  if (full) {
    checks.push(
      nodeSupported()
        ? { label: 'Node.js', mark: 'ok', detail: `v${process.versions.node}` }
        : {
            label: 'Node.js',
            mark: 'fail',
            detail: `v${process.versions.node}, needs ${MIN_NODE.join('.')}+`,
            hint: 'Update Node.js from https://nodejs.org',
          },
      stableInstall(ctx)
        ? { label: 'Installation', mark: 'ok', detail: `${version}` }
        : {
            label: 'Installation',
            mark: 'fail',
            detail: 'running through npx',
            hint: `Install it: npm install -g ${PACKAGE_NAME}`,
          },
      claudeCodeDetected()
        ? { label: 'Claude Code', mark: 'ok', detail: 'found' }
        : {
            label: 'Claude Code',
            mark: 'warn',
            detail: 'not found',
            hint: 'Install Claude Code (https://claude.com/claude-code)',
          },
    );
    checks.push(await codexCheck());
    checks.push(await antigravityCheck());
    checks.push(await copilotCheck());
  }

  checks.push(
    pairing.kind === 'paired'
      ? { label: 'Paired', mark: 'ok', detail: `as "${pairing.deviceName}"` }
      : {
          label: 'Paired',
          mark: 'fail',
          detail:
            pairing.kind === 'revoked'
              ? 'this PC was removed from your account'
              : pairing.kind === 'no-secret'
                ? 'credentials missing'
                : 'not connected',
          hint: CONNECT_HINT,
        },
  );

  if (full && pairing.kind !== 'not-paired') {
    const reach = await withSpinner('Reaching the server…', () => checkApi(pairing.apiUrl, 20_000));
    checks.push(
      reach.ok
        ? { label: 'Server', mark: 'ok', detail: `${new URL(pairing.apiUrl).host} (${reach.ms} ms)` }
        : { label: 'Server', mark: 'fail', detail: reach.reason, hint: 'Check your internet connection.' },
    );
  }

  const pid = await runningPid(ctx.home);
  const startFix = async () => {
    const r = await ensureRunning(ctx);
    const online = await withSpinner('Connecting…', () => waitOnline(ctx.home, 45_000));
    return `${r.state === 'already' ? 'was running' : 'started'}; ${online.ok ? 'online' : 'still not online'}`;
  };
  const restartFix = async () => {
    await ensureRunning(ctx, true);
    const online = await withSpinner('Connecting…', () => waitOnline(ctx.home, 45_000));
    return online.ok ? 'restarted; online' : 'restarted; still not online (see the log)';
  };
  if (!pid) {
    // Stopped on purpose (also a "stop" from the app that keeps chats: never read as running).
    const d = readDesiredState(ctx.home);
    const onPurpose = d.state === 'stopped';
    checks.push({
      label: 'Background service',
      mark: paired && !onPurpose ? 'fail' : 'info',
      detail: onPurpose
        ? `stopped on purpose${keepsChats(d) ? ' (its chats keep running)' : ''}; start it with pocket-agent start --background`
        : 'not running',
      ...(paired ? { fix: startFix } : {}),
    });
  } else {
    checks.push({ label: 'Background service', mark: 'ok', detail: `running (PID ${pid})` });
    const live = await liveStatus(ctx.home);
    checks.push(
      live?.connected
        ? { label: 'Online', mark: 'ok', detail: 'connected to the server' }
        : {
            label: 'Online',
            mark: 'fail',
            detail: !live
              ? 'the agent is not responding'
              : live.version === null
                ? 'unknown (an older version is running; restart it)'
                : 'not connected (retrying)',
            fix: restartFix,
            hint: `Log: ${logFile(ctx.home)}`,
          },
    );
  }

  const hooksOk = await hooksCurrent(ctx);
  const st = await hooksStatus(defaultSettingsPath());
  checks.push(
    hooksOk
      ? { label: 'Claude Code link', mark: 'ok', detail: 'set up' }
      : {
          label: 'Claude Code link',
          mark: 'warn',
          detail: st.installed ? 'outdated or pointing elsewhere' : 'not set up',
          ...(stableInstall(ctx)
            ? { fix: async () => ((await ensureHooks(ctx)).changed ? 'set up' : 'already set up') }
            : {}),
        },
  );

  if (supervisionKind()) {
    const current = await autostartCurrent(ctx);
    const sup = await supervisionStatus(supervisionContext()).catch(() => null);
    checks.push(
      current
        ? {
            label: 'Keep running',
            mark: sup?.supervisor.state === 'free' ? 'warn' : 'ok',
            detail:
              sup?.supervisor.state === 'free'
                ? 'set up, supervisor not running (Windows starts it within a minute)'
                : 'on (starts at sign-in, restarts whenever it stops)',
          }
        : {
            label: 'Keep running',
            mark: 'warn',
            detail: sup?.task.installed ? 'points to an old install' : 'off',
            ...(stableInstall(ctx) && paired
              ? { fix: async () => ((await ensureAutostart(ctx)) === 'enabled' ? 'turned on' : 'already on') }
              : {}),
          },
    );
  }

  const policy = await loadPolicy(ctx.home);
  const missing = await missingWorkspaces(ctx.home);
  checks.push(
    policy.folderAccess === 'all'
      ? {
          label: 'Folders',
          mark: 'ok',
          detail: 'all (home + drives, not system folders) · pocket-agent folders restrict',
        }
      : missing.length
        ? {
            label: 'Workspaces',
            mark: 'warn',
            detail: `${missing.length} folder(s) no longer exist`,
            hint: missing.map((m) => `pocket-agent projects remove "${m}"`).join('\n'),
          }
        : policy.projects.length
          ? { label: 'Workspaces', mark: 'ok', detail: `${policy.projects.length} allowed` }
          : { label: 'Workspaces', mark: 'info', detail: 'none (pocket-agent projects add <folder>)' },
    {
      label: 'Phone approvals',
      mark: policy.remoteApproval ? 'ok' : 'info',
      detail: policy.remoteApproval ? 'on' : 'off (pocket-agent approvals enable)',
    },
  );
  return checks;
}

export function buildCli(): Command {
  const program = new Command('pocket-agent')
    .description('Pocket Agent Local Agent: connect this PC to your Pocket Agent dashboard.')
    .version(version, '-v, --version')
    .commandsGroup('Advanced:');

  program
    .command('connect')
    .helpGroup('Commands:')
    .alias('setup')
    .description('Connect this PC to Pocket Agent: everything in one step (safe to run again)')
    .argument('[code]', 'pairing code from the app (Add device); without one, a QR code is shown to scan')
    .option('--api <url>', 'Pocket Agent server (default: the hosted one)')
    .option('--name <name>', 'name shown in the app', os.hostname())
    .option('--workspace <folders...>', 'folders where your phone may start Claude sessions')
    .option('--approvals', 'answer permission requests from your phone')
    .option('-y, --yes', "don't ask questions; keep defaults")
    .option('--no-hooks', "don't connect Claude Code sessions you start yourself")
    .option('--no-autostart', "don't start at sign-in")
    .option('--no-guardian', "don't turn on automatic recovery (the Guardian; recommended, Windows)")
    .action((code: string | undefined, opts: ConnectOptions) => connectThisPc(code, opts));

  program
    .command('status')
    .helpGroup('Commands:')
    .description('Is this PC connected? Pairing, background service and connection at a glance')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const home = agentHome();
      const config = await loadConfig(home);
      if (opts.json) {
        const pid = await runningPid(home);
        const live = pid ? await liveStatus(home) : null;
        return console.log(
          JSON.stringify({
            version,
            protocolVersion: PROTOCOL_VERSION,
            home,
            paired: !!config && !config.revokedAt,
            revoked: !!config?.revokedAt,
            apiUrl: config?.apiUrl ?? null,
            deviceId: config?.deviceId ?? null,
            deviceName: config?.deviceName ?? null,
            running: !!pid,
            online: !!live?.connected,
            authProblem: !!(live as { authProblem?: boolean } | null)?.authProblem,
            supervised: (await queryLock(home, 'supervisor')).state !== 'free',
            desired: (() => {
              const d = readDesiredState(home);
              return { state: d.state, reason: d.reason ?? null, keepChats: keepsChats(d) };
            })(),
          }),
        );
      }
      heading(`Pocket Agent ${version}`);
      const checks = await runChecks(false);
      for (const c of checks) line(c.mark, c.label, c.detail);
      const online = checks.find((c) => c.label === 'Online')?.mark === 'ok';
      console.log(
        online
          ? `\n${green('This PC is online.')} ${dim(config ? `Server: ${new URL(config.apiUrl).host}` : '')}`
          : `\n${red('This PC is not online.')} Run ${bold('pocket-agent doctor')} to find out why.`,
      );
    });

  program
    .command('doctor')
    .helpGroup('Commands:')
    .description('Check every part of the setup and explain what is wrong')
    .option('--fix', 'repair what can be repaired safely')
    .action(async (opts: { fix?: boolean }) => {
      heading('Pocket Agent doctor');
      const checks = await runChecks(true);
      for (const c of checks) line(c.mark, c.label, c.detail);
      const broken = checks.filter((c) => c.mark === 'fail' || c.mark === 'warn');
      if (!broken.length) return void console.log(`\n${green('Everything looks good.')}`);
      const fixable = broken.filter((c) => c.fix);
      if (opts.fix && fixable.length) {
        heading('Repairing');
        for (const c of fixable) {
          try {
            line('ok', c.label, await c.fix!());
          } catch (e) {
            line('fail', c.label, (e as Error).message);
          }
        }
      }
      const todo = opts.fix ? broken.filter((c) => !c.fix) : broken;
      const hints = todo.filter((c) => c.hint);
      if (hints.length) {
        heading('What to do');
        for (const c of hints) console.log(`  ${bold(c.label)}: ${c.hint!.split('\n').join('\n    ')}`);
      }
      if (!opts.fix && fixable.length) {
        console.log(
          `\nRun ${bold('pocket-agent doctor --fix')} to repair ${fixable.map((c) => c.label).join(', ')}.`,
        );
      }
      process.exitCode = 1;
    });

  program
    .command('disconnect')
    .helpGroup('Commands:')
    .description(
      'Disconnect this PC: stop Pocket Agent, remove the Claude Code link, start-at-sign-in and credentials',
    )
    .option('-y, --yes', "don't ask for confirmation")
    .action(async (opts: { yes?: boolean }) => {
      if (!opts.yes && !(await confirm('Disconnect this PC from Pocket Agent?', false))) return;
      await disconnectThisPc();
      console.log(`\n${green('Disconnected.')} Remove this PC under Devices in the app as well.`);
    });

  program
    .command('update')
    .helpGroup('Commands:')
    .description('Update Pocket Agent to the latest version and restart it')
    .option('--package <spec>', 'install this npm package spec instead of the latest release (testing)')
    .action(async (opts: { package?: string }) => {
      const home = agentHome();
      if (await insidePocketAgent(home)) {
        fail(
          'Not updating from inside a chat that Pocket Agent runs: the update stops Pocket Agent, which ends this chat before the update can finish. Run `pocket-agent update` in a terminal on this PC.',
          2,
        );
      }
      requireStableInstall('Updating');
      let target: string;
      let spec: string;
      if (opts.package) {
        spec = opts.package;
        target = '';
      } else {
        target = (await npmOutput(['view', PACKAGE_NAME, 'version'])).trim();
        if (!/^\d+\.\d+\.\d+/.test(target))
          fail(`Could not reach npm. Try: npm install -g ${PACKAGE_NAME}@latest`);
        if (compareVersions(target, version) <= 0)
          return void console.log(`Pocket Agent ${version} is the latest version.`);
        spec = `${PACKAGE_NAME}@${target}`;
      }
      console.log(`Updating Pocket Agent ${version} → ${target || spec}…`);
      const r = await safeUpdate(home, spec, target);
      console.log(r.message);
      if (!r.ok) process.exit(1);
    });

  program
    .command('uninstall')
    .helpGroup('Commands:')
    .description('Disconnect this PC and remove Pocket Agent and all its data')
    .option('-y, --yes', "don't ask for confirmation (the PC stays listed in the app unless --revoke)")
    .option('--revoke', 'also remove this PC from your account (it must be paired again to be used)')
    .action(async (opts: { yes?: boolean; revoke?: boolean }) => {
      if (!opts.yes && !(await confirm('Remove Pocket Agent and all its data from this PC?', false))) return;
      // Revocation is only ever what the person asked for, and needs the credentials that
      // disconnecting removes: so it is decided and done first.
      const revoke = await decideRevoke({ ...opts, interactive: interactive(), ask: confirm });
      let revoked = false;
      if (revoke) {
        const conf = await loadConfig(agentHome()).catch(() => null);
        const secret = await createSecretStore(agentHome())
          .load()
          .catch(() => null);
        if (!conf?.deviceId || !conf.apiUrl || !secret) {
          line('warn', 'Account', 'this PC is not paired here; nothing to remove from your account');
        } else {
          const r = await withSpinner('Removing this PC from your account…', () =>
            revokeThisDevice({ apiUrl: conf.apiUrl, deviceId: conf.deviceId, secret }),
          );
          if (r.ok) {
            revoked = true;
            line('ok', 'Account', r.alreadyRevoked ? 'this PC was already removed' : 'this PC removed');
          } else {
            line(
              'warn',
              'Account',
              r.reason === 'unreachable'
                ? `couldn't reach Pocket Agent (${r.detail}); remove this PC under Devices in the app`
                : `the server refused (${r.detail}); remove this PC under Devices in the app`,
            );
          }
        }
      }
      await disconnectThisPc('uninstall');
      await rm(agentHome(), { recursive: true, force: true }).catch(() => undefined);
      line('ok', 'Data', `removed ${agentHome()}`);
      const code = await npmGlobal(['uninstall', '-g', PACKAGE_NAME]);
      if (code === 0) line('ok', 'Program', 'uninstalled');
      else line('warn', 'Program', `npm failed; remove it with: npm uninstall -g ${PACKAGE_NAME}`);
      console.log(
        revoked
          ? `\n${green('Pocket Agent was removed,')} and this PC is no longer on your account.`
          : `\n${green('Pocket Agent was removed.')} Remove this PC under Devices in the app as well.`,
      );
    });

  program
    .command('pair')
    .description('Pair this PC: with the code from the app (Devices → Add device), or by a QR code')
    .argument('[code]', 'pairing code, e.g. 7KQ2M9 (any case); without one, a QR code is shown to scan')
    .option('--api <url>', 'Pocket Agent API URL', process.env['POCKET_AGENT_API_URL'] ?? DEFAULT_API_URL)
    .option('--name <name>', 'name shown in the dashboard', os.hostname())
    .action(async (code: string | undefined, opts: { api: string; name: string }) => {
      if (code) await pairThisPc(code, opts.api, opts.name);
      else await pairWithQr(opts.api, opts.name);
      console.log(`Paired as "${opts.name}". Start the agent with: pocket-agent start`);
    });

  program
    .command('start')
    .description('Connect to Pocket Agent and report Claude Code sessions')
    .option('--background', 'run without a terminal window (output goes to agent.log)')
    .action(async (opts: { background?: boolean }) => {
      if (opts.background) return startInBackground();
      const home = agentHome();
      const { config, secret } = await requirePaired(home);
      const supervised = process.env['POCKET_AGENT_SUPERVISED'] === '1';
      // One agent per PC (per state folder), held by the OS: freed the moment a holder dies.
      const got = await InstanceLock.acquire(home, 'agent', version);
      if (!('lock' in got)) {
        const h = got.held;
        console.log(`Pocket Agent is already running${h.state === 'held' ? ` (PID ${h.info.pid})` : ''}.`);
        process.exit(0);
      }
      const instance = got.lock;
      // An older version (from before the lock) may still run: never two agents for one device.
      const legacy = await pidFileAgent(home);
      if (legacy) {
        instance.release();
        fail(
          `An older Pocket Agent is running (PID ${legacy}). Stop it first: pocket-agent stop`,
          supervised ? 75 : 1,
        );
      }
      await writePidFile(home);
      process.on('exit', () => clearPidFileSync(home));
      // An explicit start (not one made by the supervisor) means "keep it running".
      if (!supervised) setDesiredRunning(home, 'start');
      // Everything the agent starts (chats, their shells and tools) can tell it runs inside it.
      process.env['POCKET_AGENT_RUNTIME_PID'] = String(process.pid);
      process.on('uncaughtException', (e) => {
        log('error', `unexpected error: ${e.stack ?? e.message}`);
        // Under supervision, start over clean; without it, keep going (nothing would restart it).
        if (supervised) setTimeout(() => process.exit(70), 500);
      });
      process.on('unhandledRejection', (e) => {
        log('error', `unhandled rejection: ${String((e as Error)?.stack ?? e)}`);
      });
      void refreshSupervision();
      // Load the SDK only when the agent actually runs.
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      let stopping = false;
      const shutdown = (o: { keepChats?: boolean } = {}) => {
        if (stopping) return;
        stopping = true;
        log('info', o.keepChats ? 'Restarting (chats in session hosts keep running)…' : 'Stopping…');
        // A stop that hangs must not keep a dead agent around.
        setTimeout(() => process.exit(0), 20_000).unref();
        void service
          .stop(o)
          .catch(() => undefined)
          .finally(() => {
            instance.release();
            process.exit(0);
          });
      };
      const service = new AgentService({
        home,
        apiUrl: config.apiUrl,
        deviceId: config.deviceId,
        secret,
        agentVersion: version,
        platform: currentPlatform(),
        query: query as unknown as QueryFn,
        log,
        mcpBridge: bridgeLauncher(path.dirname(CLI_PATH)),
        onShutdownRequest: shutdown,
        sessionHosts: sessionHostsOn(home)
          ? { launch: outsideLauncher(process.execPath, sessionHostScript(), home) }
          : null,
        reloadSecret: () => createSecretStore(home).load(),
      });
      const link = service.link;
      link.on('log', log);
      link.on('connected', () =>
        log('info', `Connected to ${new URL(config.apiUrl).origin} as "${config.deviceName}"`),
      );
      link.on('disconnected', (code, willRetry, ms) =>
        log(
          'warn',
          `Disconnected (code ${code})${willRetry ? `; reconnecting in ${(ms / 1000).toFixed(1)}s` : ''}`,
        ),
      );
      link.on('authRejected', (n, ms) =>
        log(
          'error',
          `The server rejected this device's credentials (${n} time${n === 1 ? '' : 's'} in a row); trying again in ${Math.round(ms / 1000)}s. If this PC was removed in the app, connect it again: pocket-agent connect`,
        ),
      );
      link.on('replaced', (n, ms) =>
        log(
          'warn',
          `Another connection for this device took over (${n} time${n === 1 ? '' : 's'} in a row); reconnecting in ${Math.round(ms / 1000)}s. Is Pocket Agent also running on another PC with the same pairing?`,
        ),
      );
      link.on('stopped', async (reason) => {
        if (reason === 'stopped') {
          if (!stopping) shutdown();
          return;
        }
        // Revoked: the only reason the link gives up. Credentials are dead.
        stopping = true;
        await service.stop().catch(() => undefined);
        await createSecretStore(home).clear();
        await saveConfig(home, { ...config, revokedAt: new Date().toISOString() });
        setDesiredStopped(home, 'revoked');
        log(
          'error',
          'This device was revoked from the dashboard. Credentials removed. Pair again to reconnect.',
        );
        instance.release();
        process.exit(3);
      });
      process.on('SIGINT', () => shutdown());
      process.on('SIGTERM', () => shutdown());
      log('info', `Pocket Agent Local Agent ${version} starting${supervised ? ' (supervised)' : ''}`);
      try {
        await service.start();
      } catch (e) {
        log('error', `could not start: ${(e as Error).stack ?? (e as Error).message}`);
        instance.release();
        process.exit(supervised ? 70 : 1);
      }
      if (!service.hooksAreInstalled) {
        log(
          'warn',
          'Claude Code hooks are not installed: sessions you start yourself show coarse status only. ' +
            'Run: pocket-agent hooks install',
        );
      }
    });

  program
    .command('stop')
    .description('Stop Pocket Agent on this PC (it stays stopped until you start it again)')
    .action(async () => {
      const home = agentHome();
      if (await insidePocketAgent(home)) {
        fail(
          'Not stopping: this runs inside a chat that Pocket Agent runs, and stopping Pocket Agent ends this chat and leaves the PC offline. To restart it, run: pocket-agent restart',
          2,
        );
      }
      try {
        const stopped = await stopAgent(setupContext(), 'user_stop');
        console.log(
          stopped
            ? 'Pocket Agent stopped. It stays stopped (also after sign-in) until: pocket-agent start --background'
            : 'Pocket Agent is not running. It stays stopped until: pocket-agent start --background',
        );
      } catch (e) {
        fail((e as Error).message);
      }
    });

  program
    .command('restart')
    .description('Restart Pocket Agent (safe from a chat: the restart is carried out outside it)')
    .action(async () => {
      const home = agentHome();
      await requirePaired(home);
      const inside = await insidePocketAgent(home);
      const before = await queryLock(home, 'agent');
      const via = await restartAgent(setupContext());
      if (inside) {
        console.log(
          sessionHostsOn(home)
            ? 'Restart requested. Pocket Agent restarts in a few seconds; this chat keeps running through it.'
            : "Restart requested. Pocket Agent restarts in a few seconds; this chat's current turn is marked interrupted, and the chat continues with your next message.",
        );
        return;
      }
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const now = await queryLock(home, 'agent');
        if (now.state === 'held' && (before.state !== 'held' || now.info.pid !== before.info.pid)) {
          const online = await waitOnline(home, Math.max(5_000, deadline - Date.now()));
          return void console.log(
            online.ok
              ? `Pocket Agent restarted (PID ${now.info.pid}) and is online.`
              : `Pocket Agent restarted (PID ${now.info.pid}) but is not online yet: run pocket-agent doctor`,
          );
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      fail(`Restart requested (${via}) but no new agent started within a minute. Log: ${logFile(home)}`);
    });

  program
    .command('guardian')
    .description(
      'Automatic recovery (Windows): the Guardian keeps Pocket Agent recoverable on its own (on|off|status, actions on|off|status)',
    )
    .argument('<state>', 'on, off, status or actions')
    .argument('[value]', 'for actions: on, off or status')
    .option('--impl <impl>', 'with on: node (default) or go, the native Guardian (beta)')
    .option('--binary <path>', 'with on --impl go: the guardian.exe to install')
    .action(async (state: string, value: string | undefined, opts: { impl?: string; binary?: string }) => {
      const home = agentHome();
      if (process.platform !== 'win32') fail('The Guardian is for Windows for now.');
      if (opts.impl !== undefined && opts.impl !== 'node' && opts.impl !== 'go') fail('Use: --impl node | go');
      if ((opts.impl !== undefined || opts.binary !== undefined) && state !== 'on')
        fail('--impl and --binary go with: pocket-agent guardian on');
      if (opts.binary !== undefined && opts.impl !== 'go') fail('--binary needs --impl go');
      if (state === 'actions') {
        // Remote actions (restart, start, stop, status, diagnostics, repair) from the app, through
        // the Guardian. Off until the PC's owner turns them on here.
        if (value === 'on') {
          setIntent(home, { guardianActions: 'on' });
          const intent = readIntent(home);
          console.log(
            intent.guardian === 'on'
              ? 'Remote actions on: the Pocket Agent app can restart, start, stop, check and repair this PC through the Guardian, and collect redacted diagnostics. After a fresh sign-in in the app it can also roll back, reinstall or update Pocket Agent (versions verified against a signed release list), reset a state file or fix the API address. Turn them off with: pocket-agent guardian actions off'
              : 'Remote actions on, recorded. They work once the Guardian is on: pocket-agent guardian on',
          );
        } else if (value === 'off') {
          setIntent(home, { guardianActions: 'off' });
          console.log('Remote actions off: the Guardian refuses every action from the app.');
        } else if (value === 'status' || value === undefined) {
          const intent = readIntent(home);
          console.log(
            JSON.stringify(
              {
                actions: intent.guardianActions ?? 'off',
                guardian: intent.guardian ?? 'off',
                keyRegistered: guardianKeyRegistered(home),
                recent: new ActionJournal(actionsJournalFile(home), Date.now, true).recent(10).map((r) => ({
                  actionId: r.actionId,
                  type: r.type ?? null,
                  outcome: r.outcome?.outcome ?? (r.started ? 'running' : null),
                  detail: r.outcome?.detail ?? null,
                  at: new Date(r.last).toISOString(),
                  reported: !!r.done,
                })),
              },
              null,
              2,
            ),
          );
        } else fail('Use: pocket-agent guardian actions on | off | status');
        return;
      }
      if (state === 'on') {
        requireStableInstall('The Guardian');
        const r = await turnGuardianOn(home, opts.impl === 'go' ? { impl: 'go', ...(opts.binary ? { binary: opts.binary } : {}) } : {});
        if (!r.ok) fail(r.message);
        console.log(
          `Guardian on${r.impl === 'go' ? ` (Go ${r.nativeVersion ?? ''}, beta; back to Node with: pocket-agent guardian on)` : ''} (task "${r.task}"). It keeps Pocket Agent recoverable even when the agent itself can't run; ${r.reporting}.`,
        );
      } else if (state === 'off') {
        // Off is recorded and the Guardian stopped even when its task can't be removed (then said so).
        let taskLeft: Error | null = null;
        await removeGuardian(home, defaultAgentHome()).catch((e: Error) => {
          taskLeft = e;
        });
        const conf = await loadConfig(home).catch(() => null);
        const secret = await createSecretStore(home)
          .load()
          .catch(() => null);
        if (conf?.deviceId && conf.apiUrl && secret)
          await unregisterGuardianKey({
            apiUrl: conf.apiUrl,
            authorization: deviceAuthHeader(conf.deviceId, secret),
          });
        if (taskLeft)
          fail(
            `The Guardian is off and stopped (it exits at once if its task starts it), but its task stays: ${(taskLeft as Error).message}`,
          );
        console.log('Guardian off. Nothing will turn it back on until you run: pocket-agent guardian on');
      } else if (state === 'status') {
        const st = await guardianStatus(home, defaultAgentHome());
        let health: unknown = null;
        try {
          health = JSON.parse(readFileSync(guardianHealthFile(home), 'utf8'));
        } catch {
          /* not yet */
        }
        console.log(
          JSON.stringify(
            {
              intent: st.intent ?? 'off',
              task: st.task,
              running:
                st.process.state === 'held'
                  ? { pid: st.process.info.pid, version: st.process.info.version }
                  : false,
              health,
            },
            null,
            2,
          ),
        );
      } else fail('Use: pocket-agent guardian on | off | status | actions on|off|status');
    });

  program
    .command('session-hosts', { hidden: true })
    .description(
      'Experimental: keep Codex and Claude Code chats running across Pocket Agent restarts (on|off|status)',
    )
    .argument('<state>', 'on, off or status')
    .action(async (state: string) => {
      const home = agentHome();
      const file = path.join(home, 'features.json');
      let current: Record<string, unknown> = {};
      try {
        current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      } catch {
        /* none yet */
      }
      if (state === 'status')
        return void console.log(`Session hosts: ${sessionHostsOn(home) ? 'on' : 'off'}`);
      if (state !== 'on' && state !== 'off') fail('Use: pocket-agent session-hosts on|off|status');
      writeFileSync(file, JSON.stringify({ ...current, sessionHosts: state === 'on' }, null, 2));
      console.log(`Session hosts ${state}. Takes effect at the next restart: pocket-agent restart`);
    });

  program.command('__restart-helper', { hidden: true }).action(async () => {
    await restartHelper(setupContext());
  });

  const autostart = program
    .command('autostart')
    .description('Start Pocket Agent at sign-in and restart it whenever it stops (Windows, WSL)');
  autostart.command('enable').action(async () => {
    try {
      await enableStartAtSignIn();
    } catch (e) {
      fail((e as Error).message);
    }
  });
  autostart.command('disable').action(async () => {
    try {
      const home = agentHome();
      // Recorded first: the Guardian must not put back what the user turned off.
      setIntent(home, { supervision: 'off' });
      const task = supervisionKind() ? await removeSupervision(supervisionContext()) : false;
      const runKey =
        supervisionKind() === 'windows'
          ? await disableAutostart(undefined, autostartValueName(home, defaultAgentHome())).catch(() => false)
          : false;
      console.log(
        task || runKey
          ? 'Start at sign-in turned off. Pocket Agent keeps running now, but nothing restarts it if it stops.'
          : 'Start at sign-in was already off.',
      );
    } catch (e) {
      fail((e as Error).message);
    }
  });
  autostart.command('status').action(async () => {
    if (!supervisionKind()) return void console.log('Start at sign-in: not supported on this OS yet');
    const st = await supervisionStatus(supervisionContext());
    console.log(
      st.task.installed
        ? `Start at sign-in: on (Task Scheduler${st.task.status ? `, ${st.task.status}` : ''})\n  ${st.task.command}\nSupervisor: ${st.supervisor.state === 'held' ? `running (PID ${st.supervisor.info.pid})` : st.supervisor.state}`
        : 'Start at sign-in: off',
    );
  });

  program
    .command('rotate')
    .description("Replace this device's secret with a new one")
    .action(async () => {
      const home = agentHome();
      const { config, secret } = await requirePaired(home);
      try {
        const next = await rotateSecret(config.apiUrl, config.deviceId, secret);
        // Save first: the server keeps the old secret valid until the new one is used once.
        await createSecretStore(home).save(next);
        await confirmSecret(config.apiUrl, config.deviceId, next);
        console.log('Device secret rotated. The previous secret no longer works.');
      } catch (e) {
        fail(e instanceof ApiRequestError ? e.message : (e as Error).message);
      }
    });

  program
    .command('unpair')
    .description("Forget this PC's credentials locally (revoke it in the dashboard too)")
    .action(async () => {
      const home = agentHome();
      await createSecretStore(home).clear();
      await deleteConfig(home);
      console.log('Local credentials removed. Also revoke this device under Devices in the dashboard.');
    });

  // ── What remote users may do on this PC (enforced here) ─────────────────────
  /** Tells a running agent to pick up policy changes; fine if it isn't running. */
  const reloadAgent = async (focus?: string) => {
    try {
      await callLocalAgent(agentHome(), 'POST', '/policy/reload', focus ? { focus } : undefined);
      console.log('The running agent picked up the change.');
    } catch {
      console.log('Takes effect the next time the agent starts.');
    }
  };

  const projects = program
    .command('projects')
    .description('Folders where managed sessions may be started from the dashboard');

  projects
    .command('add')
    .argument('<dir>', 'project folder')
    .option('--name <name>', 'name shown in the dashboard')
    .action(async (dir: string, opts: { name?: string }) => {
      const full = path.resolve(dir);
      const st = await stat(full).catch(() => null);
      if (!st?.isDirectory()) fail(`Not a folder: ${full}`);
      const home = agentHome();
      const policy = await loadPolicy(home);
      if (isAllowedProject(policy, full)) {
        console.log(`Already allowed: ${full}`);
        // An open "Add a workspace" on the phone goes to it.
        await callLocalAgent(home, 'POST', '/policy/reload', { focus: full }).catch(() => undefined);
        return;
      }
      if (policy.projects.length >= 50) fail('At most 50 projects.');
      policy.projects.push({ name: (opts.name ?? path.basename(full)).slice(0, 200), path: full });
      await savePolicy(home, policy);
      console.log(`Allowed: ${full}`);
      await reloadAgent(full);
    });

  projects
    .command('remove')
    .argument('<dir>', 'project folder')
    .action(async (dir: string) => {
      const home = agentHome();
      const policy = await loadPolicy(home);
      const target = normalizeProjectPath(dir);
      const next = policy.projects.filter((p) => normalizeProjectPath(p.path) !== target);
      if (next.length === policy.projects.length) return console.log('That folder was not on the list.');
      await savePolicy(home, { ...policy, projects: next });
      console.log(`Removed: ${path.resolve(dir)}`);
      await reloadAgent();
    });

  projects.command('list').action(async () => {
    const { projects: list } = await loadPolicy(agentHome());
    if (!list.length) return console.log('No projects. Add one with: pocket-agent projects add <folder>');
    for (const p of list) console.log(`${p.name.padEnd(24)} ${p.path}`);
  });

  program
    .command('folders')
    .description('Which folders the phone may open: all (home + drives) or only allowed projects')
    .argument('[mode]', 'all | restrict | status', 'status')
    .action(async (mode: string) => {
      const home = agentHome();
      const policy = await loadPolicy(home);
      const show = (p: Policy) =>
        console.log(
          p.folderAccess === 'all'
            ? 'All folders: home and every drive, except system folders (Windows, Program Files, AppData) and hidden ones.'
            : `Only allowed projects (${p.projects.length}). Manage them with: pocket-agent projects add|remove|list`,
        );
      if (mode === 'status') return show(policy);
      if (mode !== 'all' && mode !== 'restrict') fail('Use: pocket-agent folders all | restrict | status');
      const next: Policy = { ...policy, folderAccess: mode === 'all' ? 'all' : 'allowed' };
      await savePolicy(home, next);
      show(next);
      await reloadAgent();
    });

  const instructions = program
    .command('instructions')
    .description('Instructions to Claude Code sessions you start yourself (VS Code, terminal)');
  const setInstructions = async (on: boolean) => {
    const home = agentHome();
    await savePolicy(home, { ...(await loadPolicy(home)), observedInstructions: on });
    console.log(
      on
        ? 'Enabled. Chats you start in VS Code or a terminal can receive messages from your phone: while Claude works, at its next step; while it is idle, at once (Pocket Agent continues that chat on this PC). Claude Code still asks for every permission.'
        : 'Disabled. Only managed sessions can receive instructions.',
    );
    await reloadAgent();
  };
  const attachments = program
    .command('attachments')
    .description('Show photos and PDFs you attach to prompts in your editor in the Pocket Agent chat');
  const setAttachments = async (on: boolean) => {
    const home = agentHome();
    await savePolicy(home, { ...(await loadPolicy(home)), shareAttachments: on });
    console.log(
      on
        ? 'On. Photos and PDFs you attach to a prompt in your editor are uploaded to your Pocket Agent account so the chat can show them. Files are deleted after 30 days; a small preview stays. Files sent to you from the app are always downloaded to this PC.'
        : 'Off. Files you attach in your editor stay on this PC.',
    );
    await reloadAgent();
  };
  attachments.command('enable').action(() => setAttachments(true));
  attachments.command('disable').action(() => setAttachments(false));
  attachments.command('status').action(async () => {
    console.log((await loadPolicy(agentHome())).shareAttachments ? 'Enabled' : 'Disabled (default)');
  });

  instructions.command('enable').action(() => setInstructions(true));
  instructions.command('disable').action(() => setInstructions(false));
  instructions.command('status').action(async () => {
    const { observedInstructions } = await loadPolicy(agentHome());
    console.log(observedInstructions ? 'Enabled' : 'Disabled (default)');
  });

  // Waking idle sessions is automatic now (with instructions on); kept, hidden, for old scripts.
  instructions
    .command('wake', { hidden: true })
    .argument('[state]')
    .action(() => console.log('Idle sessions are woken automatically now; nothing to set.'));

  const approvals = program
    .command('approvals')
    .description('Answer Claude Code permission requests from the dashboard (on by default)');
  const setApprovals = async (on: boolean) => {
    const home = agentHome();
    await savePolicy(home, { ...(await loadPolicy(home)), remoteApproval: on });
    if (on) {
      console.log('Enabled.');
      console.log(
        '- Managed sessions: permission requests wait for your decision in the dashboard (denied after 10 min).',
      );
      console.log(
        '- Sessions you start yourself: only while Away mode is on (switch it in the dashboard, under Devices).',
      );
      console.log(
        '  Otherwise Claude Code asks on this PC as usual. Unanswered requests fall back to the PC after 5 min.',
      );
      const st = await hooksStatus(defaultSettingsPath());
      if (st.installed && (st.permissionTimeoutS ?? 0) < PERMISSION_HOOK_TIMEOUT_S) {
        console.log('');
        console.log(
          'Your installed hooks are from an older version. Update them with: pocket-agent hooks install',
        );
      }
    } else {
      console.log('Disabled. Permission requests are answered on this PC only (managed sessions: denied).');
    }
    await reloadAgent();
  };
  approvals.command('enable').action(() => setApprovals(true));
  approvals.command('disable').action(() => setApprovals(false));
  approvals.command('status').action(async () => {
    const { remoteApproval } = await loadPolicy(agentHome());
    console.log(remoteApproval ? 'Enabled (default)' : 'Disabled');
  });

  const workflows = program
    .command('workflows')
    .description('Scheduled workflows on this PC (off until you enable them)');
  const setWorkflows = async (on: boolean) => {
    const home = agentHome();
    await savePolicy(home, { ...(await loadPolicy(home)), workflows: on });
    console.log(
      on
        ? 'Enabled. Approved workflows run on their schedule while Pocket Agent runs on this PC.'
        : 'Disabled. No scheduled workflow runs on this PC, and Run now is refused.',
    );
    await reloadAgent();
  };
  workflows.command('enable').action(() => setWorkflows(true));
  workflows.command('disable').action(() => setWorkflows(false));
  workflows.command('status').action(async () => {
    const { workflows: on } = await loadPolicy(agentHome());
    console.log(on === true ? 'Enabled' : 'Disabled (default)');
  });

  // ── Claude Code integration ────────────────────────────────────────────────
  const hooks = program
    .command('hooks')
    .description('Connect Claude Code sessions you start yourself (VS Code, terminal)');
  const settingsHelp = 'Claude Code settings file (default: ~/.claude/settings.json)';

  hooks
    .command('install')
    .description('Add Pocket Agent observe-only hooks to Claude Code settings (backs the file up first)')
    .option('--settings <file>', settingsHelp)
    .action(async (opts: { settings?: string }) => {
      requireStableInstall('Installing hooks');
      await installClaudeHooks(opts.settings);
    });

  hooks
    .command('uninstall')
    .helpGroup('Commands:')
    .description('Remove Pocket Agent hooks (other hooks are left untouched)')
    .option('--settings <file>', settingsHelp)
    .action(async (opts: { settings?: string }) => {
      try {
        const r = await uninstallHooks(opts.settings ?? defaultSettingsPath());
        console.log(
          r.removed
            ? `Removed ${r.removed} Pocket Agent hook entries.`
            : 'No Pocket Agent hooks were installed.',
        );
      } catch (e) {
        fail((e as Error).message);
      }
    });

  hooks
    .command('status')
    .helpGroup('Commands:')
    .description('Show whether Pocket Agent hooks are installed')
    .option('--settings <file>', settingsHelp)
    .action(async (opts: { settings?: string }) => {
      const file = opts.settings ?? defaultSettingsPath();
      const st = await hooksStatus(file);
      console.log(
        st.installed ? `Installed in ${file} (${st.events.length} events)` : `Not installed in ${file}`,
      );
    });

  program
    .command('run')
    .description('Start a managed Claude Code session on this PC (the agent must be running)')
    .argument('<prompt...>', 'first instruction for Claude')
    .option('--cwd <dir>', 'project directory', process.cwd())
    .option('--model <model>', 'Claude model (defaults to your Claude Code setting)')
    .action(async (words: string[], opts: { cwd: string; model?: string }) => {
      try {
        const r = await callLocalAgent(agentHome(), 'POST', '/sessions', {
          projectPath: path.resolve(opts.cwd),
          prompt: words.join(' '),
          ...(opts.model ? { model: opts.model } : {}),
        });
        if (r.status !== 201) fail((r.body as { error?: string } | null)?.error ?? `HTTP ${r.status}`);
        console.log(`Started managed session ${(r.body as { externalSessionId: string }).externalSessionId}`);
      } catch (e) {
        fail((e as Error).message);
      }
    });

  program
    .command('sessions')
    .description('List the Claude Code sessions the running agent knows about')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      try {
        const r = await callLocalAgent(agentHome(), 'GET', '/sessions');
        const list = r.body as Array<{
          externalSessionId: string;
          mode: string;
          status: string;
          projectPath: string;
        }>;
        // Hosted chats, from the host records and the runtime, so the two counts are never
        // silently different (27 Dec 2026: Guardian said 3 hosts, this said "No live sessions").
        const st = await callLocalAgent(agentHome(), 'GET', '/status', undefined, 10_000).catch(() => null);
        const chats = (st?.body as { chats?: { running: string[]; claimed: string[]; known: string[] } } | null)
          ?.chats;
        const hosted = (await liveHosts(agentHome()).catch(() => []))
          .map((h) => (h.meta?.provider === 'claude-code' ? h.meta.chatId : undefined))
          .filter((id): id is string => !!id);
        const shown = new Set(list.map((x) => x.externalSessionId));
        const notShown = hosted.filter((id) => !shown.has(id));
        if (opts.json) return console.log(JSON.stringify(chats ? { sessions: list, hosted, chats } : list));
        if (!list.length) console.log('No live sessions.');
        for (const x of list) {
          console.log(`${x.externalSessionId}  ${x.mode.padEnd(8)} ${x.status.padEnd(20)} ${x.projectPath}`);
        }
        if (hosted.length) console.log(`
${hosted.length} chat(s) running in session hosts.`);
        for (const id of notShown) {
          const why = chats?.claimed.includes(id)
            ? 'being picked up by the runtime'
            : chats?.running.includes(id)
              ? 'run by the runtime but missing from its live sessions (it announces them again)'
              : 'not known to the runtime';
          console.log(`  ${id}  ${why}`);
        }
      } catch (e) {
        fail((e as Error).message);
      }
    });

  program
    .command('stop-session')
    .description('Stop a managed session')
    .argument('<id>', 'session id from `pocket-agent sessions`')
    .action(async (id: string) => {
      try {
        const r = await callLocalAgent(agentHome(), 'POST', `/sessions/${encodeURIComponent(id)}/stop`);
        if (r.status === 404) fail('No managed session with that id (only managed sessions can be stopped).');
        console.log('Stopped.');
      } catch (e) {
        fail((e as Error).message);
      }
    });

  registerMcpCommands(program);
  registerShellCommand(program);

  return program;
}

await buildCli().parseAsync();
