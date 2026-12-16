import { decideRevision, type WorkflowDefinition } from '@pocket-agent/protocol';
import type { WorkflowStore } from '../../src/scheduler/store.js';

export function definition(over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    name: 'Daily inbox check',
    agent: { id: 'claude-code', continuity: 'fresh' },
    trigger: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Kolkata' },
    catchUp: 'skip',
    overlap: 'skip',
    instructions: '',
    skills: [],
    steps: [
      {
        kind: 'mcp',
        id: 'search',
        integration: 'gmail',
        tool: 'search_threads',
        args: { query: 'is:unread' },
      },
      { kind: 'notify', id: 'tell', title: 'Inbox', body: '{{steps.search.output.count}} unread' },
    ],
    policy: {
      paths: [],
      tools: [{ tool: 'pa_gmail.search_threads', decision: 'allow' }],
      commands: [],
      onAskTimeout: 'deny',
      askTimeoutMin: 10,
    },
    retry: { maxAttempts: 0, backoffMin: 5, retryOn: [] },
    limits: { runTimeoutMin: 30, stepTimeoutMin: 10, maxRunsPerDay: 24 },
    notify: { onSuccess: false, onFailure: true },
    memory: { keepLastRuns: 20, passPreviousResult: false },
    ...over,
  };
}

/** Creates a revision and approves it (as the PC does after the phone's approveRevision). */
export async function approved(store: WorkflowStore, def: WorkflowDefinition, workflowId?: string) {
  const c = await store.createRevision({
    ...(workflowId ? { workflowId } : {}),
    definition: def,
    origin: { kind: 'pc' },
  });
  if (!c.ok) throw new Error('create failed');
  const r = c.revision;
  const meta = (await store.meta(r.workflowId))!;
  const d = decideRevision(
    {
      states: await store.states(r.workflowId),
      activeRev: meta.activeRev,
      revisions: await store.revisions(r.workflowId),
    },
    {
      kind: 'approve',
      rev: r.rev,
      revHash: r.hash,
      policyHash: r.policyHash,
      by: { userId: 'u1' },
      at: new Date().toISOString(),
    },
  );
  if (!d.ok) throw new Error(`approve failed: ${d.error}`);
  await store.applyDecision(r.workflowId, d.states, d.activeRev);
  return r;
}
