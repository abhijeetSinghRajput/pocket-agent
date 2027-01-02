import type { RequestKind } from '@pocket-agent/core';
import type { CallToolResult, ElicitRequest, ElicitResult, Tool } from '@modelcontextprotocol/client';
import {
  baseName,
  composeName,
  emailBodies,
  gatedPolicy,
  isReadOnlyTool,
  providerName,
} from '@pocket-agent/core';
import {
  EmailReceipt,
  sensitiveToolMode,
  type EmailDraft,
  type IntegrationMirror,
  type IntegrationPreview,
} from '@pocket-agent/protocol';
import { buildPreview, emailPreviewGap, notionPreviewGap } from './preview.js';
import { isPrivateWriteTool, privateWrite } from './private-writes.js';
import { completeOf, providerFor, type Accounts } from './accounts.js';
import { parseWhoAmI, whoAmIFor } from './who-am-i.js';
import { GMAIL_MCP_URL } from './catalog.js';
import {
  allowsAgent,
  isPending,
  type IntegrationConfig,
  type IntegrationsFile,
  type ToolPolicy,
} from './config.js';
import { GoogleTokenSource, NeedsAuthError, type FetchFn } from './google-oauth.js';
import type { GoogleBroker } from './google-broker.js';
import { guardedFetch } from './net-guard.js';
import { OAuthTokenSource } from './oauth-flows.js';
import {
  denyChoice,
  effectivePolicy,
  filterChoices,
  isRecognisedRead,
  isSensitive,
  onceChoice,
  type ApprovalChoice,
} from './policy.js';
import type { IntegrationStore } from './store.js';
import { ChatGrants, type GrantKey } from './chat-grants.js';
import {
  DEFAULT_TRASH_COUNT,
  GRANT_GROUPS,
  MAX_TRASH_COUNT,
  grantKeyOf,
  grantText,
  hasGroups,
  isCounted,
  rememberText,
  type GrantGroup,
} from './grant-groups.js';
import { reconcileTools } from './tool-fingerprint.js';
import { ToolCache } from './tool-cache.js';
import { Upstream, type CallContext, type UpstreamDeps, type UpstreamStatus } from './upstream.js';
import type { Vault } from './vault.js';
import {
  callWorkflowTool,
  callWorkspace,
  combine,
  runDecision,
  explicitAllow,
  WORKFLOW_TOOLS,
  WORKSPACE_TOOLS,
  type Asker,
  type RunEntry,
  type RunRegistry,
} from '../scheduler/run-tools.js';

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
  /** Milestone 7: which account acts (shown on the approval; the identity never goes into a push). */
  account?: {
    connectionId: string;
    label: string | null;
    identity: string | null;
    isDefault: boolean;
    providerConnections: number;
  };
  /** Aborted when the agent gives up on the call: stop asking; the answer no longer counts. */
  signal?: AbortSignal;
  /**
   * Chat approvals: what "Allow for this chat" would cover. `accept` is called only when the user
   * chose it (the decision carried `remember`); the call itself still runs once either way.
   */
  grant?: { remember: string; accept: () => void };
  /** Shown instead of the fields built from the arguments (the gateway's own request_access card). */
  fields?: Array<{ label: string; value: string }>;
  /** Set by the gateway: an approver that refuses says why (the call is not run in every case). */
  onRefusal?: (why: Refusal) => void;
}

/**
 * Why an approval did not allow a call. Each one means "not run"; they differ only in what the log
 * and the calling agent are told. Before 3.18.4 every one was logged "denied by the user" and the
 * agent told "The user did not allow this action", also when nobody answered in time (2 Jan 2027).
 */
export type Refusal = 'denied' | 'no-answer' | 'cancelled' | 'unavailable';
const REFUSAL_AUDIT: Record<Refusal, string> = {
  denied: 'denied by the user',
  'no-answer': 'not run: no answer from the phone in time',
  cancelled: 'not run: cancelled before anyone answered',
  unavailable: 'not run: no way to ask for approval (remote approval off, or no chat for this call)',
};
const REFUSAL_MESSAGE: Record<Refusal, string> = {
  denied: 'The user did not allow this action.',
  'no-answer': 'No answer from the phone in time; the action was not run. Ask the user before calling it again.',
  cancelled: 'Cancelled before anyone answered; the action was not run.',
  unavailable:
    "This action needs the user's approval on the phone, which isn't possible right now (remote approval is off, or this call has no chat); it was not run.",
};

export interface Approver {
  /** Resolves with the chosen value, or null when nobody decided (which means deny). */
  decide(req: ApprovalRequest): Promise<string | null>;
}

/** Until approvals reach the phone (Milestone 3), nothing can be approved remotely: deny. */
export const DENY_ALL: Approver = {
  decide: async (req) => {
    req.onRefusal?.('unavailable');
    return null;
  },
};

export const ALLOW_ONCE = 'allow_once';
export const DENY = 'deny';
/** The gateway's own tool on grouped providers: one approval up front for a chat's work. */
export const REQUEST_ACCESS = 'pocket_agent_request_access';

const REQUEST_ACCESS_TOOL: Tool = {
  name: REQUEST_ACCESS,
  title: 'Ask the user for access for this chat',
  description:
    'Pocket Agent tool (not from the provider). Before working on many items, ask once for the kinds of work this task needs, so the user approves them together on their phone instead of every single action. Groups: "read" (search and read), "organise" (create and apply labels, archive), "drafts" (write drafts, never sends), "trash" (move to Trash or Spam; give "count", the most items you will trash or mark as spam). Approved groups last for this chat, at most 1 hour. Sending, replying, forwarding and filters are never covered: each one always asks.',
  inputSchema: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            group: { type: 'string', enum: [...GRANT_GROUPS] },
            count: { type: 'integer', minimum: 1, maximum: MAX_TRASH_COUNT },
          },
          required: ['group'],
        },
      },
      reason: {
        type: 'string',
        maxLength: 200,
        description: 'What the task is, in a few words, for the user.',
      },
    },
    required: ['groups'],
  },
};

/**
 * Approvals one chat may have waiting for the same tool at once. More are refused at once, without asking: an agent
 * once called a tool needing approval ~2,500 times in a loop, each one a notification (Copilot, phone test 2026-12-15).
 */
export const MAX_WAITING_APPROVALS = 5;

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
  /** Milestone 7: the connection's provider, label, verified account and setup state. */
  provider?: string;
  label?: string | null;
  identity?: string | null;
  pending?: boolean;
  isDefault?: boolean;
}

export interface GatewayOptions {
  googleBroker?: GoogleBroker;
  store: IntegrationStore;
  vault: Vault;
  approver?: Approver;
  log?: (level: 'info' | 'warn', msg: string) => void;
  fetch?: FetchFn;
  version?: string;
  /** Tests: replace upstream construction. */
  upstreamDeps?: Partial<UpstreamDeps>;
  /**
   * Milestone 7: migrates, reconciles and removes expired setups before anything is loaded, and knows each
   * connection's verified account. Without it (older tests) every integration stands alone.
   */
  accounts?: Accounts;
  /** Chat approvals (tests: a clock / report sink). */
  grants?: ChatGrants;
  /**
   * The running PC agent (not the CLI): connections check themselves — remote servers at start-up and after a
   * drop or failure (with back-off), any server right after its sign-in, key or settings changed — so the app
   * shows them connected with their tools without a Test. Local (stdio) servers otherwise start on first use.
   */
  autoConnect?: boolean;
  /** Where the last tool list of each connection is kept between runs (display only). */
  toolCacheFile?: string;
}

/** What the gateway knows about a connection's account (Milestone 7). */
export interface AccountView {
  provider: string;
  providerName: string;
  connectionId: string | null;
  label: string | null;
  identity: string | null;
  isDefault: boolean;
  /** Finished connections of the provider on this PC. */
  providerConnections: number;
  /** The multi-account write gate is on for the provider (default). */
  writesAsk: boolean;
  /** The other finished connections of the provider: their server names and labels. */
  siblings: Array<{ server: string; label: string | null; identity: string | null; isDefault: boolean }>;
}

/** Protocol versions the bridge-facing server speaks (all 2025-era, request/response only). */
const BRIDGE_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

/**
 * Whether a tool may be a private write at all: only the fixed list in private-writes.ts, and never one the server
 * calls destructive. Its argument check, not the catalog's "sensitive" mark, decides each call (the catalog marks
 * Calendar's create_event for its invitations; one without guests sends none). Off still wins (`stored`).
 */
function privateWriteEligible(_config: IntegrationConfig, tool: Tool): boolean {
  return tool.annotations?.destructiveHint !== true;
}

/** A connection that couldn't say who signed in is asked again after this long. */
const WHO_AM_I_RETRY_MS = 10 * 60_000;

export class McpGateway {
  private readonly upstreams = new Map<string, Upstream>();
  private configs = new Map<string, IntegrationConfig>();
  /** Per provider settings and verified identities, as of the last reload (Milestone 7). */
  private providerSettings: IntegrationsFile['providers'] = {};
  private identities = new Map<string, NonNullable<IntegrationMirror['identity']>>();
  approver: Approver;
  /** Authentication challenges from any connection (M8.3); set by the service to the request handler. */
  onAuthChallenge:
    | ((id: string, c: { status: number; wwwAuthenticate: string | null; requestKind: RequestKind }) => void)
    | null = null;
  /** Chat approvals ("Allow for this chat"), in memory only. */
  readonly grants: ChatGrants;
  /**
   * Workflow runs (docs/workflow-scheduler-plan.md §2.1): run tokens of the per-run bridges, how a
   * run asks the user, and how folders are checked. Set by the service; without them no run bridge
   * is served.
   */
  runs: RunRegistry | null = null;
  runAsk: Asker | null = null;
  runAllowedPath: ((p: string) => Promise<boolean>) | null = null;
  /** The PC's blocked folders for pa_workspace paths (default: folder-access isBlockedFolder). */
  runIsBlocked: ((p: string) => boolean) | null = null;
  /** Approvals waiting on the user, by chat (or agent), connection and tool (MAX_WAITING_APPROVALS). */
  private readonly waiting = new Map<string, number>();

  private loaded = false;
  private readonly toolCache: ToolCache | null;

  /** Fingerprint saves in progress (awaited by close). */
  private readonly saving = new Set<Promise<void>>();

  /** Called after the gateway itself changed the integrations (tool fingerprints): send a snapshot. */
  onChanged: (() => void) | null = null;

  constructor(private readonly opts: GatewayOptions) {
    this.approver = opts.approver ?? DENY_ALL;
    this.grants = opts.grants ?? new ChatGrants(opts.log ? { log: opts.log } : {});
    this.toolCache = opts.toolCacheFile ? new ToolCache(opts.toolCacheFile, opts.log) : null;
  }

  /** Whether a connection checks itself without being asked (on, finished setup, in the PC agent). */
  private autoChecks(c: IntegrationConfig): boolean {
    return Boolean(this.opts.autoConnect) && c.enabled && !isPending(c);
  }

  /**
   * A fresh tool list (plan §9.4): changed tools are reset to Ask in memory at once — before the
   * list is used for any call — then saved. New tools are recorded, removed ones forgotten.
   */
  private onTools(id: string, tools: Tool[]): void {
    const current = this.configs.get(id);
    if (!current) return;
    this.toolCache?.set(id, tools);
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
    // Expired setups are removed and older files migrated before anything is loaded (Milestone 7 §4.4).
    if (this.opts.accounts) await this.opts.accounts.prepare();
    const file = await this.opts.store.read();
    const list = file.integrations;
    this.providerSettings = file.providers;
    const identities = new Map<string, NonNullable<IntegrationMirror['identity']>>();
    if (this.opts.accounts) {
      for (const c of list) {
        const e = await this.opts.accounts.identityOf(c).catch(() => undefined);
        if (e)
          identities.set(c.id, {
            display: e.display,
            kind: e.kind,
            verified: e.subjectKey !== null,
            ...e.profile,
          });
      }
    }
    this.identities = identities;
    // Connections whose server can say who signed in, but nothing has yet: asked once they are up.
    setTimeout(() => void this.askWhoSignedIn(list), 2_000).unref?.();
    const next = new Map(list.map((c) => [c.id, c]));
    const saved = this.toolCache ? await this.toolCache.load() : null;
    for (const [id, up] of this.upstreams) {
      if (!next.has(id)) {
        await up.close();
        this.upstreams.delete(id);
      }
    }
    // Connections that are new or were reset by this change: they check themselves right away.
    const fresh: Upstream[] = [];
    for (const c of list) {
      let up = this.upstreams.get(c.id);
      const before = this.configs.get(c.id);
      // How it signs in is fixed when the connection is made (its token source): a sign-in found or
      // changed later (a server added before its probe found OAuth) needs a new connection, or it
      // keeps sending no token and the server answers 401 after every sign-in (Firecrawl, 2026-12-11).
      if (up && before && signInShape(before) === signInShape(c)) {
        if (await up.reconfigure(c)) fresh.push(up);
      } else {
        if (up) await up.close();
        up = this.makeUpstream(c);
        const kept = saved?.get(c.id);
        if (kept) up.seedTools(kept);
        this.upstreams.set(c.id, up);
        fresh.push(up);
      }
      const remote = c.transport.type !== 'stdio';
      up.setAutoConnect(this.autoChecks(c) && remote);
    }
    this.configs = next;
    this.toolCache?.keepOnly(new Set(next.keys()));
    const firstLoad = !this.loaded;
    this.loaded = true;
    if (!this.opts.autoConnect) return;
    for (const up of fresh) {
      const c = next.get(up.id)!;
      if (!this.autoChecks(c)) continue;
      // At start-up only remote servers connect; a local one starts when it is first used (no needless npx).
      // Later, a connection just added, turned on or given new settings is checked whatever it runs on.
      if (firstLoad && c.transport.type === 'stdio') continue;
      up.warm(true);
    }
  }

  /** Resolves once no tool-fingerprint save is in progress. */
  async settled(): Promise<void> {
    while (this.saving.size) await Promise.all([...this.saving]);
  }

  async close(): Promise<void> {
    this.grants.close();
    await this.toolCache?.flush();
    await Promise.all([...this.saving]);
    await Promise.all([...this.upstreams.values()].map((u) => u.close()));
  }

  /**
   * Integrations ready to offer to an agent (enabled, allowed for it, and — Milestone 7 — not an unfinished
   * account setup). Used by adapters (Milestone 3).
   */
  forAgent(agent: string): IntegrationConfig[] {
    return [...this.configs.values()].filter((c) => c.enabled && !isPending(c) && allowsAgent(c, agent));
  }

  /** A connection's account, its provider's other connections and the provider's settings (Milestone 7). */
  accountView(id: string): AccountView | null {
    const config = this.configs.get(id);
    if (!config) return null;
    const provider = providerFor(config);
    const complete = completeOf({ integrations: [...this.configs.values()] }, provider);
    const settings = this.providerSettings[provider];
    const defaultId = settings?.defaultConnectionId ?? null;
    const view = (c: IntegrationConfig) => ({
      label: c.label ?? null,
      identity: this.identities.get(c.id)?.display ?? null,
      isDefault: Boolean(c.connectionId) && c.connectionId === defaultId,
    });
    return {
      provider,
      providerName: providerName(provider, baseName(config.name)),
      connectionId: config.connectionId ?? null,
      ...view(config),
      providerConnections: complete.length,
      writesAsk: settings?.writesAsk ?? true,
      siblings: complete
        .filter((c) => c.id !== id && c.enabled)
        .map((c) => ({ server: `pa_${c.id}`, ...view(c) })),
    };
  }

  /**
   * The policy a call runs under: the stored one (sensitive tools never Allow), then the multi-account write
   * gate (plan M7 §8.4) — with 2+ finished connections of the provider, every tool that isn't read-only asks,
   * whatever is configured. Enforced here, for every agent; not an instruction to the agent.
   */
  private policyFor(config: IntegrationConfig, tool: Tool): ToolPolicy {
    const stored = effectivePolicy(config, tool);
    const account = this.accountView(config.id);
    if (!account) return stored;
    return gatedPolicy({
      stored,
      sensitive: isSensitive(config, tool),
      readOnly: isReadOnlyTool(
        account.provider,
        { name: tool.name, readOnly: tool.annotations?.readOnlyHint === true },
        config.trust,
      ),
      providerConnections: account.providerConnections,
      writesAsk: account.writesAsk,
    });
  }

  /** The verified account of a connection as last loaded (display only). */
  identityInfo(id: string): IntegrationMirror['identity'] {
    return this.identities.get(id);
  }

  /** When each connection was last asked who signed in (not again within WHO_AM_I_RETRY_MS). */
  private whoAmIAskedAt = new Map<string, number>();

  /**
   * For connections without a shown account (most OAuth MCP servers give no id token), asks the
   * server's own "who am I" tool (who-am-i.ts) and keeps the answer as the connection's identity,
   * so the app says which account it is, as it does for Gmail.
   */
  private async askWhoSignedIn(list: IntegrationConfig[]): Promise<void> {
    const accounts = this.opts.accounts;
    if (!accounts) return;
    for (const c of list) {
      if (!c.enabled || this.identities.get(c.id)?.display) continue;
      const recipe = whoAmIFor(providerFor(c));
      const up = this.upstreams.get(c.id);
      if (!recipe || !up) continue;
      const last = this.whoAmIAskedAt.get(c.id) ?? 0;
      if (Date.now() - last < WHO_AM_I_RETRY_MS) continue;
      this.whoAmIAskedAt.set(c.id, Date.now());
      try {
        const result = await up.call(recipe.tool, recipe.args ?? {}, true, AbortSignal.timeout(20_000));
        const answer = parseWhoAmI(recipe, result);
        if (!answer) continue;
        await accounts.setDisplay(c, answer);
        const e = await accounts.identityOf(c);
        if (e) this.identities.set(c.id, { display: e.display, kind: e.kind, verified: e.subjectKey !== null, ...e.profile });
        this.onChanged?.();
      } catch (err) {
        // Not signed in yet, or the server is away: asked again later.
        this.opts.log?.('info', `${c.id}: who signed in not known yet: ${(err as Error).message}`);
      }
    }
  }

  /** Per-provider settings as last loaded. */
  providers(): IntegrationsFile['providers'] {
    return this.providerSettings;
  }

  /** "[Gmail · Work · work@example.com]" for tool descriptions when a provider has several accounts. */
  private accountTag(id: string): string | null {
    const a = this.accountView(id);
    if (!a || a.providerConnections < 2) return null;
    const parts = [a.providerName, a.label ?? 'account not named yet', ...(a.identity ? [a.identity] : [])];
    return `[${parts.join(' · ')}${a.isDefault ? ' — default for reading' : ''}]`;
  }

  private instructionsFor(config: IntegrationConfig): string {
    const access = hasGroups(providerFor(config))
      ? ` Before working on many emails (labelling, archiving, trashing several), call ${REQUEST_ACCESS} once with the groups the task needs (and for trash the most items you will trash) plus a short reason: the user approves them together for this chat instead of every single action. Sending, replying, forwarding and filters always ask each time.`
      : '';
    const base = `${config.name}, connected through Pocket Agent on this PC. Some actions need the user's approval on their phone; a refused action returns an error saying so.${access}`;
    const a = this.accountView(config.id);
    if (!a || a.providerConnections < 2) return base;
    const me = `${a.providerName} account ${a.label ? `"${a.label}"` : '(not named yet)'}${a.identity ? ` (${a.identity})` : ''}${a.isDefault ? ', the default for reading' : ''}`;
    const others = a.siblings
      .map(
        (s) =>
          `${s.server} (${s.label ? `"${s.label}"` : 'not named'}${s.identity ? `, ${s.identity}` : ''}${s.isDefault ? ', default for reading' : ''})`,
      )
      .join('; ');
    return [
      `${me}, connected through Pocket Agent on this PC.`,
      others ? `Other ${a.providerName} accounts here are separate servers: ${others}.` : '',
      `Which account: use the one the user names. If they don't say and the request only reads, you may use the default for reading${a.siblings.some((s) => s.isDefault) || a.isDefault ? '' : ' (none is set)'} and must say which account you used; for "all accounts" use each one. If there is no default or it is unclear, ask the user. Never send, reply, forward, change or delete anything from an account the user didn't clearly choose.`,
      `Every action that changes something asks the user on their phone first; a refused action returns an error saying so.${access}`,
    ]
      .filter(Boolean)
      .join(' ');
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
        ...((): Partial<IntegrationView> => {
          const a = this.accountView(c.id);
          return a
            ? {
                provider: a.provider,
                label: a.label,
                identity: a.identity,
                pending: isPending(c),
                isDefault: a.isDefault,
              }
            : {};
        })(),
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
    const names =
      this.upstreams
        .get(id)
        ?.status()
        .tools?.map((t) => t.name) ?? [];
    const config = this.configs.get(id);
    // The gateway's own request_access tool is a bridge tool too (agents pre-approve it; the gateway asks).
    return names.length && config && hasGroups(providerFor(config)) ? [...names, REQUEST_ACCESS] : names;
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

  /**
   * What a workflow may do with a tool, for building a workflow's policy from a chat: whether it exists on this
   * connection, is recognised as only reading, is sensitive, or can be a private write (private-writes.ts). Lists
   * the connection's tools if they were never listed. Null for an unknown connection.
   */
  async workflowToolInfo(
    id: string,
    name: string,
  ): Promise<{
    exists: boolean;
    read: boolean;
    sensitive: boolean;
    privateWrite: boolean;
    tools: string[];
  } | null> {
    const config = this.configs.get(id);
    if (!config || !config.enabled || isPending(config)) return null;
    let tools: Tool[] = this.upstreams.get(id)?.status().tools ?? [];
    if (!tools.length)
      tools = await this.require(id)
        .upstream.tools()
        .catch(() => []);
    const tool = tools.find((t) => t.name === name);
    const names = tools.map((t) => t.name);
    if (!tool) return { exists: false, read: false, sensitive: false, privateWrite: false, tools: names };
    return {
      exists: true,
      read: isRecognisedRead(config, tool),
      sensitive: isSensitive(config, tool),
      privateWrite: privateWriteEligible(config, tool) && isPrivateWriteTool(providerFor(config), name),
      tools: names,
    };
  }

  /** A connection's display name and account (for workflow summaries): "Gmail", "me@example.com". */
  workflowAccount(id: string): { name: string; account: string | null } | null {
    const config = this.configs.get(id);
    if (!config) return null;
    const view = this.accountView(id);
    return {
      name: view?.providerName ?? config.name,
      account: view?.identity ?? view?.label ?? config.label ?? null,
    };
  }

  /** A tool as last listed (no connection); undefined if unknown or never listed. */
  cachedTool(id: string, name: string): Tool | undefined {
    return this.upstreams
      .get(id)
      ?.status()
      .tools?.find((t) => t.name === name);
  }

  /**
   * New credentials (a sign-in, a token, a sign-out): drops the connection and, in the PC agent, connects again at
   * once so the app shows it connected with its tools.
   */
  async reconnect(id: string): Promise<void> {
    const config = this.configs.get(id);
    const up = this.upstreams.get(id);
    if (!config || !up) return;
    await up.restart();
    if (this.autoChecks(config)) up.warm(true);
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

  /** The phone confirmed this specific message and sender. Agent-driven calls still ask normally. */
  async sendEmailFromApp(id: string, senderEmail: string, draft: EmailDraft) {
    const { config, upstream } = this.require(id);
    if (
      config.template !== 'gmail' ||
      config.auth.kind !== 'google' ||
      config.transport.type !== 'http' ||
      config.transport.url !== GMAIL_MCP_URL ||
      !config.enabled ||
      isPending(config)
    )
      return { error: 'This Gmail account is unavailable.' };
    const tool = (await upstream.tools()).find((item) => item.name === 'send_message');
    if (!tool || this.policyFor(config, tool) === 'off')
      return { error: 'Sending email is disabled for this Gmail account.' };
    const tokens = new GoogleTokenSource(
      this.opts.vault,
      id,
      this.opts.fetch,
      Date.now,
      this.opts.googleBroker,
    );
    const pinnedAccessToken = await tokens.accessToken(senderEmail);
    const current = this.configs.get(id);
    if (!current?.enabled || isPending(current) || this.policyFor(current, tool) === 'off')
      return { error: 'This Gmail account changed before sending.' };
    try {
      // Drafts are written in Markdown: Gmail gets rich HTML and a clean plain-text alternative,
      // never the raw markers (its send_message says not to put Markdown in `body`).
      const result = await upstream.call(
        'send_message',
        { ...draft, ...emailBodies(draft.body) },
        true,
        undefined,
        { pinnedAccessToken },
      );
      this.audit(id, 'send_message', 'app', result.isError ? 'ran (tool error)' : 'ran');
      if (result.isError)
        return { error: 'Gmail returned an error. Check Sent before trying again.', unknown: true };
      const candidates: unknown[] = [result.structuredContent];
      for (const part of result.content ?? []) {
        if (part.type !== 'text') continue;
        try {
          candidates.push(JSON.parse(part.text));
        } catch {
          /* Only a structured Gmail receipt confirms delivery. */
        }
      }
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object') continue;
        const receipt = EmailReceipt.safeParse({
          messageId: 'id' in candidate ? candidate.id : undefined,
          senderEmail,
        });
        if (receipt.success) return { receipt: receipt.data };
      }
    } catch {
      this.audit(id, 'send_message', 'app', 'delivery unconfirmed');
    }
    return { error: 'Gmail did not confirm delivery. Check Sent before sending again.', unknown: true };
  }

  private async runTool(
    id: string,
    caller: { agent: string } | { terminal: true } | { run: RunEntry },
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    sessionRef?: string,
  ): Promise<CallToolResult> {
    const agent =
      'agent' in caller
        ? caller.agent
        : 'run' in caller
          ? `workflow:${caller.run.agentId ?? 'no-agent'}`
          : 'terminal';
    const { config, upstream } = this.require(id);
    if (isPending(config)) {
      this.audit(id, name, agent, 'refused (account setup not finished)');
      return toolError(`${config.name} is not set up yet on this PC.`);
    }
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
    if (!now?.enabled || isPending(now)) return toolError(`${config.name} is turned off on this PC.`);
    if ('run' in caller) return this.runForWorkflow(caller.run, id, now, tool, name, args, signal);
    const policy = this.policyFor(now, tool);
    const sensitive = isSensitive(now, tool);
    const account = this.accountView(id);
    const approvalAccount =
      account?.connectionId && account.providerConnections >= 1
        ? {
            account: {
              connectionId: account.connectionId,
              label: account.label,
              identity: account.identity,
              isDefault: account.isDefault,
              providerConnections: Math.max(1, account.providerConnections),
            },
          }
        : {};
    const displayName = account ? composeName(account.providerName, account.label) : config.name;
    if (policy === 'off') {
      this.audit(id, name, agent, 'refused (off)');
      return toolError(`The tool "${name}" is turned off for ${config.name} on this PC.`);
    }
    let approvedByUser = false;
    let via = '';
    if (policy === 'ask') {
      // Chat approvals (plan §3.2): a live "Allow for this chat" of this chat, agent, account and group.
      const key = 'agent' in caller ? this.grantKey(now, name, sensitive, caller.agent, sessionRef) : null;
      const covered = key ? this.grants.use(key) : null;
      if (covered) {
        via = ` under chat approval "${covered.group}"${covered.remaining !== undefined ? ` (${covered.remaining} left)` : ''}`;
      } else {
        const waitKey = `${sessionRef ?? agent}|${id}|${name}`;
        const waiting = this.waiting.get(waitKey) ?? 0;
        if (waiting >= MAX_WAITING_APPROVALS) {
          this.audit(id, name, agent, 'refused (too many approvals waiting)');
          return toolError(
            `Not run: ${waiting} calls of "${name}" are already waiting for the user's approval in this chat. Don't call it again; wait for the user's answer.`,
          );
        }
        this.waiting.set(waitKey, waiting + 1);
        const { choice, refusal } = await this.ask({
          kind: 'tool',
          integrationId: id,
          integrationName: displayName,
          agent,
          tool: name,
          args,
          choices: TOOL_CHOICES,
          sensitive,
          template: config.template,
          ...approvalAccount,
          ...(sessionRef ? { sessionRef } : {}),
          ...(signal ? { signal } : {}),
          ...(key ? { grant: this.grantOffer(key, id, displayName) } : {}),
        }).finally(() => {
          const left = (this.waiting.get(waitKey) ?? 1) - 1;
          if (left > 0) this.waiting.set(waitKey, left);
          else this.waiting.delete(waitKey);
        });
        if (choice !== ALLOW_ONCE) {
          this.audit(id, name, agent, REFUSAL_AUDIT[refusal]);
          return toolError(REFUSAL_MESSAGE[refusal]);
        }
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
      this.audit(id, name, agent, `${result.isError ? 'ran (tool error)' : 'ran'}${via}`);
      return this.withAccountNote(id, result);
    } catch (err) {
      this.audit(id, name, agent, 'failed');
      return toolError(errorText(err));
    }
  }

  /**
   * The approval preview of a sensitive tool in a workflow run, as for chat approvals (recipient,
   * subject, the first 300 characters, the acting account). A gap when the tool has none, or when
   * what would be sent differs from what the preview can show: that would be a blind approval.
   */
  private runPreview(
    id: string,
    config: IntegrationConfig,
    name: string,
    args: Record<string, unknown>,
  ): { preview: IntegrationPreview } | { gap: string } {
    const gap = config.template === 'gmail' ? emailPreviewGap(name, args) : notionPreviewGap(name, args);
    if (gap) return { gap };
    const account = this.accountView(id);
    const preview = buildPreview({
      integrationId: id,
      integrationName: account ? composeName(account.providerName, account.label) : config.name,
      template: config.template,
      tool: name,
      args,
      kind: 'tool',
      sensitive: true,
      ...(account?.connectionId && account.providerConnections >= 1
        ? {
            account: {
              connectionId: account.connectionId,
              label: account.label,
              identity: account.identity,
              isDefault: account.isDefault,
              providerConnections: Math.max(1, account.providerConnections),
            },
          }
        : {}),
    });
    return preview.fields.some((f) => f.label !== 'From')
      ? { preview }
      : { gap: 'this tool has no approval preview' };
  }

  /**
   * A tool call from a workflow run (an `mcp` step, or a run's agent through its per-run bridge).
   * The decision is the narrower of the PC's integration policy and the run's approved policy;
   * sensitive tools always ask; chat approvals never apply. Whatever the agent would have
   * auto-approved on its own side is irrelevant here (plan §2.1).
   */
  private async runForWorkflow(
    entry: RunEntry,
    id: string,
    config: IntegrationConfig,
    tool: Tool,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const ref = `pa_${id}.${name}`;
    const mutating = tool.annotations?.readOnlyHint !== true;
    // The integration's own per-agent setting applies to the workflow's agent too.
    const permitted =
      entry.integrations.has(id) && (entry.agentId === null || allowsAgent(config, entry.agentId));
    const stored = this.policyFor(config, tool);
    const run = runDecision(entry.ctx.policy, entry.ctx.stepTools, ref);
    let decision = permitted ? combine(stored, run) : 'deny';
    const recognisedSensitive = isSensitive(config, tool);
    const recognisedRead = isRecognisedRead(config, tool);
    // Approved for this workflow (owner decision 2026-12-18): the user approved this exact tool as "without asking"
    // in this workflow's policy. That stands in for the connection's Ask (never its Off) for a recognised read, and
    // for a private write whose arguments keep it inside the user's own account (private-writes.ts). Sensitive
    // tools, other writes and wildcard rules are not covered.
    let privateWriteOk = false;
    const approved =
      permitted && stored !== 'off' && explicitAllow(entry.ctx.policy, entry.ctx.stepTools, ref);
    if (approved && !recognisedSensitive && recognisedRead) decision = 'allow';
    else if (approved && !recognisedRead && privateWriteEligible(config, tool)) {
      const account = this.accountView(id);
      if (account && privateWrite(account.provider, name, args).ok) {
        decision = 'allow';
        privateWriteOk = true;
      }
    }
    // Unattended runs: anything not recognised as only reading (or an approved private write) is potentially
    // sensitive and goes through the same rule (preview or refuse), never run automatically.
    const sensitive = !recognisedRead && !privateWriteOk;
    if (decision === 'allow' && sensitive) decision = 'ask';
    const who = `workflow:${entry.agentId ?? 'no-agent'}`;
    // Sensitive tools (owner decision 2026-12-17): asked about only with a preview of what they
    // send, under a policy that opted in to previews. Otherwise refused, never asked blind.
    let preview: IntegrationPreview | undefined;
    if (decision === 'ask' && sensitive) {
      const mode = sensitiveToolMode(entry.ctx.policy);
      const refuse = (reason: string, why: string) => {
        entry.ctx.recordCall({ tool: ref, mutating, decision: 'deny', ran: false, detail: reason });
        this.audit(id, name, who, `refused (${reason})`);
        return toolError(`${why} Not run: ${ref}. Don't retry it.`);
      };
      const what = recognisedSensitive
        ? ''
        : " Pocket Agent doesn't recognise this tool as only reading, so it is treated as sensitive.";
      if (mode === 'deny')
        return refuse(
          'sensitive tools denied',
          `This workflow's approved policy denies sensitive tools.${what}`,
        );
      if (mode === 'refused-no-preview')
        return refuse(
          'sensitive tool without preview',
          `Sensitive tools need an approval preview, which this workflow's approved policy doesn't turn on.${what}`,
        );
      const built = this.runPreview(id, config, name, args);
      if ('gap' in built)
        return refuse(
          'no preview available',
          `This call can't be shown in an approval preview (${built.gap}), so it cannot be approved from a workflow.${what}`,
        );
      preview = built.preview;
    }
    if (decision === 'deny') {
      entry.ctx.recordCall({ tool: ref, mutating, decision: 'deny', ran: false });
      this.audit(id, name, who, 'refused (workflow policy)');
      return toolError(`Not allowed by this workflow's approved policy: ${ref}. Don't retry it.`);
    }
    if (decision === 'ask') {
      const answer = this.runAsk
        ? await this.runAsk(entry, { tool: ref, message: `Allow ${ref}?`, ...(preview ? { preview } : {}) })
        : 'deny';
      if (answer !== 'allow') {
        entry.ctx.recordCall({ tool: ref, mutating, decision: 'ask', ran: false, detail: answer });
        this.audit(id, name, who, `denied (${answer})`);
        return toolError(
          answer === 'timeout'
            ? 'Nobody approved this in time. Not run.'
            : 'The user did not allow this action.',
        );
      }
    }
    if (signal?.aborted || entry.ctx.signal.aborted) return toolError('Cancelled: the run stopped.');
    try {
      const result = await this.require(id).upstream.call(
        name,
        args,
        decision === 'ask',
        signal ?? entry.ctx.signal,
        { agent: who },
      );
      entry.ctx.recordCall({
        tool: ref,
        mutating,
        decision,
        ran: true,
        ...(result.isError ? { detail: 'tool error' } : {}),
      });
      this.audit(id, name, who, result.isError ? 'ran (tool error)' : 'ran');
      return this.withAccountNote(id, result);
    } catch (err) {
      entry.ctx.recordCall({ tool: ref, mutating, decision, ran: true, detail: 'failed' });
      this.audit(id, name, who, 'failed');
      return toolError(errorText(err));
    }
  }

  /** Integrations a workflow may name (enabled and set up), by id. */
  integrationIds(agentId?: string): string[] {
    return [...this.configs.values()]
      .filter((c) => c.enabled && !isPending(c) && (!agentId || allowsAgent(c, agentId)))
      .map((c) => c.id);
  }

  /** An `mcp` step: a direct tool call through the gateway, under the run's policy. */
  callToolForRun(
    entry: RunEntry,
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    if (!this.configs.has(id)) return Promise.resolve(toolError(`No integration "${id}" on this PC.`));
    return this.runTool(id, { run: entry }, name, args, entry.ctx.signal);
  }

  /**
   * The MCP server a run's bridge talks to (`/run/<server>/bridge`): one of the run's integrations,
   * `workspace` (files and commands) or `workflow` (report_result, read_skill). Unknown tokens,
   * finished runs and servers outside the run's policy get nothing.
   */
  async runBridge(server: string, token: string, msg: JsonRpc, signal?: AbortSignal): Promise<object | null> {
    const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
    if (!isRequest) return null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code, message },
    });
    const entry = this.runs?.get(token);
    if (!entry || entry.ctx.signal.aborted) return fail(-32001, 'This workflow run has ended.');
    const own = server === 'workspace' || server === 'workflow';
    if (!own && !entry.integrations.has(server))
      return fail(-32001, `pa_${server} is not part of this workflow.`);
    const config = own ? undefined : this.configs.get(server);
    if (!own && (!config || !config.enabled || isPending(config)))
      return fail(-32001, `pa_${server} is not available on this PC.`);
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: `pocket-agent-run-${server}`, version: this.opts.version ?? '0' },
        });
      case 'ping':
        return reply({});
      case 'tools/list': {
        const visible = (ref: string) => runDecision(entry.ctx.policy, entry.ctx.stepTools, ref) !== 'deny';
        if (server === 'workflow')
          return reply({
            tools: WORKFLOW_TOOLS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          });
        if (server === 'workspace') {
          // A file tool is offered when any rule could allow or ask for it (paths are checked per call).
          const offered = WORKSPACE_TOOLS.filter(
            (t) =>
              entry.ctx.policy.tools.some(
                (r) => r.tool === `pa_workspace.${t.name}` || r.tool === 'pa_workspace.*',
              ) &&
              (!entry.ctx.stepTools ||
                entry.ctx.stepTools.includes(`pa_workspace.${t.name}`) ||
                entry.ctx.stepTools.includes('pa_workspace.*')),
          );
          return reply({
            tools: offered.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: { readOnlyHint: t.readOnly },
            })),
          });
        }
        try {
          const tools = await this.require(server).upstream.tools();
          const offered = tools.filter(
            (t) => this.policyFor(config!, t) !== 'off' && visible(`pa_${server}.${t.name}`),
          );
          return reply({
            tools: offered.map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              inputSchema: t.inputSchema,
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
        if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args))
          return fail(-32602, 'tools/call needs a name and an arguments object');
        if (server === 'workflow')
          return reply(await callWorkflowTool(entry, name, args as Record<string, unknown>));
        if (server === 'workspace') {
          if (!this.runAllowedPath || !this.runAsk) return fail(-32001, 'Workspace tools are not available.');
          return reply(
            await callWorkspace(
              entry,
              {
                allowedPath: this.runAllowedPath,
                ask: this.runAsk,
                ...(this.runIsBlocked ? { isBlocked: this.runIsBlocked } : {}),
              },
              name,
              args as Record<string, unknown>,
            ),
          );
        }
        return reply(
          await this.runTool(server, { run: entry }, name, args as Record<string, unknown>, signal),
        );
      }
      default:
        return fail(-32601, `Method not supported: ${msg.method}`);
    }
  }

  /** With several accounts, a result says which account answered (structured content untouched). */
  private withAccountNote(id: string, result: CallToolResult): CallToolResult {
    const a = this.accountView(id);
    if (!a || a.providerConnections < 2 || !Array.isArray(result.content)) return result;
    const who = `${a.label ?? 'account not named yet'}${a.identity ? `, ${a.identity}` : ''}`;
    return {
      ...result,
      content: [...result.content, { type: 'text', text: `(${a.providerName} account: ${who})` }],
    };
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
    if (isPending(config)) return fail(-32001, `${config.name} is not set up yet on this PC`);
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
          instructions: this.instructionsFor(config),
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list': {
        if (!config.enabled) return reply({ tools: [] });
        try {
          const tools = await this.require(id).upstream.tools();
          const current = this.configs.get(id) ?? config;
          const tag = this.accountTag(id);
          const offered = tools.filter((t) => this.policyFor(current, t) !== 'off');
          const access = offered.length > 0 && hasGroups(providerFor(current)) ? [REQUEST_ACCESS_TOOL] : [];
          return reply({
            tools: [...offered, ...access].map((t) => ({
              name: t.name,
              ...(t.title ? { title: t.title } : {}),
              ...(t.description || tag
                ? { description: [tag, t.description].filter(Boolean).join(' ') }
                : {}),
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
        if (name === REQUEST_ACCESS && hasGroups(providerFor(config))) {
          return reply(
            await this.requestAccess(id, agent, args as Record<string, unknown>, signal, sessionRef),
          );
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

  /** The chat-approval key of a call, or null when no chat approval can cover it. */
  private grantKey(
    config: IntegrationConfig,
    tool: string,
    sensitive: boolean,
    agent: string | undefined,
    sessionRef: string | undefined,
  ): GrantKey | null {
    if (!sessionRef || !agent) return null;
    const group = grantKeyOf(providerFor(config), tool, {
      sensitive,
      changed: config.changedTools.includes(tool),
    });
    return group ? { ref: sessionRef, agent, connection: config.connectionId ?? config.id, group } : null;
  }

  /** "Allow for this chat" on a prompt: what it covers, and the grant it makes when chosen. */
  private grantOffer(
    key: GrantKey,
    integrationId: string,
    name: string,
  ): NonNullable<ApprovalRequest['grant']> {
    const count = isCounted(key.group) ? DEFAULT_TRASH_COUNT : undefined;
    return {
      remember: rememberText(key.group, name, count),
      accept: () => void this.grants.add(key, { integrationId, name, ...(count ? { count } : {}) }),
    };
  }

  /**
   * The gateway's own request_access tool (plan §3.3 b): one approval up front for the groups a task
   * needs. The card's text is the gateway's; the agent's reason is shown apart, as its words.
   */
  private async requestAccess(
    id: string,
    agent: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    sessionRef?: string,
  ): Promise<CallToolResult> {
    const config = this.configs.get(id);
    if (!config?.enabled || isPending(config)) return toolError('This integration is turned off on this PC.');
    if (!sessionRef) return toolError('Access can only be approved from a Pocket Agent chat.');
    const parsed = parseAccess(args);
    if ('error' in parsed) return toolError(parsed.error);
    const a = this.accountView(id);
    const name = a ? composeName(a.providerName, a.label) : config.name;
    const lines = parsed.groups.map((g) => grantText(g.group, name, g.count));
    const { choice, refusal } = await this.ask({
      kind: 'tool',
      integrationId: id,
      integrationName: name,
      agent,
      tool: REQUEST_ACCESS,
      choices: TOOL_CHOICES,
      sensitive: parsed.groups.some((g) => isCounted(g.group)),
      template: config.template,
      sessionRef,
      ...(signal ? { signal } : {}),
      ...(a?.connectionId
        ? {
            account: {
              connectionId: a.connectionId,
              label: a.label,
              identity: a.identity,
              isDefault: a.isDefault,
              providerConnections: Math.max(1, a.providerConnections),
            },
          }
        : {}),
      fields: [
        { label: 'Allow in this chat', value: lines.join('; ') },
        { label: 'For', value: 'This chat only, at most 1 hour' },
        { label: 'Still asks every time', value: 'Sending, replying, forwarding, filters' },
        ...(parsed.reason ? [{ label: 'Agent says', value: parsed.reason }] : []),
      ],
    });
    if (choice !== ALLOW_ONCE) {
      this.audit(id, REQUEST_ACCESS, agent, REFUSAL_AUDIT[refusal]);
      return toolError(
        refusal === 'denied'
          ? 'The user did not approve this access. Each action will ask on its own.'
          : `${REFUSAL_MESSAGE[refusal]} Each action will ask on its own.`,
      );
    }
    if (signal?.aborted) return toolError('Cancelled: the agent stopped waiting for this call.');
    const connection = config.connectionId ?? config.id;
    for (const g of parsed.groups) {
      this.grants.add(
        { ref: sessionRef, agent, connection, group: g.group },
        { integrationId: id, name, ...(g.count ? { count: g.count } : {}) },
      );
    }
    this.audit(
      id,
      REQUEST_ACCESS,
      agent,
      `approved for the chat: ${parsed.groups.map((g) => (g.count ? `${g.group} (${g.count})` : g.group)).join(', ')}`,
    );
    return {
      content: [
        {
          type: 'text',
          text: `Approved for this chat (at most 1 hour): ${lines.join('; ')}. Sending, replying, forwarding and filters still ask each time; anything outside these groups asks on its own.`,
        },
      ],
    };
  }

  private async ask(req: ApprovalRequest): Promise<{ choice: string | null; refusal: Refusal }> {
    // A refusal the approver doesn't explain is the user's "no" (e.g. the terminal approver).
    let refusal: Refusal = 'denied';
    try {
      const choice = await this.approver.decide({
        ...req,
        onRefusal: (why) => {
          refusal = why;
        },
      });
      // Only a choice that was offered counts.
      return { choice: choice && req.choices.some((c) => c.value === choice) ? choice : null, refusal };
    } catch (err) {
      this.opts.log?.('warn', `approval for ${req.integrationId} failed: ${(err as Error).message}`);
      return { choice: null, refusal: 'unavailable' };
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
    const a = this.accountView(id);
    const name = a ? composeName(a.providerName, a.label) : config.name;
    // A call the gateway let run (a read) that the server asks about anyway: this chat's approval for
    // the group answers "once" (never "always").
    const key = call ? this.grantKey(config, call.tool, sensitive, call.agent, call.sessionRef) : null;
    const once = onceChoice(choices);
    if (key && once && this.grants.use(key)) {
      this.audit(id, call?.tool ?? '?', '-', `server prompt: ${once.value} (chat approval "${key.group}")`);
      return { action: 'accept', content: { [form.field]: once.value } };
    }
    const { choice } = await this.ask({
      kind: 'server',
      integrationId: id,
      integrationName: name,
      ...(key && once ? { grant: this.grantOffer(key, id, name) } : {}),
      ...(a?.connectionId
        ? {
            account: {
              connectionId: a.connectionId,
              label: a.label,
              identity: a.identity,
              isDefault: a.isDefault,
              providerConnections: Math.max(1, a.providerConnections),
            },
          }
        : {}),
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
        ? new GoogleTokenSource(this.opts.vault, config.id, this.opts.fetch, Date.now, this.opts.googleBroker)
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
      onStatus: () => this.onChanged?.(),
      onAuthChallenge: (c) => this.onAuthChallenge?.(config.id, c),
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

/** request_access arguments, checked: 1–4 known groups, each once; trash needs a count (1–500). */
export function parseAccess(
  args: Record<string, unknown>,
): { groups: Array<{ group: GrantGroup; count?: number }>; reason: string } | { error: string } {
  const raw = args['groups'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > GRANT_GROUPS.length)
    return { error: `"groups" must list 1 to ${GRANT_GROUPS.length} of: ${GRANT_GROUPS.join(', ')}.` };
  const groups: Array<{ group: GrantGroup; count?: number }> = [];
  for (const item of raw) {
    const g = item && typeof item === 'object' ? (item as { group?: unknown; count?: unknown }) : {};
    if (typeof g.group !== 'string' || !(GRANT_GROUPS as readonly string[]).includes(g.group))
      return {
        error: `Unknown group ${JSON.stringify(g.group ?? null)}. Use: ${GRANT_GROUPS.join(', ')}. Sending, replying and forwarding can't be approved for a chat.`,
      };
    const group = g.group as GrantGroup;
    if (groups.some((x) => x.group === group)) return { error: `"${group}" is listed twice.` };
    if (isCounted(group)) {
      if (
        typeof g.count !== 'number' ||
        !Number.isInteger(g.count) ||
        g.count < 1 ||
        g.count > MAX_TRASH_COUNT
      )
        return { error: `"trash" needs "count": how many items at most (1 to ${MAX_TRASH_COUNT}).` };
      groups.push({ group, count: g.count });
    } else groups.push({ group });
  }
  const reason =
    typeof args['reason'] === 'string' ? args['reason'].replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return { groups, reason };
}

/** What a connection's token source is made from: the sign-in kind and its OAuth server. */
function signInShape(c: IntegrationConfig): string {
  return JSON.stringify([c.auth.kind, c.oauth ?? null]);
}
