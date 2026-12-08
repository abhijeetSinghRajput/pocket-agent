import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ShellOwner } from '@pocket-agent/protocol';
import type { SessionRefs } from './integrations/phone-approver.js';
import { TERMINAL_PREPARE_TOOL } from './integrations/agent-servers.js';

// Native permission prompts can wait up to ten minutes.
const TTL_MS = 16 * 60_000;
const MAX_TICKETS = 128;
const UNAVAILABLE = 'Session-aware terminal routing is unavailable for this invocation.';

interface Launch {
  readonly owner: ShellOwner;
  readonly ref: string;
  readonly command: string;
  readonly cwd: string;
  readonly expiresAt: number;
}

/** The bridge prepares a launch. The agent runs the actual command through its native approval path. */
export class TerminalLauncher {
  private readonly launches = new Map<string, Launch>();

  constructor(
    private readonly refs: SessionRefs,
    private readonly isLive: (owner: ShellOwner) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  resolve(claim: unknown): ShellOwner | null {
    const result = ShellOwner.safeParse(claim);
    return result.success && this.isLive(result.data) ? result.data : null;
  }

  ownerForLaunch(
    claim: { owner?: unknown; launchRef?: unknown },
    command: string,
    cwd: string,
  ): ShellOwner | null {
    if (claim.launchRef === undefined) return this.resolve(claim.owner);
    return claim.owner === undefined ? this.consume(claim.launchRef, command, cwd) : null;
  }

  /** Runs the exact prepared command when the native terminal passes the reference alone. */
  preparedLaunch(claim: { launchRef?: unknown; owner?: unknown }): Launch | undefined {
    if (claim.owner !== undefined || typeof claim.launchRef !== 'string') return undefined;
    const entry = this.activeLaunch(claim.launchRef);
    if (entry) this.launches.delete(claim.launchRef);
    return entry;
  }

  /** Enrich the native approval while keeping its original command visible. */
  preview(owner: ShellOwner, nativeCommand: string): string | undefined {
    if (!nativeCommand.includes('--launch-ref')) return undefined;
    // Native tools may use --flag=value, shell quoting or a PowerShell argument array.
    // This augments the approval text. The CLI still validates the actual parsed reference.
    const tokens = new Set(nativeCommand.match(/(?<![\w-])[\w-]{32}(?![\w-])/g));
    const prepared = [...tokens].flatMap((ref) => {
      const entry = this.activeLaunch(ref);
      return entry?.owner.providerId === owner.providerId && entry.owner.sessionId === owner.sessionId
        ? [`Prepared command: ${entry.command}\nWorking directory: ${entry.cwd}`]
        : [];
    });
    return prepared.length ? [nativeCommand, ...prepared].join('\n\n') : undefined;
  }

  private activeLaunch(ticket: string): Launch | undefined {
    const entry = this.launches.get(ticket);
    if (!entry || entry.expiresAt <= this.now()) return undefined;
    const { owner, ref } = entry;
    return this.refs.resolve(ref, owner.providerId) === owner.sessionId && this.isLive(owner)
      ? entry
      : undefined;
  }

  private consume(ticket: unknown, command: string, cwd: string): ShellOwner | null {
    if (typeof ticket !== 'string') return null;
    const entry = this.activeLaunch(ticket);
    if (
      !entry ||
      entry.expiresAt <= this.now() ||
      entry.command !== command ||
      !sameDirectory(entry.cwd, cwd)
    )
      return null;
    this.launches.delete(ticket);
    return entry.owner;
  }

  message(agent: string, ref: string | undefined, message: Record<string, unknown>): object | null {
    const { id, method } = message;
    if ((typeof id !== 'number' && typeof id !== 'string') || typeof method !== 'string') return null;
    const reply = (result: object) => ({ jsonrpc: '2.0', id, result });
    const text = (value: string, isError = false) =>
      reply({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });
    if (method === 'initialize') {
      const v = (message['params'] as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const protocolVersion =
        typeof v === 'string' && ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(v)
          ? v
          : '2025-03-26';
      return reply({
        protocolVersion,
        serverInfo: { name: 'Pocket Agent Terminal', version: '1.0.0' },
        capabilities: { tools: {} },
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') {
      return reply({
        tools: [
          {
            name: TERMINAL_PREPARE_TOOL,
            description:
              'Prepare an owned Pocket Agent shell in this chat. Then run pocket-agent shell with the returned launch reference and the exact command in your native terminal. This tool does not execute anything.',
            inputSchema: {
              type: 'object',
              properties: {
                command: { type: 'string' },
                cwd: { type: 'string', description: 'Absolute working directory for the native shell call.' },
              },
              required: ['command', 'cwd'],
              additionalProperties: false,
            },
          },
        ],
      });
    }
    if (method !== 'tools/call')
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
    const params = message['params'] as
      { name?: unknown; arguments?: { command?: unknown; cwd?: unknown } } | undefined;
    const command = typeof params?.arguments?.command === 'string' ? params.arguments.command.trim() : '';
    const cwd = params?.arguments?.cwd;
    if (
      params?.name !== TERMINAL_PREPARE_TOOL ||
      !command ||
      command.length > 2000 ||
      typeof cwd !== 'string' ||
      !path.isAbsolute(cwd)
    )
      return text('An exact command and absolute working directory are required.', true);
    const sessionId = this.refs.resolve(ref, agent);
    const owner = this.resolve({ providerId: agent, sessionId });
    if (!ref || !owner) return text(UNAVAILABLE, true);
    const now = this.now();
    for (const [key, launch] of this.launches) {
      if (launch.expiresAt <= now) this.launches.delete(key);
    }
    if (this.launches.size >= MAX_TICKETS)
      return text('Too many pending terminal launches. Retry shortly.', true);
    const launchRef = randomBytes(24).toString('base64url');
    this.launches.set(launchRef, { owner, ref, command, cwd, expiresAt: now + TTL_MS });
    return text(
      JSON.stringify({
        launchRef,
        cwd,
        command,
        argv: ['shell', '--detach', '--launch-ref', launchRef],
        instruction:
          'Run pocket-agent with exactly the provided argv in your native terminal. The reference already binds the command and working directory. Let the native terminal ask for approval as usual.',
      }),
    );
  }
}

function sameDirectory(expected: string, actual: string): boolean {
  // This only validates an already-bound launch request. A path never identifies a chat.
  return path.relative(expected, actual) === '';
}
