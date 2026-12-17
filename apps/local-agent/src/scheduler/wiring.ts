import type { CallToolResult } from '@modelcontextprotocol/client';
import type { JsonValue, ProviderId } from '@pocket-agent/protocol';
import type { BridgeLauncher } from '../integrations/agent-servers.js';
import type { McpGateway } from '../integrations/gateway.js';
import { unsupportedAdapter, type AgentAdapter } from './adapters/types.js';
import { WorkflowsFeature } from './feature.js';
import type { RunContext, ToolCallOutcome } from './runner.js';
import { policyIntegrations, RunRegistry, type Asker, type RunEntry } from './run-tools.js';

/**
 * Builds the workflow feature for the Local Agent service: the gateway gets the run registry (per-run
 * bridges), how a run asks the user and how folders are checked; the feature gets tool calls through
 * the gateway and per-run MCP servers.
 */

/** Agents not yet allowed to run unattended (plan §2.2, S0 results in §2.3). */
export const UNVERIFIED_AGENTS: Record<Exclude<ProviderId, 'claude-code'>, string> = {
  codex: 'Codex is not isolated yet: its command and patch tools could not be turned off for one run (S0).',
  opencode:
    'OpenCode is not verified yet: its `execute` tool still exposes built-in tools (S0, pending retest).',
  copilot: 'Copilot has not passed the isolation test yet.',
  antigravity: 'Antigravity cannot be limited to Pocket Agent tools for one run.',
  cursor: 'Cursor ignores per-session MCP servers (vendor bug), so it cannot be isolated.',
};

export function toOutcome(r: CallToolResult): ToolCallOutcome {
  const texts = (r.content ?? []).filter((c) => c.type === 'text').map((c) => (c as { text: string }).text);
  const joined = texts.join('\n');
  if (r.isError) return { ok: false, output: joined, error: joined.slice(0, 500) };
  if (r.structuredContent && typeof r.structuredContent === 'object')
    return { ok: true, output: r.structuredContent as JsonValue };
  try {
    return { ok: true, output: JSON.parse(joined) as JsonValue };
  } catch {
    return { ok: true, output: joined };
  }
}

export function createWorkflows(opts: {
  home: string;
  log: (level: 'info' | 'warn', msg: string) => void;
  send: (frame: unknown) => boolean;
  sendReliable: (frame: { eventId: string }) => void;
  pcPolicy(): Promise<{ workflowsEnabled: boolean; remoteApproval: boolean }>;
  allowedPath(p: string): Promise<boolean>;
  gateway: McpGateway;
  bridge: BridgeLauncher | null;
  agentVersion: string;
  claude?: AgentAdapter;
}): WorkflowsFeature {
  const runs = new RunRegistry();
  const entryFor = (ctx: RunContext): RunEntry => ({
    ctx,
    agentId: ctx.agentId,
    integrations: policyIntegrations(ctx.policy),
    title: ctx.workflowName,
  });
  const adapters = new Map<string, AgentAdapter>();
  if (opts.claude) adapters.set('claude-code', opts.claude);
  for (const [id, why] of Object.entries(UNVERIFIED_AGENTS))
    adapters.set(id, unsupportedAdapter(id as ProviderId, why));

  const holder: { feature?: WorkflowsFeature } = {};
  const ask: Asker = (entry, req) =>
    holder.feature!.askUser(
      { runId: entry.ctx.runId, workflowId: entry.ctx.workflowId, stepId: entry.ctx.stepId },
      {
        kind: 'tool',
        tool: req.tool,
        message: req.message,
        ...(req.preview ? { preview: req.preview } : {}),
        timeoutMs: entry.ctx.askTimeoutMs,
        title: entry.title,
      },
      entry.ctx.signal,
    );
  opts.gateway.runs = runs;
  opts.gateway.runAsk = ask;
  opts.gateway.runAllowedPath = (p) => opts.allowedPath(p);

  const feature = new WorkflowsFeature({
    home: opts.home,
    log: opts.log,
    send: opts.send,
    sendReliable: opts.sendReliable,
    pcPolicy: opts.pcPolicy,
    allowedPath: opts.allowedPath,
    integrationIds: async (agentId) => opts.gateway.integrationIds(agentId ?? undefined),
    callTool: async (ctx, integration, tool, args: Record<string, JsonValue>) =>
      toOutcome(await opts.gateway.callToolForRun(entryFor(ctx), integration, tool, args)),
    runServers: async (ctx) => {
      if (!opts.bridge) return { servers: [], release: () => undefined };
      const entry = entryFor(ctx);
      const token = runs.register(entry);
      const base = [
        ...opts.bridge.args,
        opts.bridge.script,
        '--home',
        opts.home,
        '--agent',
        ctx.agentId ?? 'workflow',
        '--run',
        token,
      ];
      const servers = [
        ...[...entry.integrations].map((id) => ({
          name: `pa_${id}`,
          command: opts.bridge!.command,
          args: [...base, '--server', id],
        })),
        ...(ctx.policy.tools.some((t) => t.tool.startsWith('pa_workspace.'))
          ? [{ name: 'pa_workspace', command: opts.bridge.command, args: [...base, '--server', 'workspace'] }]
          : []),
        { name: 'pa_workflow', command: opts.bridge.command, args: [...base, '--server', 'workflow'] },
      ];
      return { servers, release: () => runs.release(token) };
    },
    adapters,
    agentVersion: opts.agentVersion,
  });
  holder.feature = feature;
  return feature;
}
