import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ProviderId } from '@pocket-agent/protocol';
import { CHAT_TOOL_NAMES } from '../scheduler/chat-tools.js';
import { CONNECT_SERVER, CONNECTED_SERVER, LIVE_TOOL_AGENTS, SUGGEST_TOOL } from './connect-requests.js';
import type { McpGateway } from './gateway.js';
import type { SessionRefs } from './phone-approver.js';

/**
 * The MCP servers a chat's agent gets for this PC's integrations: one stdio bridge per enabled
 * integration, named `pa_<id>`, in each agent's own format. Only these bridge tools are ever
 * pre-approved inside an agent (the gateway asks the user itself); every other tool keeps the
 * agent's normal permission flow.
 */

export interface BridgeLauncher {
  command: string;
  /** Arguments before the bridge's own (for example a loader in development). */
  args: string[];
  /** The bridge script. */
  script: string;
}

/** `node mcp-bridge.js` next to the CLI; in development (tsx) the .ts source with the same loaders. */
export function bridgeLauncher(
  cliDir: string,
  execPath = process.execPath,
  execArgv = process.execArgv,
): BridgeLauncher | null {
  const js = path.join(cliDir, 'mcp-bridge.js');
  if (existsSync(js)) return { command: execPath, args: [], script: js };
  const ts = path.join(cliDir, 'mcp-bridge.ts');
  if (existsSync(ts)) return { command: execPath, args: [...execArgv], script: ts };
  return null;
}

export interface McpServerSpec {
  /** `pa_<integration id>`: the server name the agent sees. */
  name: string;
  integration: string;
  command: string;
  args: string[];
}

export interface ChatServers {
  /** The chat's random reference (bind it to the session id once known; release at the end). */
  ref: string;
  servers: McpServerSpec[];
}

export const BRIDGE_PREFIX = 'pa_';
export const TERMINAL_SERVER = 'pocket_agent_terminal';

/**
 * `pocket_agent`'s tools. None needs the chat's own approval: suggest_connector only asks the user, and the workflow
 * tools only write workflows that wait for the user's approval in the app (and list them).
 */
const OWN_TOOLS = [SUGGEST_TOOL, ...CHAT_TOOL_NAMES];

/** A prompt title naming one of `pocket_agent`'s tools or a `pa_connected` tool, for a chat that has them. */
export function isOwnServerCall(servers: McpServerSpec[], titles: Iterable<string>): boolean {
  const names = new Set(servers.map((s) => s.name));
  for (const raw of titles) {
    const t = raw
      .trim()
      .replace(/^Run\s+/i, '')
      .split(':')[0]!
      .trim();
    if (names.has(CONNECT_SERVER))
      for (const p of [
        `mcp__${CONNECT_SERVER}__`,
        `mcp_${CONNECT_SERVER}_`,
        `${CONNECT_SERVER}-`,
        `${CONNECT_SERVER}__`,
        `${CONNECT_SERVER}_`,
      ])
        for (const tool of OWN_TOOLS) if (t === `${p}${tool}`) return true;
    if (names.has(CONNECTED_SERVER))
      for (const p of [
        `mcp__${CONNECTED_SERVER}__`,
        `mcp_${CONNECTED_SERVER}_`,
        `${CONNECTED_SERVER}-`,
        `${CONNECTED_SERVER}__`,
        `${CONNECTED_SERVER}_`,
      ])
        if (t.startsWith(p) && t.length > p.length) return true;
  }
  return false;
}
export const TERMINAL_PREPARE_TOOL = 'prepare_launch';

/** Preparing a reference has no execution side effects. Match the installed server and exact tool. */
export function isTerminalPreparation(servers: McpServerSpec[], titles: Iterable<string>): boolean {
  if (!servers.some((server) => server.name === TERMINAL_SERVER)) return false;
  const fullNames = new Set([
    `mcp__${TERMINAL_SERVER}__${TERMINAL_PREPARE_TOOL}`,
    `mcp_${TERMINAL_SERVER}_${TERMINAL_PREPARE_TOOL}`,
    `${TERMINAL_SERVER}-${TERMINAL_PREPARE_TOOL}`,
    `${TERMINAL_SERVER}__${TERMINAL_PREPARE_TOOL}`,
    `${TERMINAL_SERVER}_${TERMINAL_PREPARE_TOOL}`,
    `${TERMINAL_SERVER}: ${TERMINAL_PREPARE_TOOL}`,
  ]);
  for (const title of titles) {
    const name = title.trim().replace(/^Run\s+/i, '');
    if (fullNames.has(name) || fullNames.has(name.replace(/:\s+prepare_launch$/, ''))) return true;
  }
  return false;
}

export class AgentIntegrations {
  constructor(
    private readonly gateway: Pick<McpGateway, 'forAgent' | 'cachedToolNames'> & {
      grants?: Pick<McpGateway['grants'], 'releaseRef'>;
    },
    readonly refs: SessionRefs,
    private readonly launcher: BridgeLauncher | null,
    private readonly home: string,
    /** Connecting from a chat is on (the server supports it): every chat gets `pocket_agent`. */
    private readonly connect: () => boolean = () => false,
  ) {}

  /** Servers for a chat starting now; null when the agent gets none (nothing enabled for it). */
  forChat(provider: ProviderId, sessionId?: string, terminal = false): ChatServers | null {
    const launcher = this.launcher;
    if (!launcher) return null;
    const configs = this.gateway.forAgent(provider);
    const connect = this.connect();
    if (!configs.length && !terminal && !connect) return null;
    return this.build(provider, this.refs.create(provider, sessionId), terminal);
  }

  /**
   * The same chat's servers as they are now (a connection made during the chat is in them), under the same
   * reference, so its chat approvals stay. Null when the chat had none or there is no launcher.
   */
  refresh(provider: ProviderId, chat: ChatServers | null | undefined): ChatServers | null {
    if (!this.launcher || !chat) return null;
    return this.build(
      provider,
      chat.ref,
      chat.servers.some((s) => s.name === TERMINAL_SERVER),
    );
  }

  private build(provider: ProviderId, ref: string, terminal: boolean): ChatServers {
    const launcher = this.launcher!;
    const configs = this.gateway.forAgent(provider);
    const connect = this.connect();
    const base = [...launcher.args, launcher.script, '--home', this.home];
    const identity = ['--agent', provider, '--session', ref];
    const servers = configs.map((c) => ({
      name: `${BRIDGE_PREFIX}${c.id}`,
      integration: c.id,
      command: launcher.command,
      args: [...base, '--integration', c.id, ...identity],
    }));
    if (terminal)
      servers.push({
        name: TERMINAL_SERVER,
        integration: '',
        command: launcher.command,
        args: [...base, '--terminal', ...identity],
      });
    if (connect) {
      servers.push({
        name: CONNECT_SERVER,
        integration: '',
        command: launcher.command,
        args: [...base, '--connect', ...identity],
      });
      // Only for agents that use tools added while they run (spike evidence); the others get them next chat.
      if (LIVE_TOOL_AGENTS.has(provider))
        servers.push({
          name: CONNECTED_SERVER,
          integration: '',
          command: launcher.command,
          args: [...base, '--connected', ...identity],
        });
    }
    return { ref, servers };
  }

  bind(ref: string, sessionId: string): void {
    this.refs.bind(ref, sessionId);
  }

  /** A chat that outlived the last runtime keeps its reference (its bridges still use it). */
  restore(ref: string, provider: ProviderId, sessionId: string): void {
    this.refs.restore(ref, provider, sessionId);
  }

  /** Told when a chat's reference goes (its connector requests and `pa_connected` list go with it). */
  onRelease?: (ref: string) => void;

  /** The chat ended: its reference and its chat approvals go. */
  release(ref: string): void {
    this.onRelease?.(ref);
    this.refs.release(ref);
    this.gateway.grants?.releaseRef(ref);
  }

  /**
   * Whether a permission prompt is about one of this chat's bridge tools: the title must name a
   * `pa_` server of this chat and one of that integration's real tools. Anything else (unknown
   * server, unknown tool, ambiguous) is not a bridge tool and goes through the normal flow.
   */
  isBridgeCall(servers: McpServerSpec[], titles: Iterable<string>): boolean {
    // Pocket Agent's own servers: suggest_connector only asks the user; pa_connected's calls go through the gateway,
    // which applies each connection's policies and asks the user itself.
    if (isOwnServerCall(servers, titles)) return true;
    for (const title of titles) {
      const hit = bridgeToolFromTitle(
        title,
        servers.map((s) => s.name),
      );
      if (!hit) continue;
      const integration = hit.server.slice(BRIDGE_PREFIX.length);
      if (this.gateway.cachedToolNames(integration).includes(hit.tool)) return true;
    }
    return false;
  }
}

/**
 * The bridge server and tool a prompt title names, in the forms agents use (verified
 * 2026-12-06): Claude `mcp__pa_x__tool`, Antigravity `Run mcp_pa_x_tool`, Cursor
 * `pa_x-tool: tool`, Copilot's tool_call `pa_x-tool`, OpenCode `pa_x_tool`.
 */
export function bridgeToolFromTitle(
  title: string,
  serverNames: string[],
): { server: string; tool: string } | null {
  let t = title.trim().replace(/^Run\s+/i, '');
  const colon = t.indexOf(':');
  if (colon > 0) t = t.slice(0, colon).trim();
  // Longest server name first, so pa_mail_2 is not read as pa_mail + "2_…".
  for (const s of [...serverNames].sort((a, b) => b.length - a.length)) {
    if (!s.startsWith(BRIDGE_PREFIX)) continue;
    for (const prefix of [`mcp__${s}__`, `mcp_${s}_`, `${s}-`, `${s}__`, `${s}_`]) {
      if (t.startsWith(prefix) && t.length > prefix.length)
        return { server: s, tool: t.slice(prefix.length) };
    }
  }
  return null;
}

/**
 * A bridge tool's name in one form for every agent, Claude's `mcp__pa_<id>__<tool>` (as Codex
 * reports it too), read from whatever names the agent gave the call; null for any other tool. The
 * app reads the connection from it (its icon on the chat's tool rows).
 */
export function canonicalBridgeTool(names: Iterable<string>, servers: McpServerSpec[]): string | null {
  const serverNames = servers.map((s) => s.name);
  for (const name of names) {
    const hit = bridgeToolFromTitle(name, serverNames);
    if (!hit) continue;
    // pa_connected's tools are another connection's (`<id>__<tool>`): named as that connection's own bridge would.
    if (hit.server === CONNECTED_SERVER) {
      const at = hit.tool.indexOf('__');
      if (at > 0) return `mcp__${BRIDGE_PREFIX}${hit.tool.slice(0, at)}__${hit.tool.slice(at + 2)}`;
    }
    return `mcp__${hit.server}__${hit.tool}`;
  }
  return null;
}

/** A Claude tool name `mcp__pa_<id>__<tool>` of one of this chat's bridge servers. */
export function isClaudeBridgeTool(toolName: string, servers: McpServerSpec[]): boolean {
  return servers.some(
    (s) => toolName.startsWith(`mcp__${s.name}__`) && toolName.length > `mcp__${s.name}__`.length,
  );
}

/** Claude Agent SDK `mcpServers`. */
export function claudeServers(
  servers: McpServerSpec[],
): Record<string, { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }> {
  return Object.fromEntries(
    servers.map((s) => [s.name, { type: 'stdio' as const, command: s.command, args: s.args, env: {} }]),
  );
}

/** ACP `session/new` `mcpServers` (stdio: every ACP agent supports it). */
export function acpServers(
  servers: McpServerSpec[],
): Array<{ name: string; command: string; args: string[]; env: [] }> {
  return servers.map((s) => ({ name: s.name, command: s.command, args: s.args, env: [] }));
}

/**
 * Codex `thread/start` `config` overrides. A long tool timeout: a call may wait for the user's
 * decision on their phone (Codex's default is 60 s).
 */
export function codexConfig(servers: McpServerSpec[]): Record<string, unknown> {
  return {
    mcp_servers: Object.fromEntries(
      servers.map((s) => [
        s.name,
        { command: s.command, args: s.args, tool_timeout_sec: 900, startup_timeout_sec: 30 },
      ]),
    ),
  };
}
