import {
  canonicalJson,
  checkDefinition,
  headRev,
  WorkflowDefinition,
  type DraftBody,
  type DraftError,
  type DraftResult,
  type RevisionOrigin,
} from '@pocket-agent/protocol';
import { parseCron, validTimeZone } from './cron.js';
import { supportedSchema } from './json-schema.js';
import { ITEM_MAX_BYTES } from './sync.js';
import type { WorkflowStore } from './store.js';

/**
 * The PC checks drafts and is the only creator of revisions (plan §5.6). A valid draft becomes the
 * next immutable revision, `pending` (it still needs approval); an invalid one is answered with
 * field errors; a draft whose base is no longer the head is a `conflict` (never merged). The ledger
 * makes it idempotent: the same (draftId, version) always gets the same result and never a second
 * revision, even after a crash between writing the revision and the cloud's ack.
 */

export interface DraftClaim {
  draftId: string;
  version: number;
  claimToken: string;
  workflowId: string | null;
  baseRev: number | null;
  baseRevHash: string | null;
  body: DraftBody;
}

export interface DraftCheckDeps {
  store: WorkflowStore;
  allowedPath(p: string): Promise<boolean>;
  /** Integrations configured on this PC (ids), to check `mcp` steps and policy tools. */
  /** Integrations a workflow may use: for its agent (per-agent setting), or all for no agent. */
  integrationIds(agentId: string | null): Promise<string[]>;
}

const BUILTIN_SERVERS = new Set(['pa_workspace', 'pa_workflow']);

function zodErrors(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string; code?: string }>,
): DraftError[] {
  return issues.slice(0, 50).map((i) => ({
    path: i.path.map(String).join('.').slice(0, 300),
    code: String(i.code ?? 'invalid').slice(0, 60),
    message: i.message.slice(0, 500),
  }));
}

export async function checkDraft(
  deps: DraftCheckDeps,
  claim: DraftClaim,
): Promise<Omit<DraftResult, 'claimToken'>> {
  const { store } = deps;
  const base = { draftId: claim.draftId, version: claim.version };
  const done = async (r: Omit<DraftResult, 'claimToken'>) => {
    await store.recordLedger(claim.draftId, claim.version, r);
    return r;
  };
  const prior = await store.ledger(claim.draftId, claim.version);
  if (prior) return prior;
  // Crash between writing the revision and the ledger: the revision itself names its draft.
  const made = await store.revisionFromDraft(claim.draftId, claim.version, claim.workflowId);
  if (made)
    return done({
      ...base,
      outcome: 'accepted',
      workflowId: made.workflowId,
      rev: made.rev,
      revHash: made.hash,
    });

  // 1. Base check: the head must be the revision the draft was made from (never merged).
  if (claim.workflowId) {
    const meta = await store.meta(claim.workflowId);
    if (!meta || meta.deleted)
      return done({
        ...base,
        outcome: 'rejected',
        errors: [
          { path: 'workflowId', code: 'workflow_deleted', message: 'This workflow was deleted on the PC.' },
        ],
      });
    const head = headRev(await store.states(claim.workflowId));
    const headRevision = head
      ? await store.revision(claim.workflowId, head).catch(() => undefined)
      : undefined;
    if (head !== claim.baseRev || (headRevision && headRevision.hash !== claim.baseRevHash))
      return done({
        ...base,
        outcome: 'conflict',
        currentRev: head,
        ...(headRevision ? { currentRevHash: headRevision.hash } : {}),
      });
  }

  // 2. Skills sent with the draft go into the content-addressed store; references are rewritten
  //    to the PC's own hashes (the phone never hashes).
  const raw = claim.body.definition as Record<string, unknown> | null;
  const errors: DraftError[] = [];
  const warnings: DraftError[] = [];
  if (!raw || typeof raw !== 'object')
    return done({
      ...base,
      outcome: 'rejected',
      errors: [{ path: 'definition', code: 'invalid', message: 'No definition.' }],
    });
  const skills: Array<{ name: string; sha256: string }> = [];
  const provided = new Map((claim.body.skillFiles ?? []).map((s) => [s.name, s.files]));
  const wanted = Array.isArray(raw['skills'])
    ? (raw['skills'] as Array<{ name?: unknown; sha256?: unknown }>)
    : [];
  for (const [i, ref] of wanted.entries()) {
    const name = typeof ref?.name === 'string' ? ref.name : '';
    const files = provided.get(name);
    if (files) {
      if (Buffer.byteLength(JSON.stringify(files), 'utf8') > 1024 * 1024) {
        errors.push({ path: `skills.${i}`, code: 'skill_too_large', message: 'A skill is at most 1 MB.' });
        continue;
      }
      const blob = await store.putSkill(name, files);
      skills.push({ name, sha256: blob.sha256 });
    } else if (typeof ref?.sha256 === 'string' && (await store.skill(name, ref.sha256))) {
      skills.push({ name, sha256: ref.sha256 });
    } else
      errors.push({
        path: `skills.${i}`,
        code: 'unknown_skill',
        message: `Skill "${name}" is not on this PC.`,
      });
  }

  // 3-4. Schema, structure and policy against this PC.
  const checked = await validateDefinition(
    deps,
    { ...raw, skills },
    {
      kind: 'draft',
      draftId: claim.draftId,
      draftVersion: claim.version,
    },
  );
  errors.push(...checked.errors);
  const def = checked.def;
  // A missing or signed-out agent is not a draft error: it shows at approval and preflight.
  if (errors.length || !def) return done({ ...base, outcome: 'rejected', errors: errors.slice(0, 100) });

  if (!claim.workflowId) {
    const names = (await store.listMeta()).map((m) => m.name.toLowerCase());
    if (names.includes(def.name.toLowerCase()))
      warnings.push({
        path: 'name',
        code: 'name_taken',
        message: 'Another workflow on this PC has this name.',
      });
  }

  // 5. The next immutable revision, pending (activeRev is not touched).
  const created = await store.createRevision({
    ...(claim.workflowId ? { workflowId: claim.workflowId } : {}),
    definition: def,
    origin: { kind: 'draft', draftId: claim.draftId, draftVersion: claim.version },
    ...(claim.workflowId ? { expectedHead: claim.baseRev } : {}),
  });
  if (!created.ok) return done({ ...base, outcome: 'conflict', currentRev: created.head });
  return done({
    ...base,
    outcome: 'accepted',
    workflowId: created.revision.workflowId,
    rev: created.revision.rev,
    revHash: created.revision.hash,
    ...(warnings.length ? { warnings } : {}),
  });
}

/**
 * Checks a definition against the schema and this PC (folders, connected apps, schedule, size). Used for drafts
 * from the app and for workflows an AI writes in a chat: both get exactly the same rules.
 */
export async function validateDefinition(
  deps: Pick<DraftCheckDeps, 'allowedPath' | 'integrationIds'>,
  raw: unknown,
  origin: RevisionOrigin,
): Promise<{ def?: WorkflowDefinition; errors: DraftError[] }> {
  const parsed = WorkflowDefinition.safeParse(raw);
  if (!parsed.success) return { errors: zodErrors(parsed.error.issues) };
  const def = parsed.data;
  const errors: DraftError[] = [];
  errors.push(...checkDefinition(def));

  // 4. Policy against this PC: folders, integrations, schedule.
  for (const [i, p] of def.policy.paths.entries())
    if (!(await deps.allowedPath(p)))
      errors.push({
        path: `policy.paths.${i}`,
        code: 'path_not_allowed',
        message: `${p} is not allowed on this PC.`,
      });
  const ids = new Set(await deps.integrationIds(def.agent?.id ?? null));
  for (const [i, t] of def.policy.tools.entries()) {
    const server = t.tool.split('.')[0]!;
    if (!BUILTIN_SERVERS.has(server) && !ids.has(server.slice(3)))
      errors.push({
        path: `policy.tools.${i}`,
        code: 'unknown_integration',
        message: `${server} is not connected on this PC.`,
      });
    if (t.match && !t.tool.startsWith('pa_workspace.'))
      errors.push({
        path: `policy.tools.${i}.match`,
        code: 'match_unsupported',
        message: 'Path patterns apply to pa_workspace tools only.',
      });
  }
  for (const [i, s] of def.steps.entries()) {
    if (s.kind === 'mcp') {
      if (!ids.has(s.integration))
        errors.push({
          path: `steps.${i}.integration`,
          code: 'unknown_integration',
          message: `${s.integration} is not connected on this PC.`,
        });
      const ref = `pa_${s.integration}.${s.tool}`;
      if (!def.policy.tools.some((t) => t.tool === ref || t.tool === `pa_${s.integration}.*`))
        errors.push({
          path: `steps.${i}.tool`,
          code: 'tool_not_in_policy',
          message: `${ref} is not in the policy.`,
        });
    }
    if (s.kind === 'agent' && s.outputSchema && !supportedSchema(s.outputSchema))
      errors.push({
        path: `steps.${i}.outputSchema`,
        code: 'schema_unsupported',
        message: 'Use type, properties, required, items, enum and simple limits only.',
      });
  }
  if (def.trigger.kind === 'cron') {
    try {
      parseCron(def.trigger.expr);
    } catch (err) {
      errors.push({ path: 'trigger.expr', code: 'bad_cron', message: (err as Error).message });
    }
    if (!validTimeZone(def.trigger.tz))
      errors.push({
        path: 'trigger.tz',
        code: 'bad_timezone',
        message: `Unknown time zone ${def.trigger.tz}.`,
      });
  }
  // Folders are needed only for the file tools (pa_workspace); an AI step that works with connected apps alone
  // (mail, calendar, notes) needs none (docs/workflow-ai-first-plan.md).
  if (def.policy.tools.some((t) => t.tool.startsWith('pa_workspace.')) && def.policy.paths.length === 0)
    errors.push({
      path: 'policy.paths',
      code: 'paths_required',
      message: 'File tools need at least one folder to work in.',
    });
  // The revision must fit one sync item, or the cloud (and so the phone) could never show or
  // approve it.
  const size = Buffer.byteLength(
    canonicalJson({
      definition: def,
      origin,
    }),
    'utf8',
  );
  if (size > ITEM_MAX_BYTES - 4096)
    errors.push({
      path: 'definition',
      code: 'too_large',
      message: `The workflow is too large (${Math.ceil(size / 1024)} KB; at most ${Math.floor((ITEM_MAX_BYTES - 4096) / 1024)} KB).`,
    });
  return errors.length ? { errors: errors.slice(0, 100) } : { def, errors: [] };
}
