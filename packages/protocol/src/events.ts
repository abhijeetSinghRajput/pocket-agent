import { z } from 'zod';
import { ApprovalDto, IntegrationPreview, QuestionAnswers } from './approvals.js';
import {
  IntegrationRequestPayload,
  IntegrationResultPayload,
  IntegrationsSnapshotPayload,
} from './integrations.js';
import { AttachmentRefs } from './attachments.js';
import { SessionCapabilities } from './capabilities.js';
import { AgentConnectorRequested, AgentConnectorResolved, ConnectorAnswer } from './connector-requests.js';
import { defineEvent } from './envelope.js';
import { GuardianActionView } from './guardian-actions.js';
import { ShellChunk, ShellInfo, ShellReadRequest, ShellReadResultPayload } from './shells.js';
import { SUBAGENT_EVENTS_MAX, SUBAGENTS_MAX, SubagentEvent, SubagentInfo } from './subagents.js';
import {
  WorkflowAskAckPayload,
  WorkflowAskChangedPayload,
  WorkflowAskClosedPayload,
  WorkflowAsksLivePayload,
  WorkflowAskDecisionPayload,
  WorkflowAskPayload,
  WorkflowDraftChangedPayload,
  WorkflowDraftClaimPayload,
  WorkflowDraftContentPayload,
  WorkflowDraftsPendingPayload,
  WorkflowNotifyPayload,
  WorkflowRequestPayload,
  WorkflowResponsePayload,
  WorkflowRunProgressPayload,
  WorkflowSyncAckPayload,
  WorkflowSyncedPayload,
  WorkflowSyncPayload,
  WorkflowSyncResyncPayload,
  WorkflowSyncStatePayload,
} from './workflows.js';
import {
  AgentStatus,
  ApprovalStatus,
  CommandStatus,
  DeviceStatus,
  Platform,
  ProviderId,
  SessionMode,
} from './enums.js';

/** At most this many folders are listed when browsing a folder on the PC. */
export const FOLDER_LIST_MAX = 500;

/** Long tool inputs/outputs are truncated on the PC before they are sent (see architecture §7). */
export const MAX_TEXT_FIELD = 8 * 1024;
const text = z.string().max(MAX_TEXT_FIELD);
/**
 * A chat message (the user's or the agent's reply) is cut only past this: a long reply is read whole
 * on the phone. Even at 3 bytes a character it stays well inside one 256 KB frame.
 */
export const MAX_MESSAGE_TEXT = 60_000;
const id = z.string().min(1).max(200);

const SessionRef = z.object({
  provider: ProviderId,
  mode: SessionMode,
  externalSessionId: id,
  projectPath: z.string().max(1024),
  projectName: z.string().max(200),
});

const ToolCall = z.object({
  toolUseId: id,
  toolName: z.string().max(200),
  /** Allow-listed, truncated JSON of the tool input. */
  input: text,
});

// ───────────────────────────── Local Agent → Backend ─────────────────────────────

export const DeviceConnected = defineEvent(
  'device.connected',
  z.object({ agentVersion: z.string().max(50), platform: Platform, hostname: z.string().max(200) }),
);
export const DeviceHeartbeat = defineEvent(
  'device.heartbeat',
  z.object({ activeSessions: z.number().int().nonnegative() }),
);
export const AgentSessionStarted = defineEvent(
  'agent.session.started',
  SessionRef.extend({
    capabilities: SessionCapabilities,
    status: AgentStatus,
    /** Provider-specific, non-sensitive facts (e.g. entrypoint "claude-vscode", discovery source). */
    metadata: z.record(z.string().max(50), z.string().max(500)).optional(),
  }),
);
export const AgentSessionUpdated = defineEvent(
  'agent.session.updated',
  z.object({ externalSessionId: id, status: AgentStatus, currentTask: text.optional() }),
);
export const AgentSessionEnded = defineEvent(
  'agent.session.ended',
  z.object({ externalSessionId: id, reason: z.string().max(200) }),
);
export const AgentToolStarted = defineEvent('agent.tool.started', ToolCall);
export const AgentToolCompleted = defineEvent('agent.tool.completed', ToolCall.extend({ output: text }));
export const AgentToolFailed = defineEvent('agent.tool.failed', ToolCall.extend({ error: text }));
export const AgentPermissionRequested = defineEvent(
  'agent.permission.requested',
  ToolCall.extend({
    requestId: id,
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    /**
     * True when the PC is holding this request for a decision from Pocket Agent (PC opt-in, and Away
     * mode for sessions the user started). False/absent: informational only — it is answered on the PC.
     */
    awaitingRemote: z.boolean().optional(),
    /**
     * What "Allow for this session" would allow from now on, in Claude Code's words (e.g.
     * "Bash(npm test:*)", "Edits in this session"). Absent when it can't be offered (PC agents from
     * 0.1.8; only narrow, session-only rules).
     */
    remember: z.string().max(300).optional(),
    /**
     * An MCP integration action (tool `mcp__pa_<id>__<tool>`): what it does. The API keeps it on
     * the approval only — stripped from the stored event and never put in a push — and clears it
     * when the approval closes. `input` carries argument names only, as for any MCP tool.
     */
    preview: IntegrationPreview.optional(),
  }),
);
export const AgentPermissionResolved = defineEvent(
  'agent.permission.resolved',
  z.object({
    requestId: id,
    /**
     * remote = decided in Pocket Agent · local = answered on the PC · auto_denied = denied because no
     * approval channel was available (never auto-allowed) · timeout / cancelled.
     */
    outcome: z.enum(['remote', 'local', 'auto_denied', 'timeout', 'cancelled']),
  }),
);
export const AgentOutput = defineEvent(
  'agent.output',
  z.object({
    role: z.enum(['assistant', 'user', 'system']),
    text: z.string().max(MAX_MESSAGE_TEXT),
    /**
     * The command a user message came from, when it was sent from Pocket Agent: apps tie the
     * message to its command by this id, not by its text (PC agents from 3.16.2).
     */
    commandId: z.string().uuid().optional(),
    /** Photos/PDFs the user attached to this message on the PC (uploaded by the PC, opt-in). */
    attachments: AttachmentRefs.optional(),
    /**
     * The command a user message came from, when it was sent from Pocket Agent: apps tie the
     * message to its command by this id, not by its text (PC agents from 3.16.2).
     */
    commandId: z.string().uuid().optional(),
  }),
);
export const AgentError = defineEvent('agent.error', z.object({ message: text }));

/** Longest reply text a draft carries (a longer reply stops updating there until it is final). */
export const DRAFT_TEXT_MAX = 24_000;
/**
 * The reply the agent is writing right now, as all its text so far (so a lost update costs
 * nothing): relayed to the user's apps as it comes, never stored. The final `agent.output`
 * replaces it; empty text means the reply was dropped (the turn ended without one).
 * The envelope carries sessionId = externalSessionId.
 */
export const AgentOutputDraft = defineEvent(
  'agent.output.draft',
  z.object({ text: z.string().max(DRAFT_TEXT_MAX) }),
);
/** Most tokens one turn can report (a sanity bound, far above any real turn). */
export const TURN_TOKENS_MAX = 1_000_000_000;
const tokens = z.number().int().nonnegative().max(TURN_TOKENS_MAX);
/**
 * A turn ended: the tokens it used, as the agent reports them. Input is what was newly sent
 * (re-read context from the cache is left out); output is what the model wrote (reasoning
 * included). Sent just before the session goes back to waiting. PC agents from 2.20.0.
 */
export const AgentTurnUsage = defineEvent(
  'agent.turn.usage',
  z.object({ inputTokens: tokens, outputTokens: tokens }),
);
/**
 * A worker Claude started in the session (a sub-agent or workflow, by its tool call) moved on: it
 * went to the background (`running`), or it ended. Background workers end after their tool call,
 * so this is how their end is known.
 */
export const AgentWorkerUpdated = defineEvent(
  'agent.worker.updated',
  z.object({
    toolUseId: id,
    status: z.enum(['running', 'done', 'failed', 'stopped']),
    summary: text.optional(),
  }),
);
/**
 * Chat approvals ("Allow for this session" on an MCP integration prompt, PC 3.4.0+): what the chat
 * may do without asking again. Display only; the PC enforces them. Sent only to servers that
 * announce CHAT_GRANTS_FEATURE.
 */
export const ChatGrantView = z.object({
  id: z.uuid(),
  /** Integration handle on the PC (gmail) and its display name (Gmail · Work). */
  integration: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  /** read | organise | drafts | trash | tool:<name> */
  group: z.string().min(1).max(140),
  used: z.number().int().nonnegative(),
  /** Counted approvals (trash): calls still covered. */
  remaining: z.number().int().nonnegative().optional(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type ChatGrantView = z.infer<typeof ChatGrantView>;
/** The chat's live chat approvals, complete (empty: none left). */
export const AgentGrantsUpdated = defineEvent(
  'agent.grants.updated',
  z.object({ grants: z.array(ChatGrantView).max(20) }),
);
/**
 * Sent after every (re)connect: the complete set of sessions the PC currently knows are live.
 * The backend restores their status and ends any other open session of this device.
 */
export const AgentSessionsSnapshot = defineEvent(
  'agent.sessions.snapshot',
  z.object({ sessions: z.array(z.object({ externalSessionId: id, status: AgentStatus })).max(500) }),
);
export const CommandAck = defineEvent(
  'command.ack',
  z.object({
    commandId: z.uuid(),
    status: CommandStatus,
    error: text.optional(),
    /** session.start: the id of the session that was created. */
    externalSessionId: id.optional(),
  }),
);
/** Pattern of a model id or alias (e.g. "opus", "claude-sonnet-5-5"). */
export const ModelId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/);
/**
 * How Claude Code asks before acting, chosen in the app for a turn Pocket Agent runs. "Bypass
 * permissions" is never offered (approved constraint #3, as amended 2026-11-21).
 */
export const TurnMode = z.enum(['default', 'acceptEdits', 'plan', 'auto']);
export type TurnMode = z.infer<typeof TurnMode>;
/** How much Claude thinks before answering. */
export const TurnEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type TurnEffort = z.infer<typeof TurnEffort>;

/** One model the PC can run, as Claude Code describes it. */
export const ModelOption = z.object({
  id: ModelId,
  name: z.string().max(100),
  description: z.string().max(200).default(''),
});
export type ModelOption = z.infer<typeof ModelOption>;

/** One plan limit: how much of it is used, and when it resets. */
export const UsageWindow = z.object({
  percent: z.number().min(0).max(1000),
  resetsAt: z.iso.datetime({ offset: true }).nullable(),
});
/**
 * The Claude plan usage of the account signed in on the PC, as Claude Code's own /usage reports it.
 * Absent when the PC can't read it (API key sign-in, or an older Claude Code).
 */
export const ClaudeUsage = z.object({
  /** The 5-hour session limit. */
  session: UsageWindow.nullable(),
  /** The 7-day limit across all models. */
  weekly: UsageWindow.nullable(),
  /** 7-day limits of single models. */
  models: z.array(UsageWindow.extend({ name: z.string().min(1).max(60) })).max(8),
  /** The Claude plan, e.g. "Max 5x" (PC agents from 0.1.5). */
  plan: z.string().min(1).max(40).nullable().optional(),
  /**
   * When the PC's Claude sign-in ends for good (it then has to sign in again). Claude Code doesn't
   * share the subscription's renewal date, so this is the closest date there is.
   */
  loginExpiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ClaudeUsage = z.infer<typeof ClaudeUsage>;

/** What the PC knows about its own setup: is Claude Code linked to it (the hooks installed). */
export const DeviceHealth = z.object({ hooks: z.boolean() });
export type DeviceHealth = z.infer<typeof DeviceHealth>;

/**
 * Which account an agent on the PC is signed in with, as far as the agent itself says (PCs from
 * 2.14.0): the email and the plan or sign-in kind ("ChatGPT Plus", "API key"). Only shown to the
 * owner; tokens and passwords never leave the PC. Null fields: the agent doesn't say.
 */
export const AgentAccount = z.object({
  email: z.string().max(254).nullable(),
  plan: z.string().max(60).nullable(),
});
export type AgentAccount = z.infer<typeof AgentAccount>;

/**
 * A coding agent besides Claude Code found on the PC (Codex): whether chats can be started with it
 * (installed and signed in) and the models it offers. Claude Code itself is reported by `models`.
 */
/**
 * How much of an agent a PC has used, as the agent itself reports it (PCs from 2.17.0): its limits
 * as a share used (Codex's 5-hour and weekly windows), and plain figures where the agent only keeps
 * totals (OpenCode's cost and tokens). An agent that reports nothing has no usage at all.
 */
export const AgentUsage = z.object({
  meters: z
    .array(
      z.object({
        label: z.string().max(60),
        percent: z.number().min(0).max(100),
        resetsAt: z.iso.datetime({ offset: true }).nullable(),
      }),
    )
    .max(8)
    .default([]),
  stats: z
    .array(z.object({ label: z.string().max(60), value: z.string().max(40) }))
    .max(8)
    .default([]),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type AgentUsage = z.infer<typeof AgentUsage>;

export const OtherAgent = z.object({
  provider: ProviderId.exclude(['claude-code']),
  /** The agent's own version, e.g. "0.172.0". */
  version: z.string().max(40),
  /** Signed in on this PC (its own sign-in; Pocket Agent never sees it). */
  signedIn: z.boolean(),
  models: z.array(ModelOption).max(40).default([]),
  /** The account it is signed in with, when the agent says (PCs from 2.14.0). */
  account: AgentAccount.nullable().optional(),
  /** What the agent reports it has used (PCs from 2.17.0; absent when it reports nothing). */
  usage: AgentUsage.nullable().optional(),
});
export type OtherAgent = z.infer<typeof OtherAgent>;

/**
 * PC-side policy, sent after every connect and whenever it changes. The PC enforces it; the
 * backend uses it only to show what is possible.
 */
export const DeviceSettings = defineEvent(
  'device.settings',
  z.object({
    /** Directories the PC owner allows managed sessions to be started in. */
    projects: z.array(z.object({ name: z.string().max(200), path: z.string().max(1024) })).max(50),
    /** Whether sessions the user starts themselves may receive instructions (between turns). */
    observedInstructions: z.boolean(),
    /** Whether permission requests may be decided remotely (PC opt-in, off by default). */
    remoteApproval: z.boolean().default(false),
    /** Models this PC's Claude Code offers (as it lists them itself). Empty until known. */
    models: z.array(ModelOption).max(40).default([]),
    /** Claude plan usage on this PC (refreshed every few minutes). */
    usage: ClaudeUsage.nullable().optional(),
    /** The PC's own setup checks, for the app's health check (PCs from 2.0.0). */
    health: DeviceHealth.optional(),
    /** Other coding agents found on the PC (PCs from 2.5.0; older ones leave it out). */
    agents: z.array(OtherAgent).max(8).optional(),
    /** The account Claude Code is signed in with on this PC (PCs from 2.14.0; null: not known). */
    claudeAccount: AgentAccount.nullable().optional(),
    /**
     * A folder the owner just added (or that was already allowed) with `pocket-agent projects add`:
     * an open "Add a workspace" on the phone goes to it. Sent once, with that change (PCs 2.4.2+).
     */
    focus: z.object({ path: z.string().max(1024) }).optional(),
  }),
);
/** The PC's answer to `folder.list`: the folders directly inside the one asked about. */
/**
 * The PC's answer to `command.withdraw`: whether the message was taken out of its queue before
 * Claude started on it (it then reports the command Failed with error "withdrawn").
 */
export const CommandWithdrawn = defineEvent(
  'command.withdrawn',
  z.object({ requestId: z.uuid(), withdrawn: z.boolean() }),
);
/** The PC's answer to `agents.read`: the session's sub-agents and the transcript asked for. */
export const AgentsReadResult = defineEvent(
  'agents.read.result',
  z.object({
    requestId: z.uuid(),
    agents: z.array(SubagentInfo).max(SUBAGENTS_MAX).default([]),
    events: z.array(SubagentEvent).max(SUBAGENT_EVENTS_MAX).default([]),
    truncated: z.boolean().default(false),
    /** Why it could not be read (conversation_not_found, agent_not_found). */
    error: z.string().max(100).optional(),
  }),
);
export const FolderListed = defineEvent(
  'folder.listed',
  z.object({
    requestId: z.uuid(),
    folders: z
      .array(z.object({ name: z.string().max(260), path: z.string().max(1024) }))
      .max(FOLDER_LIST_MAX)
      .default([]),
    /** More folders were there than were sent. */
    truncated: z.boolean().default(false),
    /** Why it could not be listed (e.g. project_not_allowed, folder_not_found). */
    error: z.string().max(100).optional(),
  }),
);
/** The answer to `folder.create`: the folder made, or why not (folder_exists, invalid_name, …). */
export const FolderCreated = defineEvent(
  'folder.created',
  z.object({
    requestId: z.uuid(),
    folder: z.object({ name: z.string().max(260), path: z.string().max(1024) }).optional(),
    error: z.string().max(100).optional(),
  }),
);
export const ApprovalDecisionAck = defineEvent(
  'approval.decision.ack',
  z.object({ approvalId: z.uuid(), result: z.enum(['applied', 'stale']) }),
);

/** The PC's integrations mirror (no secrets), after a change and on connect (PCs from 3.1.0). */
export const IntegrationsSnapshot = defineEvent('integrations.snapshot', IntegrationsSnapshotPayload);
/** The PC's answer to an `integration.request`. */
export const IntegrationResult = defineEvent('integration.result', IntegrationResultPayload);
/**
 * A validated server icon's bytes, sent once per hash (PCs from 3.2.0, only after `integrations.v2`): the
 * server stores it content-addressed and serves it with fixed image headers.
 */
export const IntegrationIcon = defineEvent(
  'integration.icon',
  z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    mimeType: z.enum(['image/png', 'image/webp', 'image/jpeg']),
    /** base64 of at most 128 KB */
    data: z
      .string()
      .max(174764)
      .regex(/^[A-Za-z0-9+/]+=*$/),
  }),
);

/** A live shell started, changed or ended (always sent; the app's list and timers follow it). */
export const ShellUpdated = defineEvent('shell.updated', ShellInfo);
/** New output of a shell a phone is watching. */
export const ShellOutputChunk = defineEvent('shell.output', ShellChunk);
/** The PC's answer to `shell.read`. */
export const ShellReadResult = defineEvent('shell.read.result', ShellReadResultPayload);
/** The PC's answer to `shell.stop`. */
export const ShellStopped = defineEvent(
  'shell.stopped',
  z.object({ requestId: z.uuid(), stopped: z.boolean(), error: z.string().max(100).optional() }),
);

// Workflow scheduler (docs/workflow-scheduler-plan.md): PC → cloud.
/** Store changes, numbered; the cloud applies them in order and acknowledges the highest seq. */
export const WorkflowSync = defineEvent('workflow.sync', WorkflowSyncPayload);
/** The PC's answer to `workflow.request` (relayed to the waiting app request; not stored). */
export const WorkflowResponse = defineEvent('workflow.response', WorkflowResponsePayload);
/** Live progress of a run (relayed to the apps; the durable copy arrives through sync). */
export const WorkflowRunProgress = defineEvent('workflow.run.progress', WorkflowRunProgressPayload);
/** The PC takes a draft to check it (answered with `workflow.draft.content`). */
export const WorkflowDraftClaim = defineEvent('workflow.draft.claim', WorkflowDraftClaimPayload);
/** A run asks the user (approval step or an `ask` tool call). */
export const WorkflowAsk = defineEvent('workflow.ask', WorkflowAskPayload);
export const WorkflowAskAck = defineEvent('workflow.ask.ack', WorkflowAskAckPayload);
export const WorkflowAskClosed = defineEvent('workflow.ask.closed', WorkflowAskClosedPayload);
export const WorkflowAsksLive = defineEvent('workflow.asks.live', WorkflowAsksLivePayload);
/** A notify step, or a run's end, for the phone. */
export const WorkflowNotify = defineEvent('workflow.notify', WorkflowNotifyPayload);

export const AgentToBackend = z.discriminatedUnion('eventType', [
  DeviceConnected,
  DeviceHeartbeat,
  AgentSessionStarted,
  AgentSessionUpdated,
  AgentSessionEnded,
  AgentToolStarted,
  AgentToolCompleted,
  AgentToolFailed,
  AgentPermissionRequested,
  AgentPermissionResolved,
  AgentOutput,
  AgentOutputDraft,
  AgentError,
  AgentTurnUsage,
  AgentWorkerUpdated,
  AgentGrantsUpdated,
  AgentConnectorRequested,
  AgentConnectorResolved,
  AgentSessionsSnapshot,
  CommandAck,
  DeviceSettings,
  ApprovalDecisionAck,
  FolderListed,
  FolderCreated,
  AgentsReadResult,
  CommandWithdrawn,
  IntegrationsSnapshot,
  IntegrationResult,
  IntegrationIcon,
  ShellUpdated,
  ShellOutputChunk,
  ShellReadResult,
  ShellStopped,
  WorkflowSync,
  WorkflowResponse,
  WorkflowRunProgress,
  WorkflowDraftClaim,
  WorkflowAsk,
  WorkflowAskAck,
  WorkflowAskClosed,
  WorkflowAsksLive,
  WorkflowNotify,
]);
export type AgentToBackend = z.infer<typeof AgentToBackend>;

/** Events that describe one session; their envelope must carry sessionId = externalSessionId. */
export const SESSION_SCOPED_EVENTS = new Set<AgentToBackend['eventType']>([
  'agent.session.started',
  'agent.session.updated',
  'agent.session.ended',
  'agent.tool.started',
  'agent.tool.completed',
  'agent.tool.failed',
  'agent.permission.requested',
  'agent.permission.resolved',
  'agent.output',
  'agent.error',
  'agent.turn.usage',
  'agent.worker.updated',
  'agent.grants.updated',
  'agent.connector.requested',
  'agent.connector.resolved',
]);

// ───────────────────────────── Backend → Local Agent ─────────────────────────────

export const INSTRUCTION_MAX = 20_000;
const expiresAt = z.iso.datetime({ offset: true });

/**
 * A command for the PC. Session-scoped commands (instruction, interrupt, session.stop) carry the
 * target session in the envelope's sessionId (= externalSessionId). The PC drops commands past
 * expiresAt and never executes the same commandId twice.
 */
export const CommandExecute = defineEvent(
  'command.execute',
  z.discriminatedUnion('commandType', [
    z.object({
      commandId: z.uuid(),
      commandType: z.literal('instruction'),
      text: z.string().min(1).max(INSTRUCTION_MAX),
      /** Model, mode and effort for this turn (only for turns Pocket Agent runs itself). */
      model: ModelId.optional(),
      permissionMode: TurnMode.optional(),
      effort: TurnEffort.optional(),
      /** Files sent with the message; the PC downloads them from the API. */
      attachments: AttachmentRefs.optional(),
      expiresAt,
    }),
    z.object({
      commandId: z.uuid(),
      commandType: z.literal('session.start'),
      /**
       * The coding agent to start (absent: Claude Code). PC agents before PROVIDERS_AGENT_VERSION
       * don't know it, so the API never sends another provider to them.
       */
      provider: ProviderId.optional(),
      projectPath: z.string().max(1024),
      text: z.string().min(1).max(INSTRUCTION_MAX),
      /**
       * Continue the ended session named in the envelope's sessionId (same id, full history)
       * instead of starting a new one.
       */
      resume: z.boolean().optional(),
      model: ModelId.optional(),
      permissionMode: TurnMode.optional(),
      effort: TurnEffort.optional(),
      /** Files sent with the first message (PC agents from 0.1.6; older ones drop the field). */
      attachments: AttachmentRefs.optional(),
      expiresAt,
    }),
    z.object({
      commandId: z.uuid(),
      commandType: z.literal('session.configure'),
      permissionMode: TurnMode.optional(),
      model: ModelId.optional(),
      expiresAt,
    }),
    z.object({
      commandId: z.uuid(),
      commandType: z.literal('agent.install'),
      /** The agent to install (PC agents from INSTALL_AGENT_VERSION; older ones never get it). */
      provider: ProviderId,
      expiresAt,
    }),
    z.object({ commandId: z.uuid(), commandType: z.literal('interrupt'), expiresAt }),
    z.object({ commandId: z.uuid(), commandType: z.literal('session.stop'), expiresAt }),
    /** Ends this chat's MCP chat approvals: one (grantId) or all (PC agents from GRANTS_AGENT_VERSION). */
    z.object({
      commandId: z.uuid(),
      commandType: z.literal('grants.revoke'),
      grantId: z.uuid().optional(),
      expiresAt,
    }),
  ]),
);
export type CommandType = z.infer<typeof CommandExecute>['payload']['commandType'];
export const ApprovalDecision = defineEvent(
  'approval.decision',
  z.object({
    approvalId: z.uuid(),
    requestId: id,
    decision: z.enum(['allow', 'deny']),
    message: text.optional(),
    /** Answers to Claude's question (AskUserQuestion only; the PC ignores it for any other tool). */
    answers: QuestionAnswers.optional(),
    /** With `allow`: also allow what the request's `remember` says, for the rest of the session. */
    remember: z.boolean().optional(),
  }),
);
export const DeviceRevoke = defineEvent('device.revoke', z.object({ reason: z.string().max(200) }));
export const ConfigUpdate = defineEvent(
  'config.update',
  /**
   * Away mode: the user is away from this PC, so permission requests of sessions they started
   * themselves wait for a decision from Pocket Agent (only if the PC allows remote approval).
   */
  z.object({ awayMode: z.boolean() }),
);
/**
 * Asks the PC which folders are directly inside `path` (one of its allowed projects, or a folder
 * inside one). Answered with `folder.listed`; nothing is stored, so it is never re-sent.
 */
export const FolderList = defineEvent(
  'folder.list',
  z.object({ requestId: z.uuid(), path: z.string().min(1).max(1024) }),
);
/**
 * Asks the PC to make a new, empty folder `name` directly inside `path` (an allowed folder; the PC
 * checks both). Answered with `folder.created`; nothing is stored, so it is never re-sent.
 */
export const FolderCreate = defineEvent(
  'folder.create',
  z.object({ requestId: z.uuid(), path: z.string().min(1).max(1024), name: z.string().min(1).max(255) }),
);
/**
 * Asks the PC for the sub-agents of the session named in the envelope, and the transcript of the
 * one started by `toolUseId`. Answered with `agents.read.result`; nothing is stored or re-sent.
 */
/**
 * Takes a sent message back, if Claude hasn't started on it yet (to edit it in the app).
 * Answered with `command.withdrawn`.
 */
export const CommandWithdraw = defineEvent(
  'command.withdraw',
  z.object({ requestId: z.uuid(), commandId: z.string().min(1).max(100) }),
);
export const AgentsRead = defineEvent(
  'agents.read',
  z.object({ requestId: z.uuid(), toolUseId: z.string().min(1).max(200) }),
);
export const Ack = defineEvent('ack', z.object({ ackEventId: z.uuid() }));
/** What this server supports, sent to a PC (3.1.0+) after it connects. */
export const ServerFeatures = defineEvent(
  'server.features',
  z.object({ features: z.array(z.string().max(64)).max(32) }),
);
/** A change to the PC's integrations, asked from the app (answered with `integration.result`). */
export const IntegrationRequest = defineEvent('integration.request', IntegrationRequestPayload);

/** Asks the PC for a chat's live shells and/or one shell's output (answered with `shell.read.result`). */
export const ShellRead = defineEvent('shell.read', ShellReadRequest);
/** Stops a live shell (answered with `shell.stopped`). */
export const ShellStop = defineEvent(
  'shell.stop',
  z.object({ requestId: z.uuid(), shellId: ShellInfo.shape.shellId, owner: ShellReadRequest.shape.owner }),
);

// Workflow scheduler: cloud → PC.
export const WorkflowSyncAck = defineEvent('workflow.sync.ack', WorkflowSyncAckPayload);
export const WorkflowSyncResync = defineEvent('workflow.sync.resync', WorkflowSyncResyncPayload);
/** After connect: how far the cloud copy got (the PC resends from there). */
export const WorkflowSyncState = defineEvent('workflow.sync.state', WorkflowSyncStatePayload);
/** A change asked from the app (approve/reject/discard/restore, enable, delete, run, cancel). */
export const WorkflowRequest = defineEvent('workflow.request', WorkflowRequestPayload);
export const WorkflowDraftsPending = defineEvent('workflow.drafts.pending', WorkflowDraftsPendingPayload);
export const WorkflowDraftContent = defineEvent('workflow.draft.content', WorkflowDraftContentPayload);
export const WorkflowAskDecision = defineEvent('workflow.ask.decision', WorkflowAskDecisionPayload);

export const BackendToAgent = z.discriminatedUnion('eventType', [
  CommandExecute,
  ApprovalDecision,
  DeviceRevoke,
  ConfigUpdate,
  FolderList,
  FolderCreate,
  AgentsRead,
  CommandWithdraw,
  Ack,
  ServerFeatures,
  IntegrationRequest,
  ShellRead,
  ShellStop,
  ConnectorAnswer,
  WorkflowSyncAck,
  WorkflowSyncResync,
  WorkflowSyncState,
  WorkflowRequest,
  WorkflowDraftsPending,
  WorkflowDraftContent,
  WorkflowAskDecision,
]);
export type BackendToAgent = z.infer<typeof BackendToAgent>;

// ───────────────────────────── Backend → Web ─────────────────────────────

export const DeviceStatusChanged = defineEvent(
  'device.status.changed',
  z.object({ status: DeviceStatus, lastHeartbeatAt: z.iso.datetime({ offset: true }).nullable() }),
);
export const AgentStatusChanged = defineEvent(
  'agent.status.changed',
  z.object({ status: AgentStatus, previous: AgentStatus.nullable().optional() }),
);
export const AgentEventCreated = defineEvent(
  'agent.event.created',
  z.object({ agentEventId: z.uuid(), eventType: z.string().max(100) }),
);
export const CommandStatusChanged = defineEvent(
  'command.status.changed',
  z.object({
    commandId: z.uuid(),
    status: CommandStatus,
    /**
     * What else changed with the status (servers from 2026-12-20), so an app that has the command applies it in
     * place instead of fetching the list again. Never the message text: the app has it already.
     */
    error: z.string().max(2000).nullable().optional(),
    deliveredAt: z.iso.datetime({ offset: true }).nullable().optional(),
    completedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  }),
);
export const ApprovalCreated = defineEvent(
  'approval.created',
  z.object({
    approvalId: z.uuid(),
    /** The whole request (servers from 2026-12-20; left out when it is large): the app adds it without a fetch. */
    approval: ApprovalDto.optional(),
  }),
);
export const ApprovalUpdated = defineEvent(
  'approval.updated',
  z.object({
    approvalId: z.uuid(),
    status: ApprovalStatus,
    /** The approval as it now is (servers from 2026-12-20; left out when large): applied in place, no fetch. */
    approval: ApprovalDto.optional(),
  }),
);
/** A folder on a PC the phone should show (see `device.settings` `focus`). Not stored. */
/** A PC's integrations changed (the app reloads them). */
export const IntegrationsChanged = defineEvent(
  'integrations.changed',
  z.object({ deviceId: z.uuid(), revision: z.number().int() }),
);
export const WorkspaceFocus = defineEvent('device.workspace.focus', z.object({ path: z.string().max(1024) }));
export const NotificationCreated = defineEvent(
  'notification.created',
  z.object({ notificationId: z.uuid() }),
);

/** A PC's live shell changed (relayed, not stored). */
export const ShellChanged = defineEvent('shell.updated', ShellInfo.extend({ deviceId: z.uuid() }));
/** New output of a watched shell (relayed, not stored). */
export const ShellOutputLive = defineEvent('shell.output', ShellChunk.extend({ deviceId: z.uuid() }));
/**
 * The reply being written in a chat (envelope sessionId = the chat's id), relayed, not stored.
 * Screens never re-fetch for it: it changes nothing stored.
 */
export const AgentDraftLive = defineEvent(
  'agent.output.draft',
  z.object({ text: z.string().max(DRAFT_TEXT_MAX) }),
);

export const WorkflowSyncedLive = defineEvent('workflow.synced', WorkflowSyncedPayload);
export const WorkflowRunProgressLive = defineEvent(
  'workflow.run.progress',
  WorkflowRunProgressPayload.extend({ deviceId: z.uuid() }),
);
export const WorkflowDraftChanged = defineEvent('workflow.draft.changed', WorkflowDraftChangedPayload);
export const WorkflowAskChanged = defineEvent('workflow.ask.changed', WorkflowAskChangedPayload);

/** A Guardian action (G2) was asked for, delivered or answered: the app updates it in place. */
export const GuardianActionChanged = defineEvent(
  'guardian.action.changed',
  z.object({ deviceId: z.uuid(), action: GuardianActionView }),
);

export const BackendToWeb = z.discriminatedUnion('eventType', [
  DeviceStatusChanged,
  AgentStatusChanged,
  AgentEventCreated,
  CommandStatusChanged,
  ApprovalCreated,
  ApprovalUpdated,
  NotificationCreated,
  WorkspaceFocus,
  IntegrationsChanged,
  ShellChanged,
  ShellOutputLive,
  AgentDraftLive,
  WorkflowSyncedLive,
  WorkflowRunProgressLive,
  WorkflowDraftChanged,
  WorkflowAskChanged,
  GuardianActionChanged,
]);
export type BackendToWeb = z.infer<typeof BackendToWeb>;
