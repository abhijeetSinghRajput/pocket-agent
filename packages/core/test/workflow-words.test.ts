import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@pocket-agent/protocol';
import {
  changeLines,
  freshStepId,
  logLine,
  permissionLines,
  plainText,
  appLabel,
  scheduleFormOf,
  scheduleText,
  sensitiveLine,
  splitRich,
  stepSummary,
  triggerOf,
  withStepPermissions,
  workflowApps,
  workflowOverview,
} from '../src/workflow-words.js';

const def = (over: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({
  name: 'Inbox check',
  agent: null,
  trigger: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'Asia/Kolkata' },
  catchUp: 'skip',
  overlap: 'skip',
  instructions: '',
  skills: [],
  steps: [
    { kind: 'mcp', id: 'search', integration: 'gmail', tool: 'search_threads', args: { query: 'is:unread' } },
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
});
const cron = (expr: string) => plainText(scheduleText({ kind: 'cron', expr, tz: 'UTC' }));

describe('schedule in words', () => {
  it('reads the common schedules', () => {
    expect(cron('0 9 * * *')).toBe('Every day at 9:00 AM');
    expect(cron('30 18 * * 1-5')).toBe('Every weekday at 6:30 PM');
    expect(cron('0 0 * * 0,6')).toBe('Every weekend day at 12:00 AM');
    expect(cron('15 7 * * 1')).toBe('Every Monday at 7:15 AM');
    expect(cron('0 8 * * 1,3,5')).toBe('Every Mon, Wed, Fri at 8:00 AM');
    expect(cron('*/15 * * * *')).toBe('Every 15 minutes');
    expect(cron('0 * * * *')).toBe('Every hour');
    expect(cron('0 */6 * * *')).toBe('Every 6 hours');
    expect(cron('0 9 1 * *')).toBe('On day 1 of every month at 9:00 AM');
    expect(cron('0 9 1 1 *')).toBe('On a custom schedule (0 9 1 1 *)');
    expect(plainText(scheduleText({ kind: 'interval', everyMin: 90 }))).toBe('Every 90 minutes');
    expect(plainText(scheduleText({ kind: 'interval', everyMin: 120 }))).toBe('Every 2 hours');
    expect(plainText(scheduleText({ kind: 'manual' }))).toBe('Only when you tap Run now');
  });
  it('marks the key part for highlighting', () => {
    expect(splitRich(scheduleText({ kind: 'cron', expr: '0 9 * * *', tz: 'UTC' }))).toEqual([
      { text: 'Every ', strong: false },
      { text: 'day', strong: true },
      { text: ' at ', strong: false },
      { text: '9:00 AM', strong: true },
    ]);
  });
  it('the editor form round-trips', () => {
    for (const t of [
      { kind: 'manual' as const },
      { kind: 'interval' as const, everyMin: 30 },
      { kind: 'cron' as const, expr: '0 9 * * *', tz: 'Asia/Kolkata' },
      { kind: 'cron' as const, expr: '30 18 * * 1-5', tz: 'UTC' },
      { kind: 'cron' as const, expr: '0 8 * * 1,3', tz: 'UTC' },
      { kind: 'cron' as const, expr: '0 9 1 * *', tz: 'UTC' },
    ])
      expect(triggerOf(scheduleFormOf(t, 'UTC'))).toEqual(t);
    expect(scheduleFormOf({ kind: 'cron', expr: '0 9 1 * *', tz: 'UTC' }, 'UTC').mode).toBe('custom');
    expect(scheduleFormOf({ kind: 'manual' }, 'Asia/Kolkata').tz).toBe('Asia/Kolkata');
  });
});

describe('a workflow in words', () => {
  it('describes steps, permissions and notes without JSON', () => {
    const o = workflowOverview(def());
    expect(plainText(o.schedule)).toBe('Every weekday at 9:00 AM');
    expect(o.zone).toBe('Asia/Kolkata time');
    expect(o.steps.map((s) => plainText(s.title))).toEqual([
      'Use gmail to search threads',
      'Notify you: Inbox',
    ]);
    expect(o.permissions).toEqual([
      { tone: 'allow', text: '**gmail**: search threads', integration: 'gmail' },
    ]);
    expect(plainText(o.sensitive.text)).toBe('Sending, deleting and sharing: always refused');
    expect(o.notes.map(plainText)).toContain('Tells you when it fails');
    expect(o.steps[1]!.detail).toBe('(count from search) unread');
  });
  it('describes every step kind', () => {
    const t = (s: WorkflowDefinition['steps'][number]) => plainText(stepSummary(s, 'Claude').title);
    expect(t({ kind: 'approval', id: 'a', message: 'Send it?' })).toBe('Ask you before going on');
    expect(t({ kind: 'agent', id: 'b', prompt: 'Summarise  my **unread**\nmail' })).toBe(
      'AI step (Claude): Summarise my unread mail',
    );
    const long = plainText(stepSummary({ kind: 'agent', id: 'b', prompt: 'x'.repeat(400) }).title);
    expect(long).toBe(`AI step: ${'x'.repeat(139)}…`);
    expect(
      t({ kind: 'condition', id: 'c', path: 'steps.search.output.count', op: 'gt', value: 0, then: 'tell' }),
    ).toBe('If search → count is more than 0');
  });
  it('puts what asks you first, and says when previews are on', () => {
    const p = def().policy;
    const lines = permissionLines({
      ...p,
      tools: [...p.tools, { tool: 'pa_gmail.send_message', decision: 'ask' }],
      commands: [{ argv: ['git', 'status'], decision: 'allow' }],
    });
    expect(lines[0]).toEqual({ tone: 'ask', text: '**gmail**: send message', integration: 'gmail' });
    expect(lines.at(-1)!.text).toBe('Run the command **git status**');
    expect(sensitiveLine({ ...p, sensitivePreview: 'on' }).tone).toBe('ask');
    expect(sensitiveLine({ ...p, sensitivePreview: 'on', sensitiveTools: 'deny' }).tone).toBe('deny');
  });
});

describe('apps by name, never by id', () => {
  const apps = workflowApps([
    { id: 'gmail_hm5888xb', name: 'Gmail', google: { signedIn: true, email: 'a@gmail.com' } },
    {
      id: 'gmail_x1tn8215',
      name: 'Gmail',
      google: null,
      identity: { display: 'b@gmail.com', kind: 'email', verified: true },
    },
    { id: 'notion', name: 'Notion', google: null },
  ]);
  it('names each connection with its account', () => {
    expect(appLabel('gmail_hm5888xb', apps)).toBe('Gmail · a@gmail.com');
    expect(appLabel('gmail_x1tn8215', apps)).toBe('Gmail · b@gmail.com');
    expect(appLabel('notion', apps)).toBe('Notion');
    expect(appLabel('gone_123', apps)).toBe('gone_123');
  });
  it('reads steps, permissions, changes and logs as sentences', () => {
    const d = def({
      steps: [{ kind: 'mcp', id: 'draft', integration: 'gmail_hm5888xb', tool: 'create_draft', args: {} }],
      policy: { ...def().policy, tools: [{ tool: 'pa_gmail_hm5888xb.create_draft', decision: 'ask' }] },
    });
    const o = workflowOverview(d, null, apps);
    expect(plainText(o.steps[0]!.title)).toBe('Use Gmail (a@gmail.com) to create draft');
    expect(o.steps[0]!.integration).toBe('gmail_hm5888xb');
    expect(plainText(o.permissions[0]!.text)).toBe('Gmail (a@gmail.com): create draft');
    expect(o.permissions[0]!.integration).toBe('gmail_hm5888xb');
    const log = logLine('gateway.call', { tool: 'pa_gmail_hm5888xb.create_draft', ran: true }, apps);
    expect(plainText(log.text)).toBe('Used Gmail (a@gmail.com): create draft');
    expect(log.integration).toBe('gmail_hm5888xb');
    expect(log.call).toEqual({ app: 'Gmail', action: 'create draft', account: 'a@gmail.com', problem: null });
    expect(
      plainText(
        permissionLines({ ...d.policy, tools: [{ tool: 'pa_workspace.*', decision: 'allow' }] })[0]!.text,
      ),
    ).toBe('Files on this PC: anything');
  });
});

describe('what changed', () => {
  it('lists only the sections that changed, in words', () => {
    const a = def();
    expect(changeLines(a, def())).toEqual([]);
    const b = def({
      name: 'Inbox check v2',
      trigger: { kind: 'cron', expr: '0 10 * * *', tz: 'Asia/Kolkata' },
      steps: [...a.steps, { kind: 'approval', id: 'ok', message: 'Go?' }],
      policy: { ...a.policy, sensitivePreview: 'on' },
    });
    const lines = changeLines(a, b);
    expect(lines.map((l) => l.label)).toEqual(['Name', 'Schedule', 'Steps', 'Permissions']);
    expect(plainText(lines[1]!.before!)).toBe('Every weekday at 9:00 AM');
    expect(plainText(lines[1]!.after)).toBe('Every day at 10:00 AM');
    expect(plainText(lines[2]!.after)).toBe('3 steps (1 added)');
    expect(plainText(lines[3]!.after)).toContain('sensitive tools changed');
  });
});

describe('a run in words', () => {
  it('turns log entries into sentences', () => {
    const t = (k: string, d: unknown) => plainText(logLine(k, d).text);
    expect(t('run.started', { rev: 2 })).toBe('Run started on revision 2');
    expect(t('gateway.call', { tool: 'pa_gmail.search_threads', ran: true, decision: 'allow' })).toBe(
      'Used gmail: search threads',
    );
    expect(
      t('gateway.call', { tool: 'pa_gmail.send_message', ran: false, decision: 'ask', detail: 'deny' }),
    ).toBe('Asked you about gmail: send message: you denied it');
    expect(logLine('gateway.call', { tool: 'pa_x.y', ran: false, decision: 'deny' }).tone).toBe('bad');
    // The PC's file tools note what they did; that is not a failure. A non-zero exit is.
    const ran = (detail: string) =>
      logLine('gateway.call', { tool: 'pa_workspace.run_command', ran: true, decision: 'allow', detail })
        .tone;
    expect(ran('python (allowed command 1) → exit 0')).toBe('ok');
    expect(ran('notes/today.md (120 bytes)')).toBe('ok');
    expect(ran('python (allowed command 1) → exit 2')).toBe('bad');
    expect(ran('tool error')).toBe('bad');
    expect(ran('failed')).toBe('bad');
    expect(t('step.ended', { stepId: 'send', status: 'failed', failureCode: 'step_failed' })).toBe(
      'Step send failed: step failed',
    );
    expect(t('run.ended', { status: 'succeeded' })).toBe('Run finished');
    expect(t('transport.end', {})).toBe('Transport end');
  });
});

describe('editing helpers', () => {
  it('gives new steps free ids and adds missing permissions only', () => {
    expect(freshStepId('notify', [{ id: 'notify' }, { id: 'notify-2' }])).toBe('notify-3');
    const d = def({
      steps: [
        ...def().steps,
        { kind: 'mcp', id: 'send', integration: 'gmail', tool: 'send_message', args: {} },
        { kind: 'mcp', id: 'labels', integration: 'gmail', tool: 'list_labels', args: {} },
      ],
    });
    const out = withStepPermissions(d);
    expect(out.policy.tools).toEqual([
      { tool: 'pa_gmail.search_threads', decision: 'allow' },
      { tool: 'pa_gmail.send_message', decision: 'ask' },
      { tool: 'pa_gmail.list_labels', decision: 'allow' },
    ]);
    expect(withStepPermissions(out)).toBe(out);
    // The PC's own flag wins over the name guess.
    expect(withStepPermissions(d, () => true).policy.tools[1]).toEqual({
      tool: 'pa_gmail.send_message',
      decision: 'allow',
    });
  });
});
