import { connectorFor } from '@pocket-agent/core';
import {
  createEvent,
  INTEGRATIONS_FEATURE,
  INTEGRATIONS_V2_FEATURE,
  CHAT_GRANTS_FEATURE,
  CONNECT_REQUESTS_FEATURE,
  REPLY_DRAFTS_FEATURE,
  managedGoogleSupported,
  type Platform,
} from '@pocket-agent/protocol';
import path from 'node:path';
import { ApprovalBroker, type RemoteDecision } from './approvals.js';
import { Handover } from './sessions/handover.js';
import { readGuardianConfig } from './guardian/config.js';
import { removeGuardian } from './guardian/install.js';
import { defaultAgentHome } from './paths.js';
import { guardianKeyRegistered, guardianPublicKeyFile, registerGuardianKey } from './guardian/identity.js';
import { readIntent } from './intent.js';
import { CommandRouter, type FullAck } from './command-router.js';
import { runInstaller, type InstallResult } from './installers.js';
import { isHelperSession } from './providers/claude-code/helper-sessions.js';
import { folderRoots } from './folder-access.js';
import { createFolder, listFolders } from './folders.js';
import { IngestServer } from './ingest-server.js';
import { McpGateway } from './integrations/gateway.js';
import type { IntegrationStore } from './integrations/store.js';
import type { Vault } from './integrations/vault.js';
import { githubAccount, oidcAccount } from './integrations/account-verify.js';
import { providerFor, type Accounts } from './integrations/accounts.js';
import { openIntegrations } from './integrations/open.js';
import { createGoogleBroker } from './integrations/google-broker.js';
import { ConnectRequests } from './integrations/connect-requests.js';
import { AgentIntegrations, type BridgeLauncher } from './integrations/agent-servers.js';
import { PhoneApprover, SessionRefs } from './integrations/phone-approver.js';
import { ChatGrants } from './integrations/chat-grants.js';
import { PhoneSignIns } from './integrations/google-oauth.js';
import { IconStore, IconTracker } from './integrations/icon-fetch.js';
import { guardedFetch } from './integrations/net-guard.js';
import { CodeSignIns, DeviceSignIns } from './integrations/oauth-flows.js';
import { ensurePcKey } from './integrations/pc-key.js';
import { IntegrationRemote } from './integrations/remote.js';
import { buildSnapshot } from './integrations/snapshot.js';
import { AgentLink, type LinkEvents } from './link.js';
import { Outbox } from './outbox.js';
import { loadPolicy, type Policy } from './policy.js';
import { ClaudeDiscovery } from './providers/claude-code/discovery.js';
import { HookedSessions, hooksProven } from './providers/claude-code/hooked-sessions.js';
import { codexHome, CodexWatcher } from './providers/codex/watch.js';
import { ClaudeHookHandler } from './providers/claude-code/hooks.js';
import {
  claudeConfigDir,
  defaultSettingsPath,
  hooksStatus,
  installedCommand,
  installHooks,
} from './providers/claude-code/install.js';
import { ObservedInstructions } from './providers/claude-code/instructions.js';
import { ManagedSessions, type QueryFn } from './providers/claude-code/managed.js';
import { IdleWake } from './providers/claude-code/wake.js';
import { listModels } from './providers/claude-code/models.js';
import { AttachmentClient, safeFileName } from './attachments.js';
import { readSubagents } from './providers/claude-code/subagents.js';
import type { AgentAccount, ClaudeUsage, ModelOption, OtherAgent, ProviderId } from '@pocket-agent/protocol';
import { detectCodex } from './providers/codex/detect.js';
import { detectAntigravity } from './providers/antigravity/detect.js';
import { AntigravitySessions, spawnAcp } from './providers/antigravity/sessions.js';
import { detectOpencode } from './providers/opencode/detect.js';
import { OPENCODE_PROFILE, OpencodeSessions, spawnOpencodeAcp } from './providers/opencode/sessions.js';
import {
  COPILOT_PROFILE,
  CopilotSessions,
  detectCopilot,
  spawnCopilotAcp,
} from './providers/copilot/copilot.js';
import { CURSOR_PROFILE, CursorSessions, detectCursor, spawnCursorAcp } from './providers/cursor/cursor.js';
import {
  antigravityConversations,
  AntigravityWatcher,
  listAntigravitySessions,
} from './providers/antigravity/watch.js';
import { appServerSpec, findCodex, spawnAppServer, type Transport } from './providers/codex/rpc.js';
import {
  connectHost,
  existingHost,
  listHosts,
  liveAckers,
  answeredApprovals,
  probeHost,
  stopHost,
  type HostConnection,
  type HostLauncher,
} from './session-host/client.js';
import { durableId, parseLineKey } from './session-host/acks.js';
import { HOST_PROTOCOL, pidAlive, removeHostInfo, removeStaleEnvFiles, type HostInfo, type HostSpec } from './session-host/protocol.js';
import { claudeHostName, GAP_NOTE } from './providers/claude-code/managed.js';

/** The Codex app-server's host (one per protocol version, so an older one never blocks a newer runtime). */
const CODEX_HOST = `codex-p${HOST_PROTOCOL}`;
import { CodexSessions } from './providers/codex/sessions.js';
import { readUsage } from './providers/claude-code/usage.js';
import { readClaudeAccount } from './providers/claude-code/account.js';
import os from 'node:os';
import { existsSync, watch as watch_, type FSWatcher } from 'node:fs';
import { SessionRegistry, type SessionEventOut } from './sessions/registry.js';
import { claudeBackgroundFile, claudeBackgroundTask, findClaudeTaskFile, Shells } from './shells.js';
import { TerminalLauncher } from './terminal-launcher.js';
import { deviceAuthHeader, WORKFLOWS_FEATURE } from '@pocket-agent/protocol';
import { allowedFolder } from './folder-access.js';
import type { WorkflowsFeature } from './scheduler/feature.js';
import { createWorkflows, UNVERIFIED_AGENTS } from './scheduler/wiring.js';
import { InflightCommands } from './inflight-commands.js';
import { ExecutingCommands, SeenCommands } from './command-journal.js';
import { ApprovalJournal, ApprovalAsks } from './approval-journal.js';
import { RemoteDecisions } from './remote-decisions.js';
import { WorkflowChatTools } from './scheduler/chat-tools.js';
import { claudeWorkflowAdapter } from './scheduler/adapters/claude.js';

export interface ServiceOptions {
  home: string;
  apiUrl: string;
  deviceId: string;
  secret: string;
  agentVersion: string;
  platform: Platform;
  query: QueryFn;
  log: LinkEvents['log'] extends [infer L, infer M] ? (level: L, msg: M) => void : never;
  /** Overrides for tests. */
  claudeDir?: string;
  discoveryIntervalMs?: number;
  /** How often claimed chats are tried again and lost ones announced again (tests shorten it). */
  reconcileMs?: number;
  heartbeatMs?: number;
  /** Read Claude Code's model list after start (default true; tests turn it off). */
  loadModels?: boolean;
  /** How Codex's app-server is started (tests pass a fake). */
  codex?: () => Transport;
  /** Codex's home (default: CODEX_HOME or ~/.codex). */
  codexDir?: string;
  /** `agy acp` stand-in (tests). */
  acp?: () => Transport;
  /** false: don't look for Antigravity CLI (tests). */
  antigravity?: false;
  /** How agents start the MCP bridge (null/absent: integrations are not offered to chats). */
  mcpBridge?: BridgeLauncher | null;
  /** `opencode acp` stand-in (tests); false: don't look for OpenCode. */
  opencode?: (() => Transport) | false;
  /** `copilot --acp` stand-in (tests); false: don't look for Copilot CLI. */
  copilot?: (() => Transport) | false;
  /** `agent acp` (Cursor) stand-in (tests); false: don't look for Cursor CLI. */
  cursor?: (() => Transport) | false;
  /** Runs an agent's installer (tests pass a fake). */
  installer?: (provider: ProviderId) => Promise<InstallResult>;
  /** `pocket-agent stop` / the supervisor asked for a clean shutdown (the CLI stops and exits). */
  onShutdownRequest?: (opts: { keepChats: boolean }) => void;
  /** Reads the device secret again (after the server rejected the one in memory). */
  reloadSecret?: () => Promise<string | null>;
  /**
   * Session hosts (Phase 4a): Codex's app-server runs in a host process outside the runtime, so
   * its chats keep running across runtime restarts. Absent: the app-server is a child, as before.
   */
  sessionHosts?: {
    launch: HostLauncher;
    codexSpec?: HostSpec;
    /** Tests: replaces parts of the command Claude Code is started with. */
    claudeSpec?: (spec: HostSpec) => Partial<HostSpec>;
    /** Tests: wraps finding a running host (a host that does not answer at first). */
    existing?: (name: string, real: () => Promise<HostConnection | null>) => Promise<HostConnection | null>;
    /** Tests: runs before the chats are picked up (a runtime that starts very slowly). */
    beforeReattach?: () => Promise<void>;
  } | null;
}

/** Ack statuses after which a command no longer runs. */
const FINAL = new Set(['Completed', 'Failed', 'Expired', 'Cancelled']);
const INTERRUPTED_NOTE =
  'Pocket Agent restarted while this was running, so it stopped part-way. It was not run again: check what it did, then send a message to continue.';

/**
 * The running Local Agent: backend link + reliable outbox + session registry + Claude Code
 * integration (hooks, discovery, managed sessions) + remote commands + the local endpoint.
 */
/** How long a sign-in file must be quiet before the agent is re-checked. */
const SIGN_IN_SETTLE_MS = 3_000;

export class AgentService {
  readonly outbox = new Outbox<SessionEventOut>();
  /** Scheduled workflows (docs/workflow-scheduler-plan.md). */
  readonly workflows: WorkflowsFeature;
  readonly registry: SessionRegistry;
  readonly managed: ManagedSessions;
  /** Chats with Codex run from the app. */
  readonly codex: CodexSessions;
  readonly antigravity: AntigravitySessions;
  readonly opencode: OpencodeSessions;
  readonly copilot: CopilotSessions;
  readonly cursor: CursorSessions;
  readonly observed: ObservedInstructions;
  readonly wake: IdleWake;
  readonly link: AgentLink;
  readonly ingest: IngestServer;
  /** Live shells the phone can watch (see shells.ts). */
  readonly shells: Shells;
  /** MCP integrations on this PC, used by agents through the stdio bridge. */
  readonly integrations: McpGateway;
  private readonly integrationRemote: IntegrationRemote;
  private readonly integrationSnapshot: { store: IntegrationStore; vault: Vault };
  private integrationsOnServer = false;
  /** The server announced Milestone 6 support (icon uploads, generic sign-in). */
  private integrationsV2 = false;
  /** The server stores a chat's chat approvals (agent.grants.updated). */
  private chatGrantsOnServer = false;
  /** The server relays connector requests (connecting from a chat): chats get `pocket_agent`. */
  private connectOnServer = false;
  private connectRequests!: ConnectRequests;
  /** The server relays reply drafts (an older one would reject them as unknown frames). */
  private draftsOnServer = false;
  /** Chats' bridge references (their chat approvals are keyed by them). */
  private chatRefs: SessionRefs | null = null;
  private readonly deviceSignIns: DeviceSignIns;
  private readonly iconTracker: IconTracker;
  private lastSnapshot = '';
  private snapshotTimer: NodeJS.Timeout | null = null;
  /** Connection states change without a request: the mirror is checked every minute. */
  private snapshotPoll: NodeJS.Timeout | null = setInterval(() => this.scheduleSnapshot(0), 60_000).unref();
  /** Milestone 7: removes unfinished account setups older than 24 hours and re-verifies restored accounts. */
  private accountsTimer: NodeJS.Timeout | null = null;
  private accounts!: Accounts;
  private readonly hooks: ClaudeHookHandler;
  private readonly discovery: ClaudeDiscovery;
  /** Codex chats the user runs in the terminal or VS Code, followed from Codex's session files. */
  private readonly codexWatch: CodexWatcher;
  /** Antigravity chats the user runs in the terminal, by status only. */
  private readonly antigravityWatch: AntigravityWatcher;
  private readonly router: CommandRouter;
  private hooksInstalled = false;
  private policy: Policy = {
    projects: [],
    folderAccess: 'allowed',
    observedInstructions: false,
    shareAttachments: false,
    remoteApproval: false,
  };
  /** Where browsing starts when every folder is allowed (home + drives), read at start and reload. */
  private folderRoots: Array<{ name: string; path: string }> = [];
  /** Set from the dashboard (config.update), on by default. Only matters for sessions the user started. */
  private awayMode = true;
  private inflight!: InflightCommands;
  private replayedInflight = false;
  /** Commands an agent was running, kept on disk to report them interrupted after a restart. */
  private readonly executing: ExecutingCommands;
  /** Command ids earlier runs took (persisted): nothing runs twice across restarts. */
  private readonly seenCommands: SeenCommands;
  /** Ids from the last run handled again on purpose (undelivered messages, interrupted turns). */
  private readonly leftoverIds = new Set<string>();
  /** Shutting down: turns and queued messages are kept for the next run, not reported failed. */
  private stopping = false;
  /** Final command acks waiting for the server (event id → command): then off the running list. */
  private readonly finalAcks = new Map<string, string>();
  /** Decisions from the phone: each settled once per approval (remote-decisions.ts). */
  private readonly decisions: RemoteDecisions;
  /** Models Claude Code offers on this PC (read once after start). */
  private models: ModelOption[] = [];
  readonly approvals = new ApprovalBroker();
  /** The chats this PC agent runs, kept on disk so a restart doesn't end them. */
  private readonly handover: Handover;
  private expiryTimer: NodeJS.Timeout | null = null;
  private usageTimer: NodeJS.Timeout | null = null;
  private sessionsTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  /** Claude plan usage of the account on this PC (null = not available). */
  private usage: ClaudeUsage | null = null;
  /** Other coding agents found on this PC (Codex), re-checked every few minutes. */
  private agents: OtherAgent[] = [];
  /** Installs running now, by agent: asking again joins the one running. */
  private readonly installing = new Map<ProviderId, Promise<InstallResult>>();
  /** The account Claude Code is signed in with on this PC (null: not known). */
  private claudeAccount: AgentAccount | null = null;
  /** Watches on Codex's and Claude's sign-in files, so a new sign-in reaches the app in seconds. */
  private signInWatchers: FSWatcher[] = [];
  private signInTimers = new Map<string, NodeJS.Timeout>();
  private agentsTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: ServiceOptions) {
    this.handover = new Handover(path.join(opts.home, 'managed-chats.json'));
    this.registry = new SessionRegistry(
      (e) => this.enqueue(e),
      // Reply drafts: sent now or never (not queued), and only to a server that relays them.
      (e) => {
        if (this.draftsOnServer) this.link.send(e);
      },
    );
    // Command status reports travel through the same reliable outbox as session events.
    // Chat messages received but not yet handed to the agent, kept on disk across restarts (inflight-commands.ts).
    const inflight = new InflightCommands(opts.home);
    this.inflight = inflight;
    const executing = new ExecutingCommands(opts.home);
    this.executing = executing;
    this.seenCommands = new SeenCommands(opts.home);
    this.decisions = new RemoteDecisions(
      this.approvals,
      new ApprovalJournal(opts.home),
      (approvalId, result) => {
        const event = createEvent('approval.decision.ack', { approvalId, result });
        this.enqueue(event);
        return event.eventId;
      },
      !!opts.sessionHosts,
      (m) => opts.log('info', m),
    );
    for (const id of inflight.ids()) this.leftoverIds.add(id);
    const ack: FullAck = (commandId, status, extra = {}) => {
      const error = (extra as { error?: unknown }).error;
      if (this.stopping && status === 'Failed' && typeof error === 'string' && error.startsWith('session_')) {
        // The agent is shutting down (restart, update, stop), not the chat: a queued message stays
        // in inflight-commands.json for the next run, a running turn stays in the executing list
        // and is reported interrupted by the next run. Neither is reported failed now.
        return;
      }
      if (status === 'Executing') {
        const ext = (extra as { externalSessionId?: unknown }).externalSessionId;
        executing.start(commandId, typeof ext === 'string' ? ext : inflight.sessionOf(commandId));
      }
      inflight.settle(commandId, status);
      let event = createEvent('command.ack', { commandId, status, ...extra });
      // Made while handling a session host's line (a turn's end): a durable id tied to that line, so
      // the line stays unacknowledged (and is handled again after a restart) until the server has it.
      const key = this.registry.currentKey;
      if (key) {
        event = { ...event, eventId: durableId(`${key}/ack/${commandId}/${status}`) };
        this.registry.onKeyedEvent?.(key, event.eventId);
      }
      if (FINAL.has(status)) {
        // Off the running list once the server has the outcome (not before: a runtime that dies
        // first must still know, after its restart, which command that chat was running).
        if (this.opts.sessionHosts) this.finalAcks.set(event.eventId, commandId);
        else executing.finish(commandId);
      }
      this.enqueue(event);
    };
    this.managed = new ManagedSessions(this.registry, opts.query, opts.log, ack, Date.now, {
      broker: this.approvals,
      enabled: () => this.policy.remoteApproval,
      detaching: () => this.managed.isDetaching,
      ...(opts.sessionHosts ? { asks: new ApprovalAsks(opts.home) } : {}),
    });
    this.managed.filesRoot = path.join(opts.home, 'attachments');
    const hostsOn = opts.sessionHosts ?? null;
    const hosted = hostsOn && !opts.codex ? hostsOn : null;
    // Events made from a host's lines get durable ids; lines are acknowledged once the server has
    // stored those events (session-host/acks.ts).
    this.registry.onKeyedEvent = (key, eventId) => {
      const k = parseLineKey(key);
      if (k) liveAckers.get(k.prefix)?.eventMade(k.seq, eventId);
    };
    // A host line is acknowledged only once handled (lines are handled in order), and never when
    // one of its events could not be sent: the next runtime gets it again (incident 27 Dec 2026).
    this.registry.onKeyHandled = (key) => {
      const k = parseLineKey(key);
      if (k) liveAckers.get(k.prefix)?.handled(k.seq);
    };
    this.registry.onDroppedKeyed = (key, eventType) => {
      const k = parseLineKey(key);
      if (!k) return;
      liveAckers.get(k.prefix)?.hold(k.seq);
      opts.log('error', `${eventType} from ${k.prefix} line ${k.seq} could not be sent: kept by its host`);
    };
    this.registry.onWarn = (msg) => opts.log('warn', msg);
    // A chat any runtime of this PC runs (or is picking up) is never ended by an observer.
    this.registry.isOwned = (id) =>
      this.managed.isOwned(id) ||
      [this.codex, this.antigravity, this.opencode, this.copilot].some((r) => r?.isManaged(id) ?? false);
    if (hostsOn) {
      this.managed.hosts = {
        connect: async (name, spec, env) => {
          const c = await connectHost({
            home: opts.home,
            name,
            spec: hostsOn.claudeSpec ? { ...spec, ...hostsOn.claudeSpec(spec) } : spec,
            version: opts.agentVersion,
            launch: hostsOn.launch,
            env,
          });
          return c;
        },
        existing: (name) =>
          hostsOn.existing
            ? hostsOn.existing(name, () => existingHost(opts.home, name))
            : existingHost(opts.home, name),
        list: () => listHosts(opts.home),
        stateFile: path.join(opts.home, 'claude-chats.json'),
      };
    }
    this.codex = new CodexSessions(
      this.registry,
      hosted
        ? () =>
            connectHost({
              home: opts.home,
              name: CODEX_HOST,
              spec: {
                ...(hosted.codexSpec ?? appServerSpec()),
                meta: { provider: 'codex' },
              },
              version: opts.agentVersion,
              launch: hosted.launch,
            }).then((c) => {
              c.transport.scope = (key, run) => this.registry.withEventKey(key, run);
              c.transport.onGap((from, to) => {
                for (const s of this.registry.live())
                  if (s.provider === 'codex' && s.mode === 'managed')
                    this.registry.withEventKey(`gap:${s.externalSessionId}:${from}-${to}`, () =>
                      this.registry.event(s.externalSessionId, 'agent.error', { message: GAP_NOTE }),
                    );
              });
              return c.transport;
            })
        : (opts.codex ?? spawnAppServer),
      opts.agentVersion,
      opts.log,
      ack,
      Date.now,
      { broker: this.approvals, enabled: () => this.policy.remoteApproval },
    );
    if (hosted) this.codex.stateFile = path.join(opts.home, 'codex-chats.json');
    this.antigravity = new AntigravitySessions(
      this.registry,
      opts.acp ?? spawnAcp,
      opts.agentVersion,
      opts.log,
      ack,
      Date.now,
      { broker: this.approvals, enabled: () => this.policy.remoteApproval },
    );
    this.opencode = new OpencodeSessions(
      this.registry,
      typeof opts.opencode === 'function' ? opts.opencode : spawnOpencodeAcp,
      opts.agentVersion,
      opts.log,
      ack,
      Date.now,
      { broker: this.approvals, enabled: () => this.policy.remoteApproval },
      OPENCODE_PROFILE,
    );
    this.copilot = new CopilotSessions(
      this.registry,
      typeof opts.copilot === 'function' ? opts.copilot : spawnCopilotAcp,
      opts.agentVersion,
      opts.log,
      ack,
      Date.now,
      { broker: this.approvals, enabled: () => this.policy.remoteApproval },
      COPILOT_PROFILE,
    );
    this.cursor = new CursorSessions(
      this.registry,
      typeof opts.cursor === 'function' ? opts.cursor : spawnCursorAcp,
      opts.agentVersion,
      opts.log,
      ack,
      Date.now,
      { broker: this.approvals, enabled: () => this.policy.remoteApproval },
      CURSOR_PROFILE,
    );
    this.observed = new ObservedInstructions(this.registry, ack);
    this.wake = new IdleWake(this.registry, opts.query, ack, opts.log, Date.now, {
      broker: this.approvals,
      enabled: () => this.policy.remoteApproval,
    });
    this.wake.filesRoot = this.managed.filesRoot;
    const attachments = new AttachmentClient({
      apiUrl: opts.apiUrl,
      deviceId: opts.deviceId,
      secret: opts.secret,
      home: opts.home,
    });
    const hooked = new HookedSessions(opts.home);
    this.hooks = new ClaudeHookHandler(this.registry, this.managed.isManaged, {
      shareFilesAllowed: () => this.policy.shareAttachments,
      shareFiles: async (files) => {
        const refs = [];
        for (const [i, f] of files.entries()) {
          try {
            refs.push(await attachments.upload(f, safeFileName(`attachment-${i + 1}`, f.mime)));
          } catch (err) {
            opts.log('warn', `could not share an attached file: ${(err as Error).message}`);
          }
        }
        return refs;
      },
      instructions: this.observed,
      instructionsAllowed: () => this.policy.observedInstructions,
      // Idle sessions are woken whenever phone messages are allowed (no separate switch).
      wakeIdleAllowed: () => this.policy.observedInstructions,
      wake: this.wake,
      approvals: this.approvals,
      remoteApprovalAllowed: () => this.policy.remoteApproval,
      holdForRemote: () => this.policy.remoteApproval && this.awayMode,
      hooked,
    });
    // A woken turn was reported from the SDK stream; the transcript reader skips over it.
    this.wake.onTurnEnd = (id) => this.hooks.transcripts.skipToEnd(id);
    const claudeDir = opts.claudeDir ?? claudeConfigDir();
    this.codexWatch = new CodexWatcher(this.registry, {
      dir: path.join(opts.codexDir ?? codexHome(), 'sessions'),
      isManaged: (id) => this.codex.isManaged(id) || this.handover.isOurs(id),
    });
    this.antigravityWatch = new AntigravityWatcher(this.registry, {
      dir: antigravityConversations(),
      isOurs: (id) => this.antigravity.isOurs(id) || this.handover.isOurs(id),
      list: () => listAntigravitySessions(opts.acp ?? spawnAcp),
    });
    this.discovery = new ClaudeDiscovery(path.join(claudeDir, 'sessions'), this.registry, {
      // Neither the app's own sessions nor the agent's short helper sessions are "discovered".
      // Chats being picked up after a restart (claimed) count too: a slow pick-up never lets the
      // scan take a hosted chat for an editor session (incident 27 Dec 2026).
      isManaged: (id) => this.managed.isOwned(id) || isHelperSession(id),
      hooksInstalled: () => this.hooksInstalled,
      // After a restart: a session whose current process ran our hooks gets them back at once.
      restoreHooked: async (d, status) => {
        const proven = await hooksProven(d, { hooked, claudeDir, home: opts.home });
        if (!proven) return false;
        this.hooks.restore(d.sessionId, d.cwd, status, d.pid, proven.transcript ?? undefined);
        opts.log('info', `session ${d.sessionId}: its hooks were running before the restart; reconnected`);
        return true;
      },
      ...(opts.discoveryIntervalMs ? { intervalMs: opts.discoveryIntervalMs } : {}),
    });
    this.router = new CommandRouter({
      handover: this.handover,
      registry: this.registry,
      managed: this.managed,
      observed: this.observed,
      wake: this.wake,
      wantMode: (sessionId, mode) => this.hooks.wantMode(sessionId, mode),
      models: () => this.models,
      // Codex runs only where it is installed and signed in (else: provider_not_available).
      others: {
        codex: this.codex,
        antigravity: this.antigravity,
        opencode: this.opencode,
        copilot: this.copilot,
        cursor: this.cursor,
      },
      attachments,
      policy: () => this.policy,
      ack,
      log: opts.log,
      takenBefore: (id) =>
        this.leftoverIds.has(id) ? 'leftover' : this.seenCommands.takenBefore(id) ? 'seen' : null,
      remember: (id) => this.seenCommands.add(id),
      install: (provider) => this.installAgent(provider),
      revokeGrants: (sessionId, grantId) => {
        const refs = this.chatRefs?.refsOf(sessionId) ?? [];
        return this.integrations.grants.revokeWhere(
          (g) => refs.includes(g.ref) && (grantId === undefined || g.id === grantId),
        );
      },
    });
    this.link = new AgentLink({
      apiUrl: opts.apiUrl,
      deviceId: opts.deviceId,
      secret: opts.secret,
      agentVersion: opts.agentVersion,
      platform: opts.platform,
      activeSessions: () => this.registry.live().length,
      ...(opts.heartbeatMs ? { heartbeatMs: opts.heartbeatMs } : {}),
      ...(opts.reloadSecret ? { reloadSecret: opts.reloadSecret } : {}),
    });
    // Managed refresh tokens need OS-level secure storage: without it there is no broker (managed is refused).
    const googleBroker = managedGoogleSupported(opts.platform)
      ? createGoogleBroker(opts.apiUrl, opts.deviceId, opts.secret)
      : undefined;
    const opened = openIntegrations(opts.home, { log: opts.log, googleBroker });
    const integrationStore = opened.store;
    const integrationVault = opened.vault;
    this.accounts = opened.accounts;
    const refs = new SessionRefs();
    const terminals = new TerminalLauncher(refs, (owner) => this.registry.ownsShell(owner));
    this.chatRefs = refs;
    this.integrations = new McpGateway({
      googleBroker,
      store: integrationStore,
      vault: integrationVault,
      log: opts.log,
      // Chat approvals: progress and end lines go to the chat the approval belongs to.
      grants: new ChatGrants({
        log: opts.log,
        report: (ref, agent, text) => {
          const sessionId = refs.resolve(ref, agent);
          if (sessionId) this.registry.event(sessionId, 'agent.output', { role: 'system', text });
        },
        // The phone's "Approved in this chat" row (G2); only servers that store it get it.
        onChange: (ref, agent, grants) => {
          const sessionId = refs.resolve(ref, agent);
          if (!sessionId || !this.chatGrantsOnServer) return;
          this.registry.event(sessionId, 'agent.grants.updated', {
            grants: grants.slice(0, 20).map((g) => ({
              id: g.id,
              integration: g.integrationId.slice(0, 64),
              name: g.name.slice(0, 80),
              group: g.group.slice(0, 140),
              used: g.used,
              ...(g.remaining !== undefined ? { remaining: g.remaining } : {}),
              expiresAt: new Date(g.expiresAt).toISOString(),
            })),
          });
        },
      }),
      version: opts.agentVersion,
      // Expired setups are removed and older files migrated before anything is loaded (Milestone 7).
      accounts: opened.accounts,
      // Connections check themselves (after a sign-in, at start-up, after a drop): no Test needed.
      autoConnect: true,
      toolCacheFile: path.join(opts.home, 'mcp-tools-cache.json'),
    });
    // Managing integrations from the app (Milestone 4): requests are checked and applied here.
    this.integrationSnapshot = { store: integrationStore, vault: integrationVault };
    const netFetch = guardedFetch();
    this.deviceSignIns = new DeviceSignIns({
      vault: integrationVault,
      fetch: netFetch,
      onSignedIn: (id) => {
        void integrationStore
          .transact(() => undefined)
          .then(() => this.integrations.reconnect(id))
          .catch(() => undefined)
          .finally(() => this.scheduleSnapshot(0));
      },
      onEnded: () => this.scheduleSnapshot(0),
      // Milestone 7: the signed-in account is checked before its tokens are stored.
      accept: async (id, tokens) => {
        const config = await integrationStore.require(id);
        await this.accounts.accept(
          config,
          providerFor(config) === 'github'
            ? await githubAccount(netFetch, tokens.accessToken)
            : oidcAccount(undefined, config.oauth?.issuer ?? '', tokens.clientId),
        );
      },
      log: opts.log,
    });
    this.iconTracker = new IconTracker(
      IconStore.inHome(opts.home),
      () => netFetch,
      () => this.scheduleSnapshot(),
      (p) => Boolean(connectorFor({ template: p.template, url: p.url })?.icon),
    );
    this.integrationRemote = new IntegrationRemote({
      googleBroker,
      emailApprovalsEnabled: () => this.policy.remoteApproval,
      home: opts.home,
      store: integrationStore,
      vault: integrationVault,
      gateway: this.integrations,
      signIns: new PhoneSignIns(),
      deviceId: opts.deviceId,
      callbackUrl: new URL('/integrations/google/callback', opts.apiUrl).toString(),
      oauthCallbackUrl: new URL('/integrations/oauth/callback', opts.apiUrl).toString(),
      devices: this.deviceSignIns,
      codes: new CodeSignIns(integrationVault, netFetch),
      mirrorExtras: this.mirrorExtras(),
      onChanged: () => this.scheduleSnapshot(),
      log: opts.log,
      accounts: opened.accounts,
    });
    // M8.3: a challenge on any request re-checks how the server signs in (rate-limited, sticky).
    this.integrations.onAuthChallenge = (id, c) => void this.integrationRemote.onAuthChallenge(id, c);
    this.integrations.onChanged = () => this.scheduleSnapshot();
    // Integration approvals go to the phone through the same path as every other approval.
    this.integrations.approver = new PhoneApprover({
      refs,
      broker: this.approvals,
      event: (id, type, payload) => this.registry.event(id, type, payload),
      remoteEnabled: () => this.policy.remoteApproval,
      log: opts.log,
    });
    this.connectRequests = new ConnectRequests({
      refs,
      event: (id, type, payload) => this.registry.event(id, type, payload),
      supported: () => this.connectOnServer,
      bridge: (id, agent, msg, signal, ref) => this.integrations.handleBridge(id, agent, msg, signal, ref),
      usable: (agent) => this.integrations.forAgent(agent).map((c) => ({ id: c.id, name: c.name })),
      // Agents that take a new connection by reloading the chat before its next message (P3).
      reload: (agent, sessionId) =>
        agent === 'codex'
          ? this.codex.reloadServers(sessionId)
          : agent === 'cursor'
            ? this.cursor.reloadServers(sessionId)
            : agent === 'copilot'
              ? this.copilot.reloadServers(sessionId)
              : false,
      log: opts.log,
    });
    const chatServers = new AgentIntegrations(
      this.integrations,
      refs,
      opts.mcpBridge ?? null,
      opts.home,
      () => this.connectOnServer,
    );
    chatServers.onRelease = (ref) => this.connectRequests.release(ref);
    for (const runtime of [
      this.managed,
      this.wake,
      this.codex,
      this.antigravity,
      this.opencode,
      this.copilot,
      this.cursor,
    ]) {
      runtime.integrations = chatServers;
    }
    for (const runtime of [this.antigravity, this.opencode, this.copilot, this.cursor]) {
      runtime.terminalPreview = (providerId, sessionId, command) =>
        terminals.preview({ providerId, sessionId }, command);
    }
    this.workflows = createWorkflows({
      home: opts.home,
      log: opts.log,
      send: (frame) => this.link.send(frame),
      sendReliable: (frame) => {
        this.outbox.push(frame as unknown as SessionEventOut);
        this.link.send(frame);
      },
      pcPolicy: async () => {
        const p = await loadPolicy(opts.home);
        return { workflowsEnabled: p.workflows === true, remoteApproval: p.remoteApproval };
      },
      allowedPath: async (p) => !!(await allowedFolder(await loadPolicy(opts.home), p)),
      gateway: this.integrations,
      bridge: opts.mcpBridge ?? null,
      agentVersion: opts.agentVersion,
      claude: claudeWorkflowAdapter({ query: opts.query, log: opts.log }),
    });
    // Workflows from a chat: create, change and list them on Pocket Agent's own server (approval stays in the app).
    this.connectRequests.extraTools = new WorkflowChatTools({
      store: this.workflows.store,
      allowedPath: async (p) => !!(await allowedFolder(await loadPolicy(opts.home), p)),
      integrationIds: async (agentId) => this.integrations.integrationIds(agentId ?? undefined),
      toolInfo: (id, name) => this.integrations.workflowToolInfo(id, name),
      account: (id) => this.integrations.workflowAccount(id),
      workflowsEnabled: async () => (await loadPolicy(opts.home)).workflows === true,
      // The agent that set a workflow up runs it, with its own sign-in. Agents that can't be limited to the
      // workflow's tools yet keep their workflows, but runs are blocked with the reason (UNVERIFIED_AGENTS).
      readiness: async (agent) => UNVERIFIED_AGENTS[agent as keyof typeof UNVERIFIED_AGENTS] ?? null,
      log: opts.log,
    });
    this.shells = new Shells({
      // Live data: sent straight away, never queued (a lost chunk is asked for again).
      send: (type, payload) => {
        this.link.send(createEvent(type, payload));
      },
      log: opts.log,
      // A quiet background command stays running while its chat is open (see followClaude).
      sessionLive: (sessionId) => this.registry.has(sessionId),
    });
    this.ingest = new IngestServer(opts.home, {
      hook: (p) => this.hooks.handle(p),
      listSessions: () =>
        this.registry.live().map((s) => ({
          externalSessionId: s.externalSessionId,
          mode: s.mode,
          status: s.status,
          projectPath: s.projectPath,
          sources: [...s.sources],
        })),
      startSession: async (b) => ({ externalSessionId: await this.managed.start(b) }),
      stopSession: (id) => this.managed.stop(id),
      reloadPolicy: (focus) => this.reloadPolicy(focus),
      status: () => ({
        connected: this.link.isOpen,
        version: opts.agentVersion,
        authProblem: this.link.authProblem,
        chats: this.chatsStatus(),
      }),
      shutdown: (o) => opts.onShutdownRequest?.(o),
      mcp: (id, agent, message, signal, sessionRef) =>
        this.integrations.handleBridge(id, agent, message, signal, sessionRef),
      terminalBridge: (agent, message, ref) => terminals.message(agent, ref, message),
      connect: {
        message: (agent, ref, msg, signal) => this.connectRequests.message(agent, ref, msg, signal),
        connected: (agent, ref, msg, signal) => this.connectRequests.connected(agent, ref, msg, signal),
        version: (_agent, ref) => this.connectRequests.version(ref),
      },
      reloadIntegrations: async () => {
        await this.integrations.reload();
        this.scheduleSnapshot();
      },
      listIntegrations: () => this.integrations.list(),
      runBridge: (server, token, msg, signal) =>
        this.integrations.runBridge(server, token, msg as Parameters<McpGateway['runBridge']>[2], signal),
      listGrants: () => this.integrations.grants.list(),
      revokeGrants: (id) => this.integrations.grants.revoke(id),
      shells: {
        start: (command, cwd, claim) => {
          if (command)
            return this.shells.start(
              command,
              cwd,
              terminals.ownerForLaunch(claim, command, cwd),
              claim.shell,
            );
          const prepared = terminals.preparedLaunch(claim);
          // The shell the agent named when preparing it, else the one its terminal turned out to be.
          return prepared
            ? this.shells.start(prepared.command, prepared.cwd, prepared.owner, prepared.shell ?? claim.shell)
            : null;
        },
        resolveOwner: (owner) => terminals.resolve(owner),
        list: (owner) => this.shells.list(owner),
        read: (id, from, owner) => this.shells.read(id, from, owner),
        stop: (id, owner) => this.shells.stop(id, owner),
      },
    });

    this.link.on('connected', () => {
      this.flush();
      this.shells.resend();
    });
    // The server says again after every connect whether it supports integrations.
    this.link.on('disconnected', () => {
      this.integrationsOnServer = false;
      this.integrationsV2 = false;
      this.chatGrantsOnServer = false;
      this.connectOnServer = false;
      this.draftsOnServer = false;
      this.workflows.linkDown();
      this.lastSnapshot = '';
    });
    this.link.on('message', (msg) => {
      if (msg.eventType === 'server.features') {
        // Back online after a restart: messages the last run took but never handed over are handled now.
        if (!this.replayedInflight) {
          this.replayedInflight = true;
          const left = this.inflight.takeLeftovers();
          if (left.length)
            opts.log('info', `${left.length} message(s) from before the restart: delivering them now`);
          for (const m of left) {
            this.inflight.add(m);
            void this.router.handle(m, { replay: true });
          }
        }
        this.integrationsOnServer = msg.payload.features.includes(INTEGRATIONS_FEATURE);
        this.integrationsV2 = msg.payload.features.includes(INTEGRATIONS_V2_FEATURE);
        this.chatGrantsOnServer = msg.payload.features.includes(CHAT_GRANTS_FEATURE);
        this.connectOnServer = msg.payload.features.includes(CONNECT_REQUESTS_FEATURE);
        this.draftsOnServer = msg.payload.features.includes(REPLY_DRAFTS_FEATURE);
        this.workflows.setOnServer(msg.payload.features.includes(WORKFLOWS_FEATURE));
        this.iconTracker.resetUploads();
        if (this.integrationsOnServer) {
          void ensurePcKey(this.integrationSnapshot.vault)
            .catch((err: Error) => opts.log('warn', `integration key: ${err.message}`))
            .then(() => this.scheduleSnapshot(0));
        }
      }
      if (msg.eventType === 'integration.request') {
        void this.integrationRemote
          .handle(msg.payload)
          .then((answer) => this.link.send(createEvent('integration.result', answer)));
      }
      if (msg.eventType.startsWith('workflow.')) {
        void this.workflows.handle(msg).catch((err: Error) => opts.log('warn', `workflows: ${err.message}`));
        return;
      }
      if (msg.eventType === 'ack') {
        this.outbox.ack(msg.payload.ackEventId);
        this.decisions.confirmed(msg.payload.ackEventId);
        const finished = this.finalAcks.get(msg.payload.ackEventId);
        if (finished) {
          this.finalAcks.delete(msg.payload.ackEventId);
          this.executing.finish(finished);
        }
        for (const a of liveAckers.values()) if (a.serverAcked(msg.payload.ackEventId)) break;
      }
      if (msg.eventType === 'command.execute') {
        this.inflight.add(msg);
        void this.router.handle(msg);
      }
      if (msg.eventType === 'folder.list') {
        // Answered straight away and never stored: a lost answer is just asked again.
        const { requestId, path: folder } = msg.payload;
        void listFolders(this.policy, folder).then((r) =>
          this.link.send(createEvent('folder.listed', { requestId, ...r })),
        );
      }
      if (msg.eventType === 'folder.create') {
        // Answered straight away and never stored: the app shows the result, or asks again.
        const { requestId, path: folder, name } = msg.payload;
        void createFolder(this.policy, folder, name).then((r) =>
          this.link.send(createEvent('folder.created', { requestId, ...r })),
        );
      }
      if (msg.eventType === 'shell.read') {
        // Answered straight away; the phone asks again for anything lost.
        const { requestId, sessionId, owner, shellId, from, watch } = msg.payload;
        const shells = owner
          ? this.shells.list(owner)
          : sessionId || shellId
            ? []
            : this.shells.list().filter((shell) => shell.owner);
        if (shellId) {
          const out = owner && this.shells.read(shellId, from ?? 0, owner);
          if (!out) {
            this.link.send(createEvent('shell.read.result', { requestId, shells, error: 'shell_not_found' }));
          } else {
            if (watch) this.shells.watch(shellId, owner);
            const { offset, text, next } = out;
            this.link.send(
              createEvent('shell.read.result', { requestId, shells, output: { offset, text, next } }),
            );
          }
        } else this.link.send(createEvent('shell.read.result', { requestId, shells }));
      }
      if (msg.eventType === 'shell.stop') {
        const { requestId, shellId, owner } = msg.payload;
        void (owner ? this.shells.stop(shellId, owner) : Promise.resolve(false))
          .catch(() => false)
          .then((stopped) =>
            this.link.send(
              createEvent('shell.stopped', {
                requestId,
                stopped,
                ...(stopped ? {} : { error: 'not_running' }),
              }),
            ),
          );
      }
      if (msg.eventType === 'command.withdraw') {
        // Take a waiting message back (to edit it in the app), wherever it waits.
        const { requestId, commandId } = msg.payload;
        const withdrawn =
          this.managed.withdraw(commandId) ||
          this.codex.withdraw(commandId) ||
          this.antigravity.withdraw(commandId) ||
          this.opencode.withdraw(commandId) ||
          this.copilot.withdraw(commandId) ||
          this.cursor.withdraw(commandId) ||
          this.observed.withdraw(commandId) ||
          this.wake.withdraw(commandId);
        this.link.send(createEvent('command.withdrawn', { requestId, withdrawn }));
      }
      if (msg.eventType === 'agents.read') {
        // A session's sub-agents and one's transcript, for the app's agent map. Read from disk on
        // each ask, never stored.
        const { requestId, toolUseId } = msg.payload;
        void readSubagents(msg.sessionId ?? '', toolUseId)
          .catch(() => ({ error: 'unreadable' }))
          .then((r) => this.link.send(createEvent('agents.read.result', { requestId, ...r })));
      }
      if (msg.eventType === 'config.update' && msg.payload.awayMode !== this.awayMode) {
        this.awayMode = msg.payload.awayMode;
        opts.log(
          'info',
          `Away mode ${this.awayMode ? 'ON' : 'off'}${this.awayMode && !this.policy.remoteApproval ? ' (has no effect: remote approval is off on this PC)' : ''}`,
        );
      }
      if (msg.eventType === 'connector.answer') {
        // Nothing waiting any more (answered, timed out, the chat ended): the answer is dropped.
        if (!this.connectRequests.answer(msg.payload)) opts.log('info', 'connector answer: nothing waiting');
      }
      if (msg.eventType === 'approval.decision') {
        const p = msg.payload;
        const decision: RemoteDecision =
          p.decision === 'allow'
            ? {
                behavior: 'allow' as const,
                ...(p.answers ? { answers: p.answers } : {}),
                ...(p.remember ? { remember: true } : {}),
              }
            : { behavior: 'deny' as const, message: p.message ?? 'Denied in Pocket Agent' };
        // Once per approval, whatever the number of copies (re-sent after a reconnect, a restart or
        // a bus recovery). With session hosts, a decision may arrive before the chat (picked up
        // after a restart) asks again: it is held a moment for it.
        this.decisions.arrive(
          {
            approvalId: p.approvalId,
            requestId: p.requestId,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            decision,
          },
          this.opts.sessionHosts ? 30_000 : 0,
        );
      }
    });
  }

  /**
   * The chats the last run left behind (it was restarted: an update, a crash) are shown again,
   * waiting for their next message, which continues the same conversation. Announced before the
   * link connects, so the server never sees them gone.
   */
  private restoreChats(): void {
    for (const chat of this.handover.load()) {
      // Picked up already (its agent kept running in a session host): not waiting to be woken,
      // else its next message would try to start it again (session_running, 26 Dec 2026).
      if (this.registry.has(chat.id)) {
        this.handover.take(chat.id);
        continue;
      }
      const capabilities =
        chat.provider === 'codex'
          ? this.codex.capabilities()
          : chat.provider === 'antigravity'
            ? this.antigravity.capabilities()
            : chat.provider === 'opencode'
              ? this.opencode.capabilities()
              : chat.provider === 'copilot'
                ? this.copilot.capabilities()
                : chat.provider === 'cursor'
                  ? this.cursor.capabilities()
                  : this.managed.capabilities();
      this.registry.announce(
        {
          externalSessionId: chat.id,
          provider: chat.provider,
          mode: 'managed',
          projectPath: chat.projectPath,
          status: 'WaitingForInput',
          capabilities,
          metadata: { entrypoint: 'pocket-agent' },
        },
        'managed',
      );
    }
  }

  /**
   * Turns the last run was executing when it went away (crash, restart, update): reported failed
   * as interrupted, with a note in the chat. Never run again: what they did is uncertain.
   */
  /**
   * Orphaned session hosts: ones no chat of this runtime uses. A host of a protocol this runtime
   * doesn't speak, or one nobody can take over, is ended once idle; one whose conversation is
   * active (a turn runs, an approval waits) is left to finish (it ends itself when idle).
   */
    /**
   * Hosted chats as this runtime sees them, for `pocket-agent sessions` and the Guardian's health
   * (their counts disagreed on 27 Dec 2026 without anything saying so): the ones it runs, the ones
   * it is still picking up, and any it runs that the live sessions lack (should be none).
   */
  chatsStatus(): { running: string[]; claimed: string[]; known: string[]; missing: string[] } {
    const running = this.managed.ids();
    const claimed = this.managed.claimedIds();
    const all = [...running, ...claimed];
    return {
      running,
      claimed,
      known: all.filter((id) => this.registry.has(id)),
      missing: running.filter((id) => !this.registry.has(id)),
    };
  }

  /** Picks up chats still claimed, and announces again any running chat the registry lost. */
  private async reconcileChats(): Promise<void> {
    if (this.stopping || this.managed.isDetaching) return;
    const running = this.executing.bySession();
    const r = await this.managed.reconcile(running).catch((err: Error) => {
      this.opts.log('warn', `reconcile: ${err.message}`);
      return { picked: [] as string[], gone: [] as string[] };
    });
    // A chat whose host turned out to be gone: what it was running is reported interrupted (once;
    // never run again).
    for (const id of r.gone) {
      const commandId = running.get(id);
      if (commandId) this.reportInterruptedCommand({ commandId, sessionId: id });
    }
    for (const id of this.managed.ids()) {
      if (!this.registry.has(id)) {
        this.opts.log('warn', `chat ${id} runs here but was missing from the live sessions: announced again`);
        this.managed.reannounce(id);
      }
    }
  }

  private async sweepHosts(inUse: ReadonlySet<string>): Promise<void> {
    for (const info of listHosts(this.opts.home)) {
      if (inUse.has(info.name) || info.name === CODEX_HOST) continue;
      if (this.managed.isClaimed(chatOfHost(info) ?? '')) continue;
      const status = await probeHost(info).catch(() => null);
      if (!status) {
        // Not answering is not gone: on a PC short of memory a live host can miss the probe. Only
        // the record of a host whose process is no more is removed.
        if (!pidAlive(info.pid)) removeHostInfo(this.opts.home, info.name, info.pid);
        else this.opts.log('warn', `session host ${info.name} did not answer: left as it is`);
        continue;
      }
      if (status.busy) {
        this.opts.log('info', `session host ${info.name} is busy without a chat here: left to finish`);
        continue;
      }
      this.opts.log('info', `ending idle orphaned session host ${info.name}`);
      await stopHost(info).catch(() => undefined);
    }
  }

  private reportInterrupted(stillRunning: ReadonlySet<string> = new Set()): void {
    for (const left of this.executing.takeLeftovers()) {
      this.leftoverIds.add(left.commandId);
      if (stillRunning.has(left.commandId)) {
        // Its chat outlived the restart (session host): it finishes and reports itself.
        this.executing.start(left.commandId, left.sessionId);
        continue;
      }
      if (left.sessionId && this.managed.isClaimed(left.sessionId)) {
        // Its chat's host runs but did not answer yet (a PC short of memory): not interrupted. It
        // is picked up shortly and reports itself; reported interrupted only if its host is gone.
        this.executing.start(left.commandId, left.sessionId);
        this.opts.log('info', `command ${left.commandId}: its chat is still being picked up`);
        continue;
      }
      this.reportInterruptedCommand(left);
    }
  }

  /** One command that was running when the agent stopped and whose chat did not survive. */
  private reportInterruptedCommand(left: { commandId: string; sessionId?: string }): void {
    this.executing.finish(left.commandId);
    this.enqueue(
      createEvent('command.ack', {
        commandId: left.commandId,
        status: 'Failed',
        error: 'interrupted_by_restart',
      }),
    );
    if (left.sessionId && this.registry.has(left.sessionId)) {
      this.registry.event(left.sessionId, 'agent.output', { role: 'system', text: INTERRUPTED_NOTE });
    }
    this.opts.log('info', `command ${left.commandId} was running when the agent stopped: reported interrupted`);
  }

  private enqueue(event: SessionEventOut): void {
    // Shutting down: chats this agent runs aren't over (they come back after the restart).
    if (this.stopping && event.eventType === 'agent.session.ended') {
      const id = (event.payload as { externalSessionId?: unknown }).externalSessionId;
      if (typeof id === 'string' && this.handover.isOurs(id)) return;
    }
    this.followBackgroundShell(event);
    this.handover.track(event);
    this.outbox.push(event);
    this.link.send(event);
  }

  /** A Claude Code background command started: follow its output file (a live shell). */
  private followBackgroundShell(event: SessionEventOut): void {
    if (!event.sessionId) return;
    const sessionId = event.sessionId;
    if (event.eventType === 'agent.worker.updated') {
      // Claude's task notification: a background command it started has ended.
      const w = event.payload as { toolUseId?: unknown; status?: unknown; summary?: unknown };
      if (typeof w.toolUseId === 'string' && typeof w.status === 'string' && w.status !== 'running')
        this.shells.taskEnded(
          sessionId,
          w.toolUseId,
          w.status === 'done' ? 'completed' : w.status,
          typeof w.summary === 'string' ? w.summary : null,
        );
      return;
    }
    if (event.eventType === 'agent.session.ended') {
      this.shells.sessionEnded(sessionId);
      return;
    }
    if (event.eventType !== 'agent.tool.completed') return;
    const owner = { providerId: 'claude-code' as const, sessionId };
    if (!this.registry.ownsShell(owner)) return;
    const p = event.payload as { toolUseId?: string; toolName?: string; input?: string; output?: string };
    if (p.toolName !== 'Bash' || typeof p.output !== 'string') return;
    // Managed chats see the file in the result's text; hooks give only the task id.
    const named = claudeBackgroundFile(p.output);
    const task = named ? undefined : claudeBackgroundTask(p.output);
    if (!named && !task) return;
    let command = '';
    try {
      command = String((JSON.parse(p.input ?? '{}') as { command?: unknown }).command ?? '');
    } catch {
      /* input not JSON */
    }
    if (!command) return;
    void (named ? Promise.resolve(named) : findClaudeTaskFile(sessionId, task!)).then((file) => {
      if (!file) return this.opts.log('warn', `background task ${task ?? ''}: output file not found`);
      const session = this.registry.get(sessionId);
      if (!session || !this.registry.ownsShell(owner)) return;
      this.shells.followClaude({
        sessionId,
        command,
        file,
        cwd: session.projectPath,
        ...(typeof p.toolUseId === 'string' && p.toolUseId ? { toolUseId: p.toolUseId } : {}),
      });
    });
  }

  private settingsEvent() {
    return createEvent('device.settings', {
      // Where the phone may start chats: every drive + home (all folders), or the allowed list.
      projects: (this.policy.folderAccess === 'all' ? this.folderRoots : this.policy.projects).slice(0, 50),
      observedInstructions: this.policy.observedInstructions,
      remoteApproval: this.policy.remoteApproval,
      models: this.models,
      usage: this.usage,
      // For the app's health check: is Claude Code linked to this PC.
      health: { hooks: this.hooksInstalled },
      agents: this.agents,
      claudeAccount: this.claudeAccount,
    });
  }

  /** Reads the Claude plan usage and tells the backend when it changed (the app's profile page). */
  private async loadUsage(): Promise<void> {
    const usage = await readUsage(this.opts.query, os.homedir());
    const same =
      JSON.stringify({ ...usage, updatedAt: 0 }) === JSON.stringify({ ...this.usage, updatedAt: 0 });
    this.usage = usage;
    if (!same) this.link.send(this.settingsEvent());
  }

  /** Are Codex and Antigravity here and signed in, with which models; tells the backend when that changed. */
  private async loadAgents(): Promise<void> {
    const [codex, antigravity, opencode, copilot, cursor] = await Promise.all([
      // Only when a Codex program is here at all (a PC without Codex logs nothing).
      this.opts.codex || findCodex()
        ? detectCodex(this.opts.codex ?? spawnAppServer, this.opts.agentVersion, this.opts.log)
        : null,
      this.opts.antigravity === false ? null : detectAntigravity().catch(() => null),
      this.opts.opencode === false ? null : detectOpencode().catch(() => null),
      this.opts.copilot === false ? null : detectCopilot().catch(() => null),
      this.opts.cursor === false ? null : detectCursor().catch(() => null),
    ]);
    const agents = [codex, antigravity, opencode, copilot, cursor].filter((a) => a !== null);
    const claudeAccount = await readClaudeAccount(os.homedir());
    if (
      JSON.stringify(agents) === JSON.stringify(this.agents) &&
      JSON.stringify(claudeAccount) === JSON.stringify(this.claudeAccount)
    )
      return;
    this.agents = agents;
    this.claudeAccount = claudeAccount;
    this.link.send(this.settingsEvent());
  }

  /**
   * Installs a coding agent the app asked for, with its own installer, then looks for it the way
   * the app is told about agents (and tells the app). Done only when it is really found.
   */
  installAgent(provider: ProviderId): Promise<InstallResult> {
    if (this.agents.some((a) => a.provider === provider)) return Promise.resolve({ ok: true });
    const running = this.installing.get(provider);
    if (running) return running;
    const run = (async (): Promise<InstallResult> => {
      this.opts.log('info', `Installing ${provider} (asked from the app)`);
      const r = await (this.opts.installer ?? runInstaller)(provider);
      // Whatever the installer said, look again: it may be there after all, or only partly.
      await this.loadAgents().catch(() => undefined);
      const found = this.agents.some((a) => a.provider === provider);
      if (found) {
        this.opts.log('info', `${provider} installed`);
        return { ok: true };
      }
      this.opts.log('warn', `${provider} install: ${r.ok ? 'installed but not found' : r.error}`);
      return r.ok ? { ok: false, error: 'installed_but_not_found' } : r;
    })().finally(() => this.installing.delete(provider));
    this.installing.set(provider, run);
    return run;
  }

  /**
   * Signing in to Codex or Claude Code (or switching account) on the PC rewrites a file of theirs
   * (~/.codex/auth.json, ~/.claude.json): re-check just that agent a moment after it changes, so
   * the app shows the new account within seconds instead of at the next 5-minute check. Bursts of
   * writes count once; nothing is sent unless the account (or Codex's report) really changed.
   */
  private watchSignIns(): void {
    const home = os.homedir();
    const watch = (dir: string, file: string, key: string, run: () => Promise<void>) => {
      try {
        const w = watch_(dir, { persistent: false }, (_event, name) => {
          if (name !== null && name !== file) return;
          clearTimeout(this.signInTimers.get(key));
          this.signInTimers.set(
            key,
            setTimeout(() => void run().catch(() => undefined), SIGN_IN_SETTLE_MS),
          );
        });
        w.on('error', () => w.close());
        this.signInWatchers.push(w);
      } catch {
        // The folder isn't there (the agent isn't installed): the 5-minute check still covers it.
      }
    };
    watch(home, '.claude.json', 'claude', () => this.refreshClaudeAccount());
    watch(path.join(home, '.codex'), 'auth.json', 'codex', () => this.refreshCodex());
  }

  private async refreshClaudeAccount(): Promise<void> {
    const account = await readClaudeAccount(os.homedir());
    if (JSON.stringify(account) === JSON.stringify(this.claudeAccount)) return;
    this.claudeAccount = account;
    this.link.send(this.settingsEvent());
  }

  private async refreshCodex(): Promise<void> {
    const codex =
      this.opts.codex || findCodex()
        ? await detectCodex(this.opts.codex ?? spawnAppServer, this.opts.agentVersion, this.opts.log)
        : null;
    const agents = [...this.agents.filter((a) => a.provider !== 'codex'), ...(codex ? [codex] : [])];
    const before = JSON.stringify(this.agents.find((a) => a.provider === 'codex') ?? null);
    if (JSON.stringify(codex) === before) return;
    this.agents = agents;
    this.link.send(this.settingsEvent());
  }

  /** Asks Claude Code which models it offers, then tells the backend (the app's model picker). */
  private async loadModels(): Promise<void> {
    const models = await listModels(this.opts.query, os.homedir());
    if (!models.length) return this.opts.log('warn', 'Could not read the model list from Claude Code');
    this.models = models;
    this.link.send(this.settingsEvent());
  }

  /** After (re)connecting: replay everything unacknowledged, in order, then policy and state. */
  private flush(): void {
    for (const e of this.outbox.pending()) this.link.send(e);
    this.link.send(this.settingsEvent());
    this.link.send(this.registry.snapshot());
  }

  /** Re-reads policy.json (after `pocket-agent projects …` / `instructions …`) and tells the backend. */
  async reloadPolicy(focus?: string): Promise<void> {
    this.policy = await loadPolicy(this.opts.home);
    this.folderRoots = await folderRoots().catch(() => []);
    this.hooks.refreshCapabilities();
    this.managed.refreshCapabilities();
    const settings = this.settingsEvent();
    // The folder just added on the PC (or already allowed): the phone goes to it. Only once.
    this.link.send(
      focus ? { ...settings, payload: { ...settings.payload, focus: { path: focus } } } : settings,
    );
  }

  private guardianKeyTimer: NodeJS.Timeout | null = null;

  private async registerGuardianIfPending(): Promise<void> {
    const home = this.opts.home;
    if (
      readIntent(home).guardian !== 'on' ||
      !existsSync(guardianPublicKeyFile(home)) ||
      guardianKeyRegistered(home)
    )
      return;
    try {
      const r = await registerGuardianKey({
        home,
        apiUrl: this.opts.apiUrl,
        authorization: deviceAuthHeader(this.opts.deviceId, this.opts.secret),
        guardianVersion: readGuardianConfig(home)?.version ?? 'unknown',
      });
      if (r.status === 403) {
        // Turned off in the app: respected here, never registered again by the PC on its own.
        await removeGuardian(home, defaultAgentHome()).catch(() => false);
        this.opts.log('warn', 'The Guardian was turned off in the app: it stays off until allowed there');
        return;
      }
      this.opts.log(
        r.ok ? 'info' : 'warn',
        r.ok ? 'Guardian key registered' : `Guardian key not registered (${r.status})`,
      );
    } catch (e) {
      this.opts.log('warn', `Guardian key not registered: ${(e as Error).message}`);
    }
  }

  async start(): Promise<void> {
    const settings = this.opts.claudeDir
      ? path.join(this.opts.claudeDir, 'settings.json')
      : defaultSettingsPath();
    const hooks = await hooksStatus(settings);
    this.hooksInstalled = hooks.installed;
    if (hooks.outdated) {
      // Installed by an older version: refresh our own entries (same command; others untouched).
      const command = await installedCommand(settings);
      if (command)
        await installHooks(settings, command)
          .then(() => this.opts.log('info', 'Updated the Pocket Agent hooks in Claude Code settings'))
          .catch((err: Error) => this.opts.log('warn', `could not update the hooks: ${err.message}`));
    }
    this.policy = await loadPolicy(this.opts.home);
    this.folderRoots = await folderRoots().catch(() => []);
    // A broken integrations file must not stop the agent: integrations stay off until it is fixed.
    // (reload() first migrates older files and removes unfinished setups older than 24 hours.)
    await this.integrations
      .reload()
      .catch((err: Error) => this.opts.log('warn', `MCP integrations not loaded: ${err.message}`));
    // Accounts restored after a rollback get their labels back once verified again (Milestone 7 §9.5).
    void this.accounts
      .verifyWaiting()
      .then(() => this.integrations.reload())
      .then(() => this.scheduleSnapshot())
      .catch(() => undefined);
    this.accountsTimer = setInterval(() => {
      void this.integrations
        .reload()
        .then(() => this.accounts.verifyWaiting())
        .then(() => this.scheduleSnapshot())
        .catch((err: Error) => this.opts.log('warn', `MCP integrations: ${err.message}`));
    }, 60 * 60_000);
    this.accountsTimer.unref?.();
    await this.ingest.start();
    // Chats whose session host still runs are this PC's own from the first moment, before any scan
    // or watcher looks at the PC's sessions, however long picking them up takes.
    if (this.opts.sessionHosts) {
      this.managed.claimHosted();
      // Environment files of earlier hosts (secrets included) are not needed by any host now.
      const removed = removeStaleEnvFiles(this.opts.home);
      if (removed) this.opts.log('info', `removed ${removed} old session-host environment file(s)`);
    }
    await this.workflows
      .start()
      .catch((err: Error) => this.opts.log('warn', `workflows not started: ${err.message}`));
    this.expiryTimer = setInterval(() => this.observed.expire(), 5_000);
    // The PC's live sessions, now and then: a chat the server still shows open but the PC no
    // longer knows (an end that never arrived) closes within minutes, not at the next reconnect.
    this.sessionsTimer = setInterval(() => {
      if (this.link.isOpen) this.link.send(this.registry.snapshot());
    }, 5 * 60_000);
    // Chats whose agent outlived the last runtime (session hosts) are taken over first.
    const none = { chats: [] as string[], running: [] as string[] };
    // Which command each chat was running, as far as the server knows (see the ack wrapper).
    const running = this.executing.bySession();
    await this.opts.sessionHosts?.beforeReattach?.();
    const kept = await this.codex.reattach(running).catch((err: Error) => {
      this.opts.log('warn', `could not pick up the Codex chats: ${err.message}`);
      return none;
    });
    const keptClaude = await this.managed.reattach(running).catch((err: Error) => {
      this.opts.log('warn', `could not pick up the Claude Code chats: ${err.message}`);
      return none;
    });
    this.restoreChats();
    this.reportInterrupted(new Set([...kept.running, ...keptClaude.running]));
    if (this.opts.sessionHosts) this.decisions.reconcile(answeredApprovals, 90_000);
    // Observers start once the chats are back (the claim above covers a pick-up still going on).
    this.discovery.start();
    this.codexWatch.start();
    if (this.opts.antigravity !== false) this.antigravityWatch.start();
    if (this.opts.sessionHosts) {
      // Hosts are swept except the chats picked up and the ones still claimed (not answering yet).
      const keep = new Set([...keptClaude.chats, ...this.managed.claimHosted()].map(claudeHostName));
      void this.sweepHosts(keep);
      // A chat whose host did not answer in time is tried again; one the registry lost (it must
      // not, see SessionRegistry.isOwned) is announced again so the server never shows it ended.
      this.reconcileTimer = setInterval(() => void this.reconcileChats(), this.opts.reconcileMs ?? 30_000);
      this.reconcileTimer.unref?.();
    }
    this.link.start();
    // The Guardian's key, if `guardian on` could not register it then (offline): this runtime holds
    // the device credentials the API wants for that. Best effort; the Guardian works without it.
    void this.registerGuardianIfPending();
    this.guardianKeyTimer = setInterval(() => void this.registerGuardianIfPending(), 10 * 60_000);
    this.guardianKeyTimer.unref?.();
    if (this.opts.loadModels !== false) {
      void this.loadModels().then(() => this.loadUsage());
      this.usageTimer = setInterval(() => void this.loadUsage(), 5 * 60_000);
      // Codex installed or signed in later shows up within a few minutes.
      void this.loadAgents();
      this.agentsTimer = setInterval(() => void this.loadAgents(), 5 * 60_000);
      this.watchSignIns();
    }
  }

  get hooksAreInstalled(): boolean {
    return this.hooksInstalled;
  }

  get currentPolicy(): Policy {
    return this.policy;
  }

  /** Managed sessions end with the agent; give their final events a moment to be acknowledged. */
  /** Sends the integrations mirror soon (debounced), if the server supports it and it changed. */
  private scheduleSnapshot(delayMs = 1000): void {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (!this.integrationsOnServer || !this.link.isOpen) return;
      this.iconTracker.update(
        this.integrations.parts().map(({ config, status }) => ({
          id: config.id,
          template: config.template,
          url: config.transport.type === 'stdio' ? null : config.transport.url,
          icons: status.serverIcons,
        })),
      );
      // Icons go first, so the mirror never points at an icon the server doesn't have.
      void this.uploadIcons()
        .then(() =>
          buildSnapshot({
            ...this.integrationSnapshot,
            gateway: this.integrations,
            extras: this.mirrorExtras(),
            log: this.opts.log,
          }),
        )
        .then((snap) => {
          const text = JSON.stringify(snap);
          if (text === this.lastSnapshot) return;
          if (this.link.send(createEvent('integrations.snapshot', snap))) this.lastSnapshot = text;
        })
        .catch((err: Error) => this.opts.log('warn', `integrations snapshot: ${err.message}`));
    }, delayMs);
    this.snapshotTimer.unref?.();
  }

  /** Pending device sign-ins and validated icons for the mirror (Milestone 6). */
  private mirrorExtras() {
    return {
      pendingDevice: (id: string) => this.deviceSignIns.isPending(id),
      icons: (id: string) => (this.integrationsV2 ? this.iconTracker.refsFor(id) : undefined),
    };
  }

  /** Sends icon bytes the server may not have yet (only to servers that announced `integrations.v2`). */
  private async uploadIcons(): Promise<void> {
    if (!this.integrationsV2 || !this.link.isOpen) return;
    for (const icon of await this.iconTracker.toUpload()) {
      if (this.link.send(createEvent('integration.icon', icon))) this.iconTracker.markUploaded(icon.sha256);
    }
  }

  /** `keepChats`: a restart or update: chats in session hosts keep running for the next runtime. */
  async stop(opts: { keepChats?: boolean } = {}): Promise<void> {
    this.stopping = true;
    // First, before anything is cancelled: what they are waiting for stays open in their hosts.
    const claudeKept = opts.keepChats ? this.managed.detachAll() : false;
    const codexKept = opts.keepChats ? this.codex.detachAll() : false;
    this.shells.dispose();
    this.deviceSignIns.cancelAll();
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    if (this.snapshotPoll) clearInterval(this.snapshotPoll);
    if (this.accountsTimer) clearInterval(this.accountsTimer);
    this.handover.freeze();
    this.discovery.stop();
    this.codexWatch.stop();
    this.antigravityWatch.stop();
    if (this.expiryTimer) clearInterval(this.expiryTimer);
    if (this.usageTimer) clearInterval(this.usageTimer);
    if (this.guardianKeyTimer) clearInterval(this.guardianKeyTimer);
    if (this.sessionsTimer) clearInterval(this.sessionsTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.agentsTimer) clearInterval(this.agentsTimer);
    for (const w of this.signInWatchers) w.close();
    for (const t of this.signInTimers.values()) clearTimeout(t);
    await this.workflows.stop().catch(() => undefined);
    this.approvals.cancelAll();
    this.wake.stopAll();
    if (!claudeKept) await this.managed.stopAll();
    if (!codexKept) await this.codex.stopAll().catch(() => undefined);
    await this.antigravity.stopAll().catch(() => undefined);
    await this.opencode.stopAll().catch(() => undefined);
    await this.copilot.stopAll().catch(() => undefined);
    await this.cursor.stopAll().catch(() => undefined);
    const deadline = Date.now() + 2000;
    while (this.outbox.size && this.link.isOpen && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    await this.ingest.stop();
    await this.integrations.close().catch(() => undefined);
    this.link.stop();
  }
}

/** The Claude Code chat a session host runs, from its info file. */
function chatOfHost(info: HostInfo): string | undefined {
  return info.meta?.provider === 'claude-code' ? info.meta.chatId : undefined;
}
