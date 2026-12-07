import { z } from 'zod';
import { ApprovalStatus, ProviderId } from './enums.js';

const iso = z.iso.datetime({ offset: true });

/**
 * What an MCP integration action is about, for deciding on the phone (owner decision 2026-12-06,
 * option A): the integration and action, and for email only To / Cc / Subject and the first 300
 * characters of the body. Kept on the approval only (never in the event log or a push), and
 * cleared when the approval closes. Integration approvals offer Allow once / Deny only.
 */
export const INTEGRATION_PREVIEW_BODY_MAX = 300;
export const IntegrationPreview = z.object({
  /** Integration id on the PC (gmail) and its display name (Gmail). */
  integration: z.string().min(1).max(32),
  integrationName: z.string().min(1).max(80),
  /** The MCP tool, and what it does in plain words ("send an email"). */
  tool: z.string().min(1).max(128),
  action: z.string().min(1).max(120),
  sensitive: z.boolean(),
  /** `tool`: Pocket Agent's own ask. `server`: the integration's server asked for confirmation. */
  kind: z.enum(['tool', 'server']),
  /** The server's own question (kind `server`), truncated. */
  message: z.string().max(INTEGRATION_PREVIEW_BODY_MAX).optional(),
  fields: z
    .array(
      z.object({ label: z.string().min(1).max(40), value: z.string().max(INTEGRATION_PREVIEW_BODY_MAX) }),
    )
    .max(6)
    .default([]),
  /**
   * Milestone 7: which account acts (PCs from 3.4.0). `identity` (email / login) is shown in the app only and is
   * never put in a push notification; the lock screen shows the label.
   */
  connection: z
    .object({
      connectionId: z.uuid(),
      label: z.string().max(40).nullable(),
      identity: z.string().max(200).nullable(),
      /** The agent used this provider's default account for reading. */
      isDefault: z.boolean(),
      /** How many connections the provider has on the PC (2+: the app stresses the account). */
      providerConnections: z.number().int().min(1).max(50),
    })
    .optional(),
});
export type IntegrationPreview = z.infer<typeof IntegrationPreview>;

/** MCP tools of Pocket Agent integrations as agents see them: mcp__pa_<integration>__<tool>. */
export const INTEGRATION_TOOL_PREFIX = 'mcp__pa_';

export const ApprovalDto = z.object({
  id: z.string(),
  sessionId: z.string(),
  deviceId: z.string(),
  deviceName: z.string(),
  projectName: z.string(),
  sessionMode: z.enum(['managed', 'observed']),
  /** The coding agent asking (its name heads the request: "Codex wants to…"). */
  provider: ProviderId.default('claude-code'),
  requestId: z.string(),
  toolName: z.string(),
  /** Allow-listed summary of the tool input, as sent by the PC (JSON text). */
  input: z.string(),
  /** What "Allow for this session" would allow (null: not offered for this request). */
  remember: z.string().nullable().default(null),
  /** An MCP integration action: what it does (null for coding-agent tools, and once closed). */
  preview: IntegrationPreview.nullable().default(null),
  status: ApprovalStatus,
  /** Set as soon as someone decides; status becomes Approved/Denied once the PC applied it. */
  decision: z.enum(['allow', 'deny']).nullable(),
  decisionMessage: z.string().nullable(),
  createdAt: iso,
  expiresAt: iso,
  decidedAt: iso.nullable(),
});
export type ApprovalDto = z.infer<typeof ApprovalDto>;

export const ApprovalListResponse = z.object({ approvals: z.array(ApprovalDto) });
export type ApprovalListResponse = z.infer<typeof ApprovalListResponse>;

export const ApprovalResponse = z.object({ approval: ApprovalDto });
export type ApprovalResponse = z.infer<typeof ApprovalResponse>;

/**
 * The user's answers to Claude's question (AskUserQuestion only): question text → the chosen option
 * label(s), comma-separated for multi-select, or the user's own words.
 */
export const QuestionAnswers = z
  .record(z.string().min(1).max(500), z.string().trim().min(1).max(500))
  .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 4, 'Answer 1 to 4 questions');
export type QuestionAnswers = z.infer<typeof QuestionAnswers>;

export const DecideApprovalRequest = z.object({
  decision: z.enum(['allow', 'deny']),
  /** Shown to Claude when denying. */
  message: z.string().trim().max(500).optional(),
  /** Only with `allow` on an AskUserQuestion request: the answers Claude receives. */
  answers: QuestionAnswers.optional(),
  /** Only with `allow`, when the request offers it: allow this for the rest of the session. */
  remember: z.boolean().optional(),
});
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequest>;

/** How long the PC holds a request for a remote decision before falling back. */
export const APPROVAL_WAIT_MS = {
  /** Managed sessions: no human at the PC; on timeout the request is denied. */
  managed: 10 * 60 * 1000,
  /** Sessions the user started: bounded by the hook timeout; on timeout Claude Code asks locally. */
  observed: 5 * 60 * 1000,
} as const;
