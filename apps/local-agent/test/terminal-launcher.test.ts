import os from 'node:os';
import path from 'node:path';
import { sameShellOwner, type ShellOwner } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { AgentIntegrations, TERMINAL_SERVER } from '../src/integrations/agent-servers.js';
import { SessionRefs } from '../src/integrations/phone-approver.js';
import { TerminalLauncher } from '../src/terminal-launcher.js';

const project = path.join(os.tmpdir(), 'project');
const other = path.join(os.tmpdir(), 'other-project');
const command = 'echo terminal';

function prepare(launcher: TerminalLauncher, providerId: string, ref: string, cwd = project) {
  const result = launcher.message(providerId, ref, {
    id: 1,
    method: 'tools/call',
    params: { name: 'prepare_launch', arguments: { command, cwd } },
  }) as { result: { isError?: boolean; content: [{ text: string }] } };
  return result.result;
}

describe('terminal launch ownership', () => {
  it.each(['antigravity', 'opencode', 'copilot', 'cursor'] as const)(
    'binds a %s launch with optional MCP integrations disabled',
    (providerId) => {
      const refs = new SessionRefs();
      const integrations = new AgentIntegrations(
        { forAgent: () => [], cachedToolNames: () => [] },
        refs,
        { command: 'node', args: [], script: 'mcp-bridge.js' },
        project,
      );
      const chat = integrations.forChat(providerId, undefined, true)!;
      const otherChat = integrations.forChat(providerId, 'other', true)!;
      const owner = { providerId, sessionId: 'origin' } as const;
      const active: ShellOwner[] = [
        owner,
        { providerId, sessionId: 'other' },
        { providerId: 'codex', sessionId: 'origin' },
      ];
      const launcher = new TerminalLauncher(refs, (candidate) =>
        active.some((o) => sameShellOwner(o, candidate)),
      );
      expect(chat.servers).toMatchObject([{ name: TERMINAL_SERVER }]);
      expect(chat.servers[0]?.args).toContain('--terminal');
      expect(prepare(launcher, providerId, chat.ref).isError).toBe(true);
      integrations.bind(chat.ref, owner.sessionId);
      expect(prepare(launcher, 'codex', chat.ref).isError).toBe(true);
      const launch = JSON.parse(prepare(launcher, providerId, chat.ref, other).content[0].text) as {
        launchRef: string;
      };
      expect(launcher.ownerForLaunch(launch, command, project)).toBeNull();
      expect(launcher.ownerForLaunch(launch, 'echo different', other)).toBeNull();
      expect(launcher.ownerForLaunch(launch, command, other)).toEqual(owner);
      expect(launcher.ownerForLaunch(launch, command, other)).toBeNull();
      const native = JSON.parse(prepare(launcher, providerId, chat.ref, other).content[0].text) as {
        launchRef: string;
        argv: string[];
      };
      expect(native.argv).toEqual(['shell', '--detach', '--launch-ref', native.launchRef]);
      expect(launcher.preparedLaunch(native)).toMatchObject({ owner, cwd: other, command });
      expect(launcher.preparedLaunch(native)).toBeUndefined();
      const second = JSON.parse(prepare(launcher, providerId, otherChat.ref).content[0].text) as {
        launchRef: string;
      };
      integrations.release(otherChat.ref);
      expect(launcher.ownerForLaunch(second, command, project)).toBeNull();
    },
  );

  it('leaves missing, malformed, stale and conflicting identities unowned in any folder', () => {
    const refs = new SessionRefs();
    const owner = { providerId: 'antigravity', sessionId: 'same' } as const;
    let now = 0;
    const launcher = new TerminalLauncher(
      refs,
      (o) => sameShellOwner(o, owner),
      () => now,
    );
    expect(launcher.ownerForLaunch({}, command, project)).toBeNull();
    expect(launcher.ownerForLaunch({ owner: { sessionId: 'same' } }, command, project)).toBeNull();
    expect(
      launcher.ownerForLaunch({ owner: { ...owner, providerId: 'codex' } }, command, project),
    ).toBeNull();
    expect(launcher.ownerForLaunch({ owner }, command, other)).toEqual(owner);
    const ref = refs.create(owner.providerId, owner.sessionId);
    const launch = JSON.parse(prepare(launcher, owner.providerId, ref).content[0].text) as {
      launchRef: string;
    };
    const native = `pocket-agent shell --detach --launch-ref "${launch.launchRef}"`;
    expect(launcher.preview(owner, native)).toContain(`Prepared command: ${command}`);
    expect(launcher.preview(owner, `pocket-agent shell --launch-ref=${launch.launchRef}`)).toContain(command);
    expect(
      launcher.preview(owner, `& pocket-agent @('shell', '--launch-ref', '${launch.launchRef}')`),
    ).toContain(command);
    expect(launcher.preview({ ...owner, providerId: 'codex' }, native)).toBeUndefined();
    expect(launcher.ownerForLaunch({ ...launch, owner }, command, project)).toBeNull();
    now = 17 * 60_000;
    expect(launcher.ownerForLaunch(launch, command, project)).toBeNull();
    expect(launcher.preparedLaunch(launch)).toBeUndefined();
  });
});
