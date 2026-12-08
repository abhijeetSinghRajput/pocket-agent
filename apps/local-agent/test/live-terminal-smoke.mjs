// Opt-in smoke test. Launches installed agents through the real Pocket Agent adapters.
// From the repo root: node apps/local-agent/test/live-terminal-smoke.mjs [provider ...]
// Uses an isolated local ingest server and no connected Pocket Agent account or optional integrations.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { sameShellOwner } from '@pocket-agent/protocol';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ApprovalBroker } from '../dist/approvals.js';
import { IngestServer } from '../dist/ingest-server.js';
import { AgentIntegrations, bridgeLauncher } from '../dist/integrations/agent-servers.js';
import { SessionRefs } from '../dist/integrations/phone-approver.js';
import { SessionRegistry } from '../dist/sessions/registry.js';
import { Shells } from '../dist/shells.js';
import { TerminalLauncher } from '../dist/terminal-launcher.js';
import { AntigravitySessions, spawnAcp } from '../dist/providers/antigravity/sessions.js';
import { ManagedSessions } from '../dist/providers/claude-code/managed.js';
import { CodexSessions } from '../dist/providers/codex/sessions.js';
import { spawnAppServer } from '../dist/providers/codex/rpc.js';
import { CopilotSessions, COPILOT_PROFILE, spawnCopilotAcp } from '../dist/providers/copilot/copilot.js';
import { CursorSessions, CURSOR_PROFILE, spawnCursorAcp } from '../dist/providers/cursor/cursor.js';
import { OpencodeSessions, OPENCODE_PROFILE, spawnOpencodeAcp } from '../dist/providers/opencode/sessions.js';

const home = mkdtempSync(path.join(os.tmpdir(), 'pa-terminal-smoke-'));
const project = path.join(home, 'project');
const otherFolder = path.join(project, 'nested');
mkdirSync(otherFolder, { recursive: true });
process.env.POCKET_AGENT_HOME = home;
const dist = path.resolve(import.meta.dirname, '../dist');
const cli = path.join(dist, 'cli.js');
const bin = path.join(home, 'bin');
mkdirSync(bin);
if (process.platform === 'win32') {
  writeFileSync(path.join(bin, 'pocket-agent.cmd'), `@"${process.execPath}" "${cli}" %*\r\n`);
} else {
  writeFileSync(path.join(bin, 'pocket-agent'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
    mode: 0o700,
  });
}
process.env.PATH = bin + path.delimiter + process.env.PATH;
const marker = 'POCKET_AGENT_TERMINAL_SMOKE';
const command = `echo ${marker}`;
const longCommand = process.platform === 'win32' ? 'ping -n 25 127.0.0.1' : 'ping -c 25 127.0.0.1';
const broker = new ApprovalBroker();
const permissions = { broker, enabled: () => true };
const errors = new Map();
const evidence = new Map();
const describe = (key, data) => evidence.set(key, [...(evidence.get(key) ?? []), data].slice(-20));
const registry = new SessionRegistry((e) => {
  if (!e.sessionId) return;
  if (e.eventType === 'agent.error') errors.set(e.sessionId, String(e.payload.message).slice(0, 350));
  if (e.eventType === 'agent.session.updated') describe(e.sessionId, { stage: e.payload.status });
  if (e.eventType === 'agent.tool.completed' || e.eventType === 'agent.tool.failed')
    describe(e.sessionId, { event: e.eventType, tool: e.payload.toolName });
  if (e.eventType !== 'agent.permission.requested') return;
  const input = String(e.payload.input);
  const safe =
    input.includes(marker) ||
    input.includes(longCommand) ||
    input.includes('prepare_launch') ||
    input.includes('pocket_agent_terminal');
  describe(e.sessionId, { permission: e.payload.toolName, approvedByTest: safe });
  setImmediate(() =>
    broker.decide(
      e.payload.requestId,
      safe
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: 'Smoke test only permits the specified terminal launch.' },
    ),
  );
});
const refs = new SessionRefs();
const launcher = new TerminalLauncher(refs, (owner) => registry.ownsShell(owner));
const prepared = new Map();
const shells = new Shells({ send: () => undefined });
const integrations = new AgentIntegrations(
  { forAgent: () => [], cachedToolNames: () => [] },
  refs,
  bridgeLauncher(dist),
  home,
);
const ingest = new IngestServer(home, {
  hook: () => undefined,
  reloadPolicy: async () => undefined,
  listSessions: () => [],
  startSession: async () => ({ externalSessionId: 'unused' }),
  stopSession: async () => false,
  terminalBridge: (agent, msg, ref) => {
    const result = launcher.message(agent, ref, msg);
    if (msg.method) describe(agent, { bridge: msg.method, ok: !result?.result?.isError });
    if (msg.method === 'tools/call' && !result?.result?.isError) {
      const item = JSON.parse(result.result.content[0].text);
      prepared.set(item.launchRef, item);
    }
    return result;
  },
  shells: {
    start: (cmd, cwd, claim) => {
      const ready = cmd
        ? { command: cmd, cwd, owner: launcher.ownerForLaunch(claim, cmd, cwd) }
        : launcher.preparedLaunch(claim);
      if (!ready) return null;
      const { owner } = ready;
      const expected = prepared.get(claim.launchRef);
      describe('native', {
        expectedCommand: cmd === command || cmd === longCommand,
        ...(/^[\w\s.\x22\x27-]+$/.test(cmd) && cmd.includes(marker) ? { smokeCommand: cmd } : {}),
        nested: path.relative(otherFolder, cwd) === '',
        hasLaunchRef: !!claim.launchRef,
        recognizedRef: !!expected,
        prepCwdMatches: expected && !path.relative(expected.cwd, cwd),
        prepCommandMatches: expected && expected.command === cmd,
        owner,
      });
      return shells.start(ready.command, ready.cwd, owner);
    },
    resolveOwner: (owner) => launcher.resolve(owner),
    list: (owner) => shells.list(owner),
    read: (id, from, owner) => shells.read(id, from, owner),
    stop: (id, owner) => shells.stop(id, owner),
  },
});
const log = () => undefined;
const ack = () => undefined;
const acp = (Adapter, transport, profile) =>
  new Adapter(registry, transport, '0.0.0', log, ack, Date.now, permissions, profile);
const adapters = {
  'claude-code': new ManagedSessions(registry, query, log, ack, Date.now, permissions),
  codex: new CodexSessions(registry, spawnAppServer, '0.0.0', log, ack, Date.now, permissions),
  antigravity: acp(AntigravitySessions, spawnAcp),
  opencode: acp(OpencodeSessions, spawnOpencodeAcp, OPENCODE_PROFILE),
  copilot: acp(CopilotSessions, spawnCopilotAcp, COPILOT_PROFILE),
  cursor: acp(CursorSessions, spawnCursorAcp, CURSOR_PROFILE),
};
const chosen = process.argv.slice(2);
const negativeCases = chosen.includes('--unowned');
const selected = negativeCases
  ? [
      ['antigravity', adapters.antigravity, 'missing-identity'],
      ['antigravity', adapters.antigravity, 'invalid-identity'],
    ]
  : Object.entries(adapters).filter(([provider]) => !chosen.length || chosen.includes(provider));
if (
  !negativeCases &&
  !chosen.includes('--folder-change-only') &&
  selected.some(([provider]) => provider === 'antigravity')
)
  selected.push(['antigravity', adapters.antigravity, 'same-folder-stop']);
const watchdog = setTimeout(() => {
  console.error('Live smoke timed out');
  process.exit(1);
}, 225_000);
watchdog.unref();

await ingest.start();
registry.announce(
  {
    externalSessionId: 'other-chat-in-same-folder',
    provider: 'codex',
    mode: 'managed',
    projectPath: project,
    status: 'WaitingForInput',
    capabilities: adapters.codex.capabilities(),
  },
  'managed',
);
try {
  const results = await Promise.all(
    selected.map(async ([provider, adapter, scenario]) => {
      adapter.integrations = integrations;
      const isAcp = provider !== 'codex' && provider !== 'claude-code';
      if (isAcp)
        adapter.terminalPreview = (providerId, sessionId, cmd) => {
          const preview = launcher.preview({ providerId, sessionId }, cmd);
          describe(sessionId, {
            nativeLaunchApproval: cmd.includes('--launch-ref'),
            knownReference: [...prepared.keys()].some((ref) => cmd.includes(ref)),
            showsPreparedCommand: !!preview,
          });
          return preview;
        };
      const cwd = provider === 'antigravity' && !scenario ? otherFolder : project;
      const stopCase = scenario === 'same-folder-stop';
      const unowned = scenario === 'missing-identity' || scenario === 'invalid-identity';
      const requestedCommand = unowned
        ? `echo ${marker}_${scenario.replaceAll('-', '_').toUpperCase()}`
        : stopCase
          ? longCommand
          : command;
      const native = isAcp ? 'pocket-agent shell --detach' : `node "${cli}" shell --detach`;
      const prepare = unowned
        ? `Intentionally test an unowned terminal. Do not call prepare_launch. In one native shell tool call, run exactly ${native}${scenario === 'invalid-identity' ? ' --launch-ref 00000000000000000000000000000000' : ''} -- "${requestedCommand}".`
        : isAcp
          ? 'Call the built-in pocket_agent_terminal prepare_launch tool first with the exact command and cwd. Then run pocket-agent with exactly its returned argv. Do not inspect files or switch folders in your native terminal. Use the launch reference alone to pass the command and cwd.'
          : 'Use the session identity already in the native command environment.';
      const prompt = `This is an isolated terminal smoke test. ${prepare} Run exactly one harmless command in absolute working directory ${cwd}. The launcher is ${native}. The exact command is "${requestedCommand}". ${isAcp ? '' : 'Pass it as one argument after --.'} Run no other commands and reply when done.`;
      let sessionId;
      try {
        sessionId = await adapter.start({ projectPath: project, prompt, permissionMode: 'default' });
        const owner = { providerId: provider, sessionId };
        const deadline = Date.now() + 150_000;
        let idleAt = 0;
        while (Date.now() < deadline) {
          if (errors.has(sessionId)) throw new Error(errors.get(sessionId));
          if (registry.get(sessionId)?.status === 'WaitingForInput') {
            idleAt ||= Date.now();
            if (Date.now() - idleAt > 15_000)
              throw new Error('The agent finished without owned terminal output');
          } else idleAt = 0;
          const shell = (unowned ? shells.list() : shells.list(owner)).find(
            (s) => s.command === requestedCommand && s.status === (stopCase ? 'running' : 'exited'),
          );
          if (shell) {
            if (unowned ? shell.owner !== null : !sameShellOwner(shell.owner, owner))
              throw new Error('Wrong identity');
            if (path.relative(shell.cwd, cwd)) throw new Error('Wrong cwd');
            const output = shells.read(shell.shellId, 0, unowned ? undefined : owner)?.text ?? '';
            if (stopCase && !output.includes('127.0.0.1')) {
              await pause(250);
              continue;
            }
            if (!stopCase && !output.includes(marker)) throw new Error('Missing output');
            if (stopCase) {
              if (await shells.stop(shell.shellId, { ...owner, providerId: 'codex' }))
                throw new Error('Wrong provider was allowed to stop the shell');
              if (!(await shells.stop(shell.shellId, owner)))
                throw new Error('Owner could not stop the shell');
            }
            return { provider, scenario, status: 'passed' };
          }
          await pause(250);
        }
        throw new Error('No owned terminal output arrived');
      } catch (e) {
        return {
          provider,
          scenario,
          status: 'failed',
          reason: String(e.message).slice(0, 350),
          evidence: [...(evidence.get(provider) ?? []), ...(evidence.get(sessionId) ?? [])],
        };
      } finally {
        if (sessionId) await adapter.stop(sessionId).catch(() => undefined);
      }
    }),
  );
  for (const result of results) console.log(JSON.stringify(result));
  console.log(JSON.stringify({ native: evidence.get('native') ?? [] }));
  process.exitCode = results.some((r) => r.status !== 'passed') ? 1 : 0;
} finally {
  broker.cancelAll();
  await Promise.all(
    selected
      .map(([, adapter]) => adapter)
      .filter((adapter, i, all) => all.indexOf(adapter) === i)
      .map((adapter) => adapter.stopAll().catch(() => undefined)),
  );
  shells.dispose();
  await ingest.stop();
  clearTimeout(watchdog);
}
