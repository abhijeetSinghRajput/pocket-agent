import type { CallToolResult, ElicitRequest, ElicitResult, Tool } from '@modelcontextprotocol/client';
import { allowsAgent, type IntegrationConfig, type ToolPolicy } from './config.js';
import { GoogleTokenSource, NeedsAuthError, type FetchFn } from './google-oauth.js';
import { guardedFetch } from './net-guard.js';
import { OAuthTokenSource } from './oauth-flows.js';
import {
  denyChoice,
  effectivePolicy,
  filterChoices,
  isSensitive,
  onceChoice,
  type ApprovalChoice,
} from './policy.js';
import type { IntegrationStore } from './store.js';
import { reconcileTools } from './tool-fingerprint.js';
import { Upstream, type CallContext, type UpstreamDeps, type UpstreamStatus } from './upstream.js';
import type { Vault } from './vault.js';

/**
 * The MCP gateway: the one place on this PC that talks to upstream MCP servers. Every agent
 * reaches an integration through the stdio bridge, and every call passes here: the agent must be
 * allowed to use the integration, the tool must not be off, and `ask` tools (always including
 * sensitive ones) need the user's decision. Agent-independent: it knows agents only by id.
 */

/** A decision the user is asked for. */
export interface ApprovalRequest {
  /** `tool`: the gateway's own `ask` policy. `server`: a confirmation the upstream server asked for. */
  kind: 'tool' | 'server';
  integrationId: string;
  integrationName: string;
  agent?: string;
  tool?: string;
  /** The call's arguments, for showing what it does (never stored by the gateway). */
  args?: Record<string, unknown>;
  /** The server's own text (kind `server`). */
  message?: string;
  choices: ApprovalChoice[];
  sensitive: boolean;
  /** Catalog template of the integration (gmail, …), for describing the action. */
  template?: string;
  /** The chat the call came from (the bridge's reference), so the approval shows in that chat. */
  sessionRef?: string;
  /** Aborted when the agent gives up on the call: stop asking; the answer no longer counts. */
  signal?: AbortSignal;
}

export interface Approver {
  /** Resolves with the chosen value, or null when nobody decided (which means deny). */
  decide(req: ApprovalRequest): Promise<string | null>;
}

/** Until approvals reach the phone (Milestone 3), nothing can be approved remotely: deny. */
export const DENY_ALL: Approver = { decide: async () => null };

export const ALLOW_ONCE = 'allow_once';
export const DENY = 'deny';
const TOOL_CHOICES: ApprovalChoice[] = [
  { value: ALLOW_ONCE, label: 'Allow once' },
  { value: DENY, label: "Don't allow" },
];

export interface ToolView {
  name: string;
  title?: string;
  description?: string;
  policy: ToolPolicy;
  sensitive: boolean;
  readOnly: boolean;
}

export interface IntegrationView {
  id: string;
  name: string;
  template: string;
  enabled: boolean;
  transport: 'stdio' | 'http' | 'sse';
  /** Where it runs: the command, or the server's address (no secrets: those are never in config). */
  target: string;
  agents: IntegrationConfig['agents'];
  auth: IntegrationConfig['auth']['kind'];
  /** Names of required secrets, and whether each is stored (never the values). */
  secrets: Array<{ name: string; set: boolean }>;
  signedIn?: boolean;
  status: Omit<UpstreamStatus, 'tools'>;
  toolCount?: number;
}

export interface GatewayOptions {
  store: IntegrationStore;
  vault: Vault;
  approver?: Approver;
  log?: (level: 'info' | 'warn', msg: string) => void;
  fetch?: FetchFn;
  version?: string;
  /** Tests: replace upstream construction. */
  upstreamDeps?: Partial<UpstreamDeps>;
}

/** Protocol versions the bridge-facing server speaks (all 2025-era, request/response only). */
const BRIDGE_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export class McpGateway {
  private readonly upstreams = new Map<string, Upstream>();
  private configs = new Map<string, IntegrationConfig>();
  approver: Approver;

  /** Fingerprint saves in progress (awaited by close). */
  private readonly saving = new Set<Promise<void>>();

  /** Called after the gateway itself changed the integrations (tool fingerprints): send a snapshot. */
  onChanged: (() => void) | null = null;

  constructor(private readonly opts: GatewayOptions) {
    this.approver = opts.approver ?? DENY_ALL;
  }

  /**
   * A fresh tool list (plan §9.4): changed tools are reset to Ask in memory at once — before the
   * list is used for any call — then saved. New tools are recorded, removed ones forgotten.
   */
  private onTools(id: string, tools: Tool[]): void {
    const current = this.configs.get(id);
    if (!current) return;
    const next = structuredClone(current);
    const result = reconcileTools(next, tools);
    if (!result.dirty) return;
    this.configs.set(id, next);
    for (const name of result.changed) this.audit(id, name, '-', 'definition changed: reset to ask');
    const saving = this.opts.store
      .update(id, (c) => void reconcileTools(c, tools))
      .then(() => this.onChanged?.())
      .catch((err: Error) =>
        this.opts.log?.('warn', `${id}: could not save tool fingerprints: ${err.message}`),
      )
      .finally(() => this.saving.delete(saving));
    this.saving.add(saving);
  }

  /** Re-reads integrations.json: new integrations appear, changed ones reconnect, removed ones close. */
  async reload(): Promise<void> {
    const list = await this.opts.store.list();
    const next = new Map(list.map((c) => [c.id, c]));
    for (const [id, up] of this.upstreams) {
      if (!next.has(id)) {
        await up.close();
        this.upstreams.delete(id);
      }
    }
    for (const c of list) {
      const up = this.upstreams.get(c.id);
      if (up) await up.reconfigure(c);
      else this.upstreams.set(c.id, this.makeUpstream(c));
    }
    this.configs = next;
  }

  /** Resolves once no tool-fingerprint save is in progress. */
  async settled(): Promise<void> {
    while (this.saving.size) await Promise.all([...this.saving]);
  }

  async close(): Promise<void> {
    await Promise.all([...this.saving]);
    await Promise.all([...this.upstreams.values()].map((u) => u.close()));
  }

  /** Integrations ready to offer to an agent (enabled and allowed for it). Used by adapters (Milestone 3). */
  forAgent(agent: string): IntegrationConfig[] {
    return [...this.configs.values()].filter((c) => c.enabled && allowsAgent(c, agent));
  }

  async list(): Promise<IntegrationView[]> {
    const vault = await this.opts.vault.read().catch(() => null);
    return [...this.configs.values()].map((c) => {
      const stored = vault?.integrations[c.id];
      const status = this.upstreams.get(c.id)?.status() ?? { state: 'idle' as const };
      const { tools, ...rest } = status;
      const t = c.transport;
      return {
        id: c.id,
        name: c.name,
        template: c.template,
        enabled: c.enabled,
        transport: t.type,
        target: t.type === 'stdio' ? [t.command, ...t.args].join(' ') : t.url,
        agents: c.agents,
        auth: c.auth.kind,
        secrets: c.secrets.map((s) => ({ name: s.name, set: stored?.secrets[s.name] !== undefined })),
        ...(c.auth.kind === 'google' ? { signedIn: Boolean(stored?.google) } : {}),
        status: rest,
        ...(tools ? { toolCount: tools.length } : {}),
      };
    });
  }

  /** The server's tools with the policy each runs under. */
  async tools(id: string, refresh = false): Promise<ToolView[]> {
    const { upstream } = this.require(id);
    const tools = await upstream.tools(refresh);
    // After listing: a changed tool was just reset (plan §9.4); use the config as it is now.
    const config = this.require(id).config;
    return tools.map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      ...(t.description ? { description: t.description } : {}),
      policy: effectivePolicy(config, t),
      sensitive: isSensitive(config, t),
      readOnly: t.annotations?.readOnlyHint === true,
    }));
  }

  /** Names of an integration's tools from the last list (no connection; empty if never listed). */
  cachedToolNames(id: string): string[] {
    return (
      this.upstreams
        .get(id)
        ?.status()
        .tools?.map((t) => t.name) ?? []
    );
  }

  /** A tool as the server describes it (with its annotations), from the cached list. */
  async rawTool(id: string, name: string): Promise<Tool | undefined> {
    return (await this.require(id).upstream.tools()).find((t) => t.name === name);
  }

  /** Every integration with its live status (for the mirror the app sees). */
  parts(): Array<{ config: IntegrationConfig; status: UpstreamStatus }> {
    return [...this.configs.values()].map((config) => ({
      config,
      status: this.upstreams.get(config.id)?.status() ?? { state: 'idle' as const },
    }));
  }

  /** A tool as last listed (no connection); undefined if unknown or never listed. */
  cachedTool(id: string, name: string): Tool | undefined {
    return this.upstreams
      .get(id)
      ?.status()
      .tools?.find((t) => t.name === name);
  }

  /** Drops the connection so the next use reconnects (a secret or sign-in changed). */
  async reconnect(id: string): Promise<void> {
    const config = this.configs.get(id);
    const up = this.upstreams.get(id);
    if (!config || !up) return;
    await up.restart();
  }

  async test(id: string): Promise<UpstreamStatus> {
    return this.require(id).upstream.test();
  }

  /**
   * Runs a tool for an agent, enforcing: integration on, agent allowed, tool known and not off,
   * and the user's decision for `ask`. A refusal is a tool error result the agent can read.
   */
  callTool(
    id: string,
    agent: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    sessionRef?: string,
  ): Promise<CallToolResult> {
    return this.runTool(id, { agent }, name, args, signal, sessionRef);
  }

  /**
   * `pocket-agent mcp call`: the PC owner runs a tool from a terminal, in the CLI's own process and
   * gateway. No agent is involved, so there is no agent check; the tool policy and approvals still
   * apply. Nothing on the bridge path (handleBridge, the local endpoint) calls this.
   */
  callToolFromTerminal(id: string, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return this.runTool(id, { terminal: true }, name, args);
  }

  private async runTool(
    id: string,
    caller: { agent: string } | { terminal: true },
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    sessionRef?: string,
  ): Promise<CallToolResult> {
    const agent = 'agent' in caller ? caller.agent : 'terminal';
    const { config, upstream } = this.require(id);
    if (!config.enabled) return toolError(`${config.name} is turned off on this PC.`);
    if ('agent' in caller && !allowsAgent(config, caller.agent))
      return toolError(`${config.name} is not enabled for this agent.`);
    let tool: Tool | undefined;
    try {
      tool =
        (await upstream.tools()).find((t) => t.name === name) ??
        (await upstream.tools(true)).find((t) => t.name === name);
    } catch (err) {
      return toolError(errorText(err));
    }
    if (!tool) return toolError(`${config.name} has no tool "${name}".`);
    // The listing may have just reset a changed tool to Ask (plan §9.4): decide on the config as it is now.
    const now = this.configs.get(id);
    if (!now?.enabled) return toolError(`${config.name} is turned off on this PC.`);
    const policy = effectivePolicy(now, tool);
    const sensitive = isSensitive(now, tool);
    if (policy === 'off') {
      this.audit(id, name, agent, 'refused (off)');
      return toolError(`The tool "${name}" is turned off for ${config.name} on this PC.`);
    }
    let approvedByUser = false;
    if (policy === 'ask') {
      const choice = await this.ask({
        kind: 'tool',
        integrationId: id,
        integrationName: config.name,
        agent,
        tool: name,
        args,
        choices: TOOL_CHOICES,
        sensitive,
        template: config.template,
        ...(sessionRef ? { sessionRef } : {}),
        ...(signal ? { signal } : {}),
      });
      if (choice !== ALLOW_ONCE) {
        this.audit(id, name, agent, 'denied by the user');
        return toolError('The user did not allow this action.');
      }
      approvedByUser = true;
    }
    // The agent gave up while the user was deciding: an approval for a call nobody waits for
    // any more must never run.
    if (signal?.aborted) {
      this.audit(id, name, agent, 'cancelled (the agent stopped waiting)');
      return toolError('Cancelled: the agent stopped waiting for this call.');
    }
    try {
      const result = await upstream.call(name, args, approvedByUser, signal, {
        agent,
        ...(sessionRef ? { sessionRef } : {}),
      });
      this.audit(id, name, agent, result.isError ? 'ran (tool error)' : 'ran');
      return result;
    } catch (err) {
      this.audit(id, name, agent, 'failed');
      return toolError(errorText(err));
    }
  }

  /**
   * The MCP server the stdio bridge talks to, one JSON-RPC message at a time. Returns the
   * response, or null for notifications.
   */
  async handleBridge(
    id: string,
    agent: string,
    msg: JsonRpc,
    signal?: AbortSignal,
    /** The chat the bridge was launched for (`--session`), when the adapter gave one. */
    sessionRef?: string,
  ): Promise<object | null> {
    const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
    if (!isRequest) return null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code, message },
    });
    const config = this.configs.get(id);
    if (!config) return fail(-32001, `No integration "${id}" on this PC`);
    if (!allowsAgent(config, agent)) return fail(-32001, `${config.name} is not enabled for this agent`);
    switch (msg.method) {
      case 'initialize': {
        const asked =
          typeof msg.params?.['protocolVersion'] === 'string' ? msg.params['protocolVersion'] : '';
        return reply({
          protocolVersion: BRIDGE_VERSIONS.includes(asked) ? asked : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: {
            name: `pocket-agent-${id}`,
            title: `${config.name} (Pocket Agent)`,
            version: this.opts.version ?? '0',
          },
          instructions: `${config.name}, connected through Pocket Agent on this PC. Some actions need the user's approval on their phone; a refused action returns an error saying so.`,
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list': {
        if (!config.enabled) return reply({ tools: [] });
        try {
          const tools = await this.require(id).upstream.tools();
          const current = this.configs.get(id) ?? config;
          return reply({
            tools: tools
              .filter((t) => effectivePolicy(current, t) !== 'off')
              .map((t) => ({
                name: t.name,
                ...(t.title ? { title: t.title } : {}),
                ...(t.description ? { description: t.description } : {}),
                inputSchema: t.inputSchema,
                ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
                ...(t.annotations ? { annotations: t.annotations } : {}),
              })),
          });
        } catch (err) {
          return fail(-32002, errorText(err));
        }
      }
      case 'tools/call': {
        const name = msg.params?.['name'];
        const args = msg.params?.['arguments'] ?? {};
        if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) {
          return fail(-32602, 'tools/call needs a name and an arguments object');
        }
        return reply(
          await this.callTool(id, agent, name, args as Record<string, unknown>, signal, sessionRef),
        );
      }
      default:
        return fail(-32601, `Method not supported: ${msg.method}`);
    }
  }

  private require(id: string): { config: IntegrationConfig; upstream: Upstream } {
    const config = this.configs.get(id);
    const upstream = this.upstreams.get(id);
    if (!config || !upstream) throw new Error(`No integration "${id}" on this PC`);
    return { config, upstream };
  }

  private async ask(req: ApprovalRequest): Promise<string | null> {
    try {
      const choice = await this.approver.decide(req);
      // Only a choice that was offered counts.
      return choice && req.choices.some((c) => c.value === choice) ? choice : null;
    } catch (err) {
      this.opts.log?.('warn', `approval for ${req.integrationId} failed: ${(err as Error).message}`);
      return null;
    }
  }

  /** A confirmation the upstream server asks for during a call (MCP elicitation). */
  private async onElicitation(
    id: string,
    prompt: ElicitRequest['params'],
    call: CallContext | undefined,
  ): Promise<ElicitResult> {
    const config = this.configs.get(id);
    if (!config) return { action: 'decline' };
    const form = choiceField(prompt);
    // Only single-choice confirmations can be answered; anything else (free text) is declined.
    if (!form) {
      this.audit(id, call?.tool ?? '?', '-', 'server prompt declined (not a choice)');
      return { action: 'decline' };
    }
    const tool = call
      ? this.upstreams
          .get(id)
          ?.status()
          .tools?.find((t) => t.name === call.tool)
      : undefined;
    // Unknown call: treated as sensitive.
    const sensitive = call ? isSensitive(config, tool ?? { name: call.tool }) : true;
    // Owner decision: integration approvals are Allow once / Deny only, never an "always" choice.
    const choices = filterChoices(form.choices, true);
    // The user just approved this exact call in Pocket Agent: answer "once" (never "always").
    if (call?.approvedByUser) {
      const once = onceChoice(choices);
      if (once) return { action: 'accept', content: { [form.field]: once.value } };
    }
    const choice = await this.ask({
      kind: 'server',
      integrationId: id,
      integrationName: config.name,
      ...(call ? { tool: call.tool, args: call.args, agent: call.agent } : {}),
      message: 'message' in prompt && typeof prompt.message === 'string' ? prompt.message : '',
      choices,
      sensitive,
      template: config.template,
      ...(call?.sessionRef ? { sessionRef: call.sessionRef } : {}),
      ...(call?.signal ? { signal: call.signal } : {}),
    });
    if (choice && choice !== denyChoice(choices)?.value) {
      this.audit(id, call?.tool ?? '?', '-', `server prompt: ${choice}`);
      return { action: 'accept', content: { [form.field]: choice } };
    }
    this.audit(id, call?.tool ?? '?', '-', 'server prompt: denied');
    return { action: 'decline' };
  }

  private makeUpstream(config: IntegrationConfig): Upstream {
    const tokens =
      config.auth.kind === 'google'
        ? new GoogleTokenSource(this.opts.vault, config.id, this.opts.fetch)
        : config.oauth
          ? new OAuthTokenSource(
              this.opts.vault,
              config.id,
              config.oauth,
              this.opts.fetch ?? (config.allowPrivateNetwork ? fetch : guardedFetch()),
            )
          : null;
    // Generic sign-in: use its token when signed in; otherwise a pasted token (if any) is used as is.
    const vault = this.opts.vault;
    const accessToken =
      tokens instanceof OAuthTokenSource
        ? async () => ((await vault.getOAuthTokens(config.id)) ? tokens.accessToken() : null)
        : tokens
          ? () => tokens.accessToken()
          : null;
    return new Upstream(config, {
      secrets: () => this.opts.vault.getSecrets(config.id),
      ...(tokens && accessToken ? { accessToken, invalidateToken: () => tokens.invalidate() } : {}),
      onElicitation: (prompt, call) => this.onElicitation(config.id, prompt, call),
      onTools: (tools) => this.onTools(config.id, tools),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.log ? { log: this.opts.log } : {}),
      ...(this.opts.version ? { clientVersion: this.opts.version } : {}),
      ...this.opts.upstreamDeps,
    });
  }

  /** One local log line per decision: integration, tool, agent, outcome. Never arguments or results. */
  private audit(id: string, tool: string, agent: string, outcome: string): void {
    this.opts.log?.('info', `mcp ${id}/${tool} (${agent}): ${outcome}`);
  }
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function errorText(err: unknown): string {
  if (err instanceof NeedsAuthError) return `${err.message}. Sign in again in Pocket Agent on the PC.`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * A single-choice field in an elicitation form (Google's `approval_choice`): its name and the
 * choices with their labels (`enum` + `enumNames`, or `oneOf` with titles).
 */
export function choiceField(
  prompt: ElicitRequest['params'],
): { field: string; choices: ApprovalChoice[] } | null {
  const schema =
    'requestedSchema' in prompt
      ? (prompt.requestedSchema as { properties?: Record<string, unknown> })
      : undefined;
  const props = Object.entries(schema?.properties ?? {});
  if (props.length !== 1) return null;
  const [field, raw] = props[0]!;
  const p = raw as {
    enum?: unknown[];
    enumNames?: unknown[];
    oneOf?: Array<{ const?: unknown; title?: unknown }>;
  };
  if (Array.isArray(p.enum) && p.enum.every((v) => typeof v === 'string')) {
    const names = Array.isArray(p.enumNames) ? p.enumNames : [];
    return {
      field,
      choices: (p.enum as string[]).map((v, i) => ({
        value: v,
        label: typeof names[i] === 'string' ? (names[i] as string) : v,
      })),
    };
  }
  if (Array.isArray(p.oneOf) && p.oneOf.every((o) => typeof o.const === 'string')) {
    return {
      field,
      choices: p.oneOf.map((o) => ({
        value: o.const as string,
        label: typeof o.title === 'string' ? o.title : (o.const as string),
      })),
    };
  }
  return null;
}
