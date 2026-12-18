import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  eligibleRev,
  headRev,
  RevisionState,
  RunSnapshot,
  SkillBlob,
  WorkflowDefinition,
  WorkflowLogEntry,
  WorkflowRevision,
  WorkflowRunRecord,
  WorkflowStepRecord,
  type DraftResult,
  type RevisionOrigin,
  type RunStatus,
  type SyncEntity,
  type WorkflowSummary,
} from '@pocket-agent/protocol';
import { z } from 'zod';
import { renameRetrying } from '../integrations/atomic-rename.js';
import { policyHash, revisionHash, skillHash } from './hash.js';

/**
 * The PC's workflow store (plan §3, §5): plain JSON files under `<home>/workflows`, `<home>/runs`
 * and `<home>/skills`. The PC is the only writer. Revisions are write-once; their state lives apart
 * so approving, rejecting or restoring never touches a revision's content or hash.
 *
 * Every change is reported to `onChange` (the sync outbox turns it into a numbered sync item).
 */

export const WorkflowMeta = z.object({
  workflowId: z.uuid(),
  name: z.string(),
  enabled: z.boolean(),
  activeRev: z.number().int().min(1).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deleted: z.boolean().optional(),
  lastRunAt: z.string().nullable().optional(),
  lastRunStatus: z.string().nullable().optional(),
  nextRunAt: z.string().nullable().optional(),
});
export type WorkflowMeta = z.infer<typeof WorkflowMeta>;

export const AgentValidation = z.object({
  version: z.string(),
  ok: z.boolean(),
  checkedAt: z.string(),
  detail: z.string().optional(),
  previous: z.string().optional(),
});
export type AgentValidation = z.infer<typeof AgentValidation>;

export interface StoreChange {
  entity: SyncEntity;
  op: 'upsert' | 'tombstone';
  key: string;
  data?: unknown;
}

const LedgerEntry = z.object({
  result: z.record(z.string(), z.unknown()),
  at: z.string(),
});

export class RevisionTampered extends Error {
  constructor(
    readonly workflowId: string,
    readonly rev: number,
  ) {
    super(`revision ${rev} of ${workflowId} does not match its hash`);
  }
}

async function readJson<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (raw === null) return undefined;
  return schema.parse(JSON.parse(raw));
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await renameRetrying(tmp, file);
}

export class WorkflowStore {
  private chain: Promise<unknown> = Promise.resolve();
  onChange: (change: StoreChange) => void = () => undefined;

  constructor(
    private readonly home: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * An empty folder for AI steps that work only with connected apps (no project folder): the agent's working
   * directory, outside every project. Runs have no file tools there either (they're not offered without paths).
   */
  async sandboxDir(): Promise<string> {
    const dir = path.join(this.home, 'workflow-sandbox');
    await mkdir(dir, { recursive: true });
    return dir;
  }

  private wfDir(id: string) {
    return path.join(this.home, 'workflows', id);
  }
  private runDir(runId: string) {
    return path.join(this.home, 'runs', runId);
  }

  /** Serializes writers (one PC process; the CLI never writes the store). */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // ───────────── Workflows ─────────────

  async listIds(): Promise<string[]> {
    const names = await readdir(path.join(this.home, 'workflows')).catch(() => [] as string[]);
    return names.filter((n) => /^[0-9a-f-]{36}$/.test(n));
  }

  async meta(id: string): Promise<WorkflowMeta | undefined> {
    return readJson(path.join(this.wfDir(id), 'meta.json'), WorkflowMeta);
  }

  async listMeta(): Promise<WorkflowMeta[]> {
    const out: WorkflowMeta[] = [];
    for (const id of await this.listIds()) {
      const m = await this.meta(id).catch(() => undefined);
      if (m && !m.deleted) out.push(m);
    }
    return out;
  }

  private async putMeta(meta: WorkflowMeta): Promise<void> {
    await writeJsonAtomic(path.join(this.wfDir(meta.workflowId), 'meta.json'), meta);
    await this.emitSummary(meta.workflowId);
  }

  /** Changes summary fields (enabled, last/next run); never activeRev (only decisions move it). */
  updateMeta(
    id: string,
    patch: Partial<Pick<WorkflowMeta, 'enabled' | 'lastRunAt' | 'lastRunStatus' | 'nextRunAt'>>,
  ): Promise<WorkflowMeta | undefined> {
    return this.locked(async () => {
      const m = await this.meta(id);
      if (!m || m.deleted) return undefined;
      const next = { ...m, ...patch, updatedAt: this.now().toISOString() };
      await this.putMeta(next);
      return next;
    });
  }

  // ───────────── Revisions ─────────────

  async revisions(id: string): Promise<WorkflowRevision[]> {
    const dir = path.join(this.wfDir(id), 'rev');
    const names = await readdir(dir).catch(() => [] as string[]);
    const revs: WorkflowRevision[] = [];
    for (const n of names.filter((x) => /^\d+\.json$/.test(x))) {
      const r = await readJson(path.join(dir, n), WorkflowRevision);
      if (r) revs.push(r);
    }
    return revs.sort((a, b) => a.rev - b.rev);
  }

  /**
   * One revision, checked against its own hash and policy hash: a revision file changed on disk
   * after it was written throws RevisionTampered (the run is refused with approval_mismatch).
   */
  async revision(id: string, rev: number): Promise<WorkflowRevision | undefined> {
    const r = await readJson(path.join(this.wfDir(id), 'rev', `${rev}.json`), WorkflowRevision).catch(() => {
      throw new RevisionTampered(id, rev);
    });
    if (!r) return undefined;
    const expected = revisionHash({
      workflowId: r.workflowId,
      rev: r.rev,
      origin: r.origin,
      definition: r.definition,
    });
    if (expected !== r.hash || policyHash(r.definition.policy) !== r.policyHash)
      throw new RevisionTampered(id, rev);
    return r;
  }

  /** The revision a draft (draftId, version) already produced, if any (plan §5.6 step 7). */
  async revisionFromDraft(
    draftId: string,
    version: number,
    workflowId: string | null,
  ): Promise<WorkflowRevision | undefined> {
    const ids = workflowId ? [workflowId] : await this.listIds();
    for (const id of ids)
      for (const r of await this.revisions(id).catch(() => []))
        if (r.origin.kind === 'draft' && r.origin.draftId === draftId && r.origin.draftVersion === version)
          return r;
    return undefined;
  }

  async states(id: string): Promise<RevisionState[]> {
    return (await readJson(path.join(this.wfDir(id), 'states.json'), z.array(RevisionState))) ?? [];
  }

  /**
   * Creates the next revision (immutable, state `pending`). For a new workflow pass no
   * `workflowId`; one is made. `expectedHead` guards against a base that moved (conflict).
   */
  createRevision(input: {
    workflowId?: string;
    definition: WorkflowDefinition;
    origin: RevisionOrigin;
    expectedHead?: number | null;
  }): Promise<{ ok: true; revision: WorkflowRevision } | { ok: false; head: number | null }> {
    return this.locked(async () => {
      const definition = WorkflowDefinition.parse(input.definition);
      const now = this.now().toISOString();
      const workflowId = input.workflowId ?? randomUUID();
      let meta = await this.meta(workflowId);
      if (input.workflowId && (!meta || meta.deleted)) return { ok: false, head: null };
      const states = await this.states(workflowId);
      const head = headRev(states);
      if (input.expectedHead !== undefined && input.expectedHead !== head) return { ok: false, head };
      const existing = await this.revisions(workflowId);
      const rev = (existing.at(-1)?.rev ?? 0) + 1;
      const revision: WorkflowRevision = {
        workflowId,
        rev,
        hash: revisionHash({ workflowId, rev, origin: input.origin, definition }),
        policyHash: policyHash(definition.policy),
        createdAt: now,
        origin: input.origin,
        definition,
      };
      const file = path.join(this.wfDir(workflowId), 'rev', `${rev}.json`);
      await mkdir(path.dirname(file), { recursive: true });
      // Write-once: `wx` fails if the revision file already exists.
      await writeFile(file, JSON.stringify(revision, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      this.onChange({ entity: 'revision', op: 'upsert', key: `${workflowId}:${rev}`, data: revision });
      const state: RevisionState = { workflowId, rev, status: 'pending', changedAt: now };
      await this.putStates(workflowId, [...states, state], [state]);
      if (!meta) {
        meta = {
          workflowId,
          name: definition.name,
          enabled: true,
          activeRev: null,
          createdAt: now,
          updatedAt: now,
        };
      } else meta = { ...meta, updatedAt: now };
      await this.putMeta(meta);
      return { ok: true, revision };
    });
  }

  private async putStates(id: string, states: RevisionState[], changed: RevisionState[]): Promise<void> {
    await writeJsonAtomic(path.join(this.wfDir(id), 'states.json'), states);
    for (const s of changed)
      this.onChange({ entity: 'revisionState', op: 'upsert', key: `${id}:${s.rev}`, data: s });
  }

  /** Persists the result of decideRevision (states plus the active revision). */
  applyDecision(id: string, states: RevisionState[], activeRev: number | null): Promise<void> {
    return this.locked(async () => {
      const before = await this.states(id);
      const changed = states.filter((s) => {
        const b = before.find((x) => x.rev === s.rev);
        return !b || JSON.stringify(b) !== JSON.stringify(s);
      });
      await this.putStates(id, states, changed);
      const meta = await this.meta(id);
      if (meta) {
        const active = activeRev ? await this.revision(id, activeRev) : undefined;
        await this.putMeta({
          ...meta,
          activeRev,
          name: active?.definition.name ?? meta.name,
          updatedAt: this.now().toISOString(),
        });
      }
    });
  }

  /** Marks the workflow deleted and syncs a tombstone. Local files are removed. */
  deleteWorkflow(id: string): Promise<boolean> {
    return this.locked(async () => {
      const m = await this.meta(id);
      if (!m || m.deleted) return false;
      await writeJsonAtomic(path.join(this.wfDir(id), 'meta.json'), {
        ...m,
        deleted: true,
        updatedAt: this.now().toISOString(),
      });
      this.onChange({ entity: 'workflow', op: 'tombstone', key: id });
      return true;
    });
  }

  async summary(id: string): Promise<WorkflowSummary | undefined> {
    const meta = await this.meta(id);
    if (!meta || meta.deleted) return undefined;
    const states = await this.states(id);
    const head = headRev(states);
    const revs = await this.revisions(id);
    const ref = revs.find((r) => r.rev === (meta.activeRev ?? head)) ?? revs.at(-1);
    if (!ref) return undefined;
    return {
      workflowId: id,
      name: meta.name,
      enabled: meta.enabled,
      activeRev: meta.activeRev,
      eligibleRev: eligibleRev(states, meta.activeRev),
      headRev: head,
      agentId: ref.definition.agent?.id ?? null,
      nextRunAt: meta.nextRunAt ?? null,
      lastRunAt: meta.lastRunAt ?? null,
      lastRunStatus: (meta.lastRunStatus as RunStatus | null | undefined) ?? null,
      updatedAt: meta.updatedAt,
    };
  }

  private async emitSummary(id: string): Promise<void> {
    const s = await this.summary(id);
    if (s) this.onChange({ entity: 'workflow', op: 'upsert', key: id, data: s });
  }

  // ───────────── Skills (content-addressed, append-only) ─────────────

  async putSkill(name: string, files: Record<string, string>): Promise<SkillBlob> {
    const sha256 = skillHash(name, files);
    const blob: SkillBlob = { name, sha256, files };
    const file = path.join(this.home, 'skills', name, `${sha256}.json`);
    const exists = await readFile(file, 'utf8').then(
      () => true,
      () => false,
    );
    if (!exists) {
      await writeJsonAtomic(file, blob);
      this.onChange({ entity: 'skill', op: 'upsert', key: sha256, data: blob });
    }
    return blob;
  }

  async skill(name: string, sha256: string): Promise<SkillBlob | undefined> {
    const blob = await readJson(path.join(this.home, 'skills', name, `${sha256}.json`), SkillBlob);
    if (blob && skillHash(blob.name, blob.files) !== blob.sha256) return undefined;
    return blob;
  }

  // ───────────── Runs ─────────────

  async createRun(snapshot: RunSnapshot): Promise<void> {
    RunSnapshot.parse(snapshot);
    await mkdir(this.runDir(snapshot.runId), { recursive: true });
    await writeFile(
      path.join(this.runDir(snapshot.runId), 'snapshot.json'),
      JSON.stringify(snapshot, null, 2),
      {
        encoding: 'utf8',
        flag: 'wx',
      },
    );
    await this.locked(async () => {
      const file = path.join(this.wfDir(snapshot.workflowId), 'runs.json');
      const ids = (await readJson(file, z.array(z.string()))) ?? [];
      await writeJsonAtomic(file, [...ids, snapshot.runId]);
    });
  }

  async snapshot(runId: string): Promise<RunSnapshot | undefined> {
    return readJson(path.join(this.runDir(runId), 'snapshot.json'), RunSnapshot);
  }

  async runIds(workflowId: string): Promise<string[]> {
    return (await readJson(path.join(this.wfDir(workflowId), 'runs.json'), z.array(z.string()))) ?? [];
  }

  async putRun(record: WorkflowRunRecord): Promise<void> {
    WorkflowRunRecord.parse(record);
    await writeJsonAtomic(path.join(this.runDir(record.runId), 'run.json'), record);
    this.onChange({ entity: 'run', op: 'upsert', key: record.runId, data: record });
  }

  async run(runId: string): Promise<WorkflowRunRecord | undefined> {
    return readJson(path.join(this.runDir(runId), 'run.json'), WorkflowRunRecord);
  }

  async putStep(record: WorkflowStepRecord): Promise<void> {
    WorkflowStepRecord.parse(record);
    const file = path.join(this.runDir(record.runId), 'steps.json');
    await this.locked(async () => {
      const steps = (await readJson(file, z.array(WorkflowStepRecord))) ?? [];
      const i = steps.findIndex((s) => s.stepId === record.stepId && s.attempt === record.attempt);
      if (i >= 0) steps[i] = record;
      else steps.push(record);
      await writeJsonAtomic(file, steps);
    });
    this.onChange({
      entity: 'step',
      op: 'upsert',
      key: `${record.runId}:${record.stepId}:${record.attempt}`,
      data: record,
    });
  }

  async steps(runId: string): Promise<WorkflowStepRecord[]> {
    return (await readJson(path.join(this.runDir(runId), 'steps.json'), z.array(WorkflowStepRecord))) ?? [];
  }

  /** Appends to the run journal and flushes it to disk before returning (plan §4). */
  async journal(entry: WorkflowLogEntry): Promise<void> {
    const file = path.join(this.runDir(entry.runId), 'journal.jsonl');
    await mkdir(path.dirname(file), { recursive: true });
    const fh = await open(file, 'a');
    try {
      await fh.write(JSON.stringify(entry) + '\n');
      await fh.datasync();
    } finally {
      await fh.close();
    }
    this.onChange({ entity: 'log', op: 'upsert', key: `${entry.runId}:${entry.seq}`, data: entry });
  }

  async readJournal(runId: string): Promise<WorkflowLogEntry[]> {
    const raw = await readFile(path.join(this.runDir(runId), 'journal.jsonl'), 'utf8').catch(() => '');
    const out: WorkflowLogEntry[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(WorkflowLogEntry.parse(JSON.parse(line)));
      } catch {
        /* A torn last line (crash mid-write) is ignored. */
      }
    }
    return out;
  }

  /** Removes local runs beyond keepLastRuns (the cloud keeps its own copy for its retention). */
  async pruneRuns(workflowId: string, keep: number): Promise<void> {
    await this.locked(async () => {
      const file = path.join(this.wfDir(workflowId), 'runs.json');
      const ids = (await readJson(file, z.array(z.string()))) ?? [];
      if (ids.length <= keep) return;
      const drop = ids.slice(0, ids.length - keep);
      for (const id of drop) await rm(this.runDir(id), { recursive: true, force: true });
      await writeJsonAtomic(file, ids.slice(ids.length - keep));
    });
  }

  /** Deletes all local runs of a workflow and tombstones them in the cloud. */
  async deleteHistory(workflowId: string): Promise<number> {
    return this.locked(async () => {
      const file = path.join(this.wfDir(workflowId), 'runs.json');
      const ids = (await readJson(file, z.array(z.string()))) ?? [];
      for (const id of ids) {
        await rm(this.runDir(id), { recursive: true, force: true });
        this.onChange({ entity: 'run', op: 'tombstone', key: id });
      }
      await writeJsonAtomic(file, []);
      // Remembered, so a later full resync deletes them in the cloud too.
      const delFile = path.join(this.wfDir(workflowId), 'deleted-runs.json');
      const deleted = (await readJson(delFile, z.array(z.string()))) ?? [];
      await writeJsonAtomic(delFile, [...deleted, ...ids].slice(-5000));
      return ids.length;
    });
  }

  // ───────────── Agent versions validated for isolation (local only) ─────────────

  async agentValidation(agentId: string): Promise<AgentValidation | undefined> {
    const all = await readJson(
      path.join(this.home, 'workflows', 'agent-validation.json'),
      z.record(z.string(), AgentValidation),
    );
    return all?.[agentId];
  }

  setAgentValidation(agentId: string, v: AgentValidation): Promise<void> {
    return this.locked(async () => {
      const file = path.join(this.home, 'workflows', 'agent-validation.json');
      const all = (await readJson(file, z.record(z.string(), AgentValidation))) ?? {};
      all[agentId] = v;
      await writeJsonAtomic(file, all);
    });
  }

  // ───────────── Runs per day (the daily cap; independent of pruning) ─────────────

  async runsOnDay(workflowId: string, day: string): Promise<number> {
    const d = await readJson(
      path.join(this.wfDir(workflowId), 'daily.json'),
      z.object({ day: z.string(), count: z.number() }),
    );
    return d?.day === day ? d.count : 0;
  }

  countRunOnDay(workflowId: string, day: string): Promise<number> {
    return this.locked(async () => {
      const file = path.join(this.wfDir(workflowId), 'daily.json');
      const d = await readJson(file, z.object({ day: z.string(), count: z.number() }));
      const count = (d?.day === day ? d.count : 0) + 1;
      await writeJsonAtomic(file, { day, count });
      return count;
    });
  }

  // ───────────── Continuity (opt-in resume; local only, never synced) ─────────────

  async continuity(workflowId: string, stepId: string): Promise<string | undefined> {
    const all = await readJson(
      path.join(this.wfDir(workflowId), 'continuity.json'),
      z.record(z.string(), z.string()),
    );
    return all?.[stepId];
  }

  setContinuity(workflowId: string, stepId: string, sessionId: string): Promise<void> {
    return this.locked(async () => {
      const file = path.join(this.wfDir(workflowId), 'continuity.json');
      const all = (await readJson(file, z.record(z.string(), z.string()))) ?? {};
      all[stepId] = sessionId;
      await writeJsonAtomic(file, all);
    });
  }

  // ───────────── Draft ledger (idempotent draft processing, plan §5.6 step 7) ─────────────

  async ledger(draftId: string, version: number): Promise<Omit<DraftResult, 'claimToken'> | undefined> {
    const all =
      (await readJson(
        path.join(this.home, 'workflows', 'drafts-ledger.json'),
        z.record(z.string(), LedgerEntry),
      )) ?? {};
    return all[`${draftId}:${version}`]?.result as Omit<DraftResult, 'claimToken'> | undefined;
  }

  recordLedger(draftId: string, version: number, result: Omit<DraftResult, 'claimToken'>): Promise<void> {
    return this.locked(async () => {
      const file = path.join(this.home, 'workflows', 'drafts-ledger.json');
      const all = (await readJson(file, z.record(z.string(), LedgerEntry))) ?? {};
      all[`${draftId}:${version}`] = {
        result: result as Record<string, unknown>,
        at: this.now().toISOString(),
      };
      await writeJsonAtomic(file, all);
    });
  }

  /** Everything, for a full resync (plan §5.2): workflows, revisions, states, skills, runs. */
  /**
   * What changed on disk at or after `sinceMs` (file times), in the same order as `everything()`.
   * A change is written to its file first and queued for sync right after: a crash or a kill in
   * between leaves it on the PC only. The sync outbox queues these again on start (live-test
   * finding 2026-12-17: a run finished on the PC stayed "running" in the cloud).
   */
  async *changedSince(sinceMs: number): AsyncGenerator<StoreChange> {
    const newer = async (file: string) => ((await stat(file).catch(() => null))?.mtimeMs ?? 0) >= sinceMs;
    for (const id of await this.listIds()) {
      const dir = this.wfDir(id);
      const meta = await this.meta(id).catch(() => undefined);
      if (!meta) continue;
      if (meta.deleted) {
        if (await newer(path.join(dir, 'meta.json'))) yield { entity: 'workflow', op: 'tombstone', key: id };
        continue;
      }
      const revs: StoreChange[] = [];
      for (const r of await this.revisions(id)) {
        if (!(await newer(path.join(dir, 'rev', `${r.rev}.json`)))) continue;
        for (const s of r.definition.skills) {
          const blob = await this.skill(s.name, s.sha256);
          if (blob) revs.push({ entity: 'skill', op: 'upsert', key: blob.sha256, data: blob });
        }
        revs.push({ entity: 'revision', op: 'upsert', key: `${id}:${r.rev}`, data: r });
      }
      const runs: StoreChange[] = [];
      for (const runId of await this.runIds(id)) {
        const rd = this.runDir(runId);
        if ((await newer(path.join(rd, 'run.json'))) || (await newer(path.join(rd, 'steps.json')))) {
          const run = await this.run(runId);
          if (run) runs.push({ entity: 'run', op: 'upsert', key: runId, data: run });
          for (const st of await this.steps(runId))
            runs.push({ entity: 'step', op: 'upsert', key: `${runId}:${st.stepId}:${st.attempt}`, data: st });
        }
        if (await newer(path.join(rd, 'journal.jsonl')))
          for (const e of await this.readJournal(runId))
            runs.push({ entity: 'log', op: 'upsert', key: `${runId}:${e.seq}`, data: e });
      }
      const wfFiles = ['meta.json', 'states.json', 'runs.json', 'deleted-runs.json'];
      let wfChanged = revs.length > 0 || runs.length > 0;
      for (const f of wfFiles) if (!wfChanged && (await newer(path.join(dir, f)))) wfChanged = true;
      yield* revs;
      if (wfChanged) {
        for (const s of await this.states(id))
          yield { entity: 'revisionState', op: 'upsert', key: `${id}:${s.rev}`, data: s };
        const summary = await this.summary(id);
        if (summary) yield { entity: 'workflow', op: 'upsert', key: id, data: summary };
        for (const runId of (await readJson(path.join(dir, 'deleted-runs.json'), z.array(z.string()))) ?? [])
          yield { entity: 'run', op: 'tombstone', key: runId };
      }
      yield* runs;
    }
  }

  async *everything(): AsyncGenerator<StoreChange> {
    for (const id of await this.listIds()) {
      const meta = await this.meta(id).catch(() => undefined);
      if (!meta) continue;
      if (meta.deleted) {
        yield { entity: 'workflow', op: 'tombstone', key: id };
        continue;
      }
      for (const r of await this.revisions(id)) {
        yield { entity: 'revision', op: 'upsert', key: `${id}:${r.rev}`, data: r };
        for (const s of r.definition.skills) {
          const blob = await this.skill(s.name, s.sha256);
          if (blob) yield { entity: 'skill', op: 'upsert', key: blob.sha256, data: blob };
        }
      }
      for (const s of await this.states(id))
        yield { entity: 'revisionState', op: 'upsert', key: `${id}:${s.rev}`, data: s };
      const summary = await this.summary(id);
      if (summary) yield { entity: 'workflow', op: 'upsert', key: id, data: summary };
      for (const runId of (await readJson(
        path.join(this.wfDir(id), 'deleted-runs.json'),
        z.array(z.string()),
      )) ?? [])
        yield { entity: 'run', op: 'tombstone', key: runId };
      for (const runId of await this.runIds(id)) {
        const run = await this.run(runId);
        if (run) yield { entity: 'run', op: 'upsert', key: runId, data: run };
        for (const st of await this.steps(runId))
          yield { entity: 'step', op: 'upsert', key: `${runId}:${st.stepId}:${st.attempt}`, data: st };
        for (const e of await this.readJournal(runId))
          yield { entity: 'log', op: 'upsert', key: `${runId}:${e.seq}`, data: e };
      }
    }
  }
}
