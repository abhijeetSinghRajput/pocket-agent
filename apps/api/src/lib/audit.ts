import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

type Db = Pick<PrismaClient, 'auditLog'> | Prisma.TransactionClient;

export type AuditAction =
  | 'user.registered'
  | 'user.login'
  | 'user.login_failed'
  | 'user.google_linked'
  | 'user.logout'
  // Guardian G3: the owner signed in again (method only, never the password, token or step-up token).
  | 'auth.step_up'
  | 'auth.step_up_failed'
  | 'device.pairing_code_created'
  | 'device.paired'
  | 'device.revoked'
  | 'device.secret_rotation_requested'
  | 'device.secret_rotated'
  | 'guardian.key_registered'
  | 'guardian.key_removed'
  | 'guardian.revoked'
  | 'guardian.allowed'
  // Guardian G2 remote actions: type, ids and outcome only (never a diagnostics bundle).
  | 'guardian.action_requested'
  | 'guardian.action_result'
  | 'guardian.diagnostics_received'
  // Guardian G3 repairs: type and params (a version or a state file name), never the step-up token.
  | 'guardian.repair_requested'
  // A PC agent release added to the signed manifest (version and integrity).
  | 'release.added'
  | 'release.withdrawn'
  // A pinned Node runtime added to the signed manifest (node, platform, arch, url, sha256, size).
  | 'runtime.added'
  | 'runtime.withdrawn'
  | 'command.created'
  | 'approval.decided'
  | 'approval.applied'
  | 'device.away_mode'
  | 'device.renamed'
  | 'device.folder_created'
  // MCP integrations (Milestone 4): names and switches only, never values or secrets.
  | 'integration.added'
  | 'integration.changed'
  | 'integration.email_sent'
  | 'integration.removed'
  | 'integration.tested'
  | 'integration.refused'
  | 'integration.secret_set'
  | 'integration.google_started'
  | 'integration.google_completed'
  | 'integration.signed_out'
  | 'integration.signin_started'
  | 'integration.signin_completed'
  | 'integration.signin_cancelled'
  | 'integration.icon_stored'
  | 'integration.key_seen'
  | 'integration.key_changed'
  | 'integration.key_verified'
  | 'integration.key_rejected'
  | 'integration.setup_completed'
  | 'integration.default_changed'
  // Workflow scheduler: ids, ops and outcomes only, never workflow content.
  | 'workflow.request'
  | 'workflow.draft_saved'
  | 'workflow.draft_discarded'
  | 'workflow.draft_resolved'
  | 'workflow.ask_decided';

export interface AuditEntry {
  userId: string;
  actorType: 'user' | 'device' | 'system';
  actorId?: string | null;
  action: AuditAction;
  targetType:
    | 'user'
    | 'device'
    | 'pairing_code'
    | 'command'
    | 'approval'
    | 'workflow'
    | 'workflow_draft'
    | 'release'
    | 'runtime';
  targetId?: string | null;
  metadata?: Prisma.InputJsonValue;
  ip?: string | null;
}

/** Append-only. Nothing in the application updates or deletes audit rows. */
export async function audit(db: Db, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({ data: { ...entry, metadata: entry.metadata ?? undefined } });
}
