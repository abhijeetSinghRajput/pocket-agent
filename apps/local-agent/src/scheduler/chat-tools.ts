import path from 'node:path';
import {
  headRev,
  ProviderId,
  type ArgvPattern,
  type DraftError,
  type RunPolicy,
  type ToolRule,
  type WorkflowDefinition,
} from '@pocket-agent/protocol';
import { validateDefinition } from './drafts.js';
import type { WorkflowStore } from './store.js';

/**
 * Workflows from a chat (docs/workflow-ai-first-plan.md): the tools an agent gets on Pocket Agent's own server
 * (`pocket_agent`) to turn what the user asked for into a workflow.
 *
 * What an agent can do: write a new workflow or a new revision of one, and list them. What it can't: approve,
 * enable, run, cancel or delete. A workflow it writes is a *pending* revision with the same checks as a draft from
 * the app; nothing runs until the user approves it in the app (phone or web), exactly as before.
 *
 * The agent describes the workflow in simple terms (a schedule, a task, the tools it needs). The PC builds the full
 * definition: one AI step, a policy that names each tool, and safe defaults. Whether a tool runs without asking is
 * decided here from what the tool is, not from what the agent asks for: reads and private writes may run without
 * asking (when the user approves the workflow); anything else asks with a preview.
 */

export interface ChatToolsDeps {
  store: WorkflowStore;
  allowedPath(p: string): Promise<boolean>;
  integrationIds(agentId: string | null): Promise<string[]>;
  toolInfo(
    id: string,
    name: string,
  ): Promise<{
    exists: boolean;
    read: boolean;
    sensitive: boolean;
    privateWrite: boolean;
    tools: string[];
  } | null>;
  account(id: string): { name: string; account: string | null } | null;
  workflowsEnabled(): Promise<boolean>;
  /**
   * Why this agent can't run scheduled steps on this PC yet (shown to the user), or null when it can. Its
   * workflows are still saved and approvable; runs are blocked with this reason until it can.
   */
  readiness?: (agent: ProviderId) => Promise<string | null>;
  timeZone?: () => string;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/** At most this many workflows an AI wrote may wait for review at once (a steered agent can't flood the app). */
export const MAX_PENDING_FROM_CHAT = 5;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const text = (t: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError } : {}),
});

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const SCHEDULE_SCHEMA = {
  type: 'object',
  description:
    'When it runs. daily/weekdays/weekly use time (24-hour HH:MM); weekly also days. Use cron only for anything else.',
  properties: {
    type: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'every', 'cron', 'manual'] },
    time: { type: 'string', description: 'HH:MM, 24-hour, e.g. "21:00".' },
    days: { type: 'array', items: { type: 'string', enum: [...DAYS] } },
    everyMinutes: { type: 'integer', minimum: 5, description: 'For type "every".' },
    cron: { type: 'string', description: 'Five fields: minute hour day month weekday. For type "cron".' },
    timezone: {
      type: 'string',
      description: "IANA time zone, e.g. Asia/Kolkata. Leave it out to use this PC's time zone.",
    },
  },
  required: ['type'],
  additionalProperties: false,
};

const SPEC_PROPERTIES = {
  name: { type: 'string', description: 'Short name the user will recognise, e.g. "Evening mail digest".' },
  schedule: SCHEDULE_SCHEMA,
  task: {
    type: 'string',
    description:
      'Complete instructions for the AI that runs unattended each time: what to read, how to decide what matters, what to create where (exact calendar, Notion parent page id, account), how to avoid duplicates, and what to report at the end. Write it so it works without the user or this chat.',
  },
  tools: {
    type: 'array',
    description:
      'Every app tool the run needs, as you see it in this chat (e.g. "mcp__pa_gmail_ab12__search_threads" or "pa_gmail_ab12.search_threads"). Only Pocket Agent connections (pa_…). Pocket Agent decides which ones run without asking. Leave it empty when the run only works with files and commands.',
    items: { type: 'string' },
  },
  folders: {
    type: 'array',
    description:
      'Folders on this PC the run works in (absolute paths), when the task reads or writes files there. The run gets file tools (read, list, search, write, edit) inside these folders only. Without folders the run has no file access at all.',
    items: { type: 'string' },
  },
  commands: {
    type: 'array',
    description:
      'Programs the run may start inside its first folder, each as an argv pattern: exact words, "*" for any one argument, "..." last for any further arguments. E.g. ["python", "run.py", "..."] lets it run `python run.py <anything>`. A script must be named (no `python -c`, no shells like cmd or powershell). Needs folders.',
    items: { type: 'array', items: { type: 'string' }, minItems: 1 },
  },
  agent: {
    type: 'string',
    enum: [...ProviderId.options],
    description:
      "Which agent installed on this PC runs it. Leave it out to use this chat's agent (the usual choice); set it only when the user asks for another one.",
  },
  notifyWhenDone: {
    type: 'boolean',
    description: "Send the run's result to the user's phone each time (default true).",
  },
  runIfMissed: {
    type: 'boolean',
    description: 'If the PC was off at the time, run once when it is back (default false).',
  },
};

export const CHAT_TOOL_DEFINITIONS = [
  {
    name: 'create_workflow',
    title: 'Create a scheduled workflow',
    description:
      'Create a workflow that runs on the user\'s PC on a schedule, with an AI step that uses connected apps (mail, calendar, notes…). Use it when the user asks for something recurring ("every day at 9…"). Ask the user only what you can\'t work out (which account, where to save). The user then approves it in the Pocket Agent app; nothing runs before that. Returns a plain summary to show the user.',
    inputSchema: {
      type: 'object',
      properties: SPEC_PROPERTIES,
      required: ['name', 'schedule', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_workflow',
    title: 'Change a workflow',
    description:
      'Change a workflow you or the user made (from list_workflows): send the complete new version. It waits for the user to approve it again; the current version keeps running until then.',
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' }, ...SPEC_PROPERTIES },
      required: ['workflowId', 'name', 'schedule', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_workflows',
    title: 'List workflows',
    description:
      'The workflows on this PC: schedule, whether each is approved and active, waiting for approval, its task and tools, and its last run.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const;

export const CHAT_TOOL_NAMES: ReadonlySet<string> = new Set(CHAT_TOOL_DEFINITIONS.map((d) => d.name));

interface Spec {
  name: string;
  schedule: {
    type: string;
    time?: string;
    days?: string[];
    everyMinutes?: number;
    cron?: string;
    timezone?: string;
  };
  task: string;
  tools?: string[];
  folders?: string[];
  commands?: string[][];
  notifyWhenDone?: boolean;
  runIfMissed?: boolean;
}

/** "mcp__pa_gmail_ab12__search_threads", "pa_gmail_ab12__search_threads", "pa_gmail_ab12.search_threads" → parts. */
export function parseToolName(raw: string): { id: string; tool: string } | null {
  let s = raw.trim().replace(/^mcp__/, '');
  if (!s.startsWith('pa_')) s = `pa_${s}`;
  const m = /^pa_([a-z0-9_]+?)(?:__|\.)([A-Za-z0-9_-]+)$/.exec(s);
  return m ? { id: m[1]!, tool: m[2]! } : null;
}

function cronFor(s: Spec['schedule']): { trigger: WorkflowDefinition['trigger'] } | { error: string } {
  const tz = s.timezone;
  const time = () => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.time ?? '');
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    return { h: Number(m[1]), m: Number(m[2]) };
  };
  switch (s.type) {
    case 'manual':
      return { trigger: { kind: 'manual' } };
    case 'every':
      if (!Number.isInteger(s.everyMinutes)) return { error: 'schedule.everyMinutes is needed for "every".' };
      return { trigger: { kind: 'interval', everyMin: s.everyMinutes! } };
    case 'cron':
      if (!s.cron) return { error: 'schedule.cron is needed for "cron".' };
      return { trigger: { kind: 'cron', expr: s.cron.trim(), tz: tz! } };
    case 'daily':
    case 'weekdays':
    case 'weekly': {
      const t = time();
      if (!t) return { error: 'schedule.time must be HH:MM (24-hour), e.g. "21:00".' };
      let dow = '*';
      if (s.type === 'weekdays') dow = '1-5';
      if (s.type === 'weekly') {
        const idx = (s.days ?? []).map((d) =>
          DAYS.indexOf(d.toLowerCase().slice(0, 3) as (typeof DAYS)[number]),
        );
        if (!idx.length || idx.some((i) => i < 0))
          return { error: 'schedule.days is needed for "weekly" (e.g. ["mon"]).' };
        dow = [...new Set(idx)].sort().join(',');
      }
      return { trigger: { kind: 'cron', expr: `${t.m} ${t.h} * * ${dow}`, tz: tz! } };
    }
    default:
      return { error: 'schedule.type must be daily, weekdays, weekly, every, cron or manual.' };
  }
}

function runsPerDay(trigger: WorkflowDefinition['trigger']): number {
  if (trigger.kind === 'interval') return Math.min(288, Math.max(1, Math.ceil((24 * 60) / trigger.everyMin)));
  return 24;
}

/** The plain-language schedule ("every day at 21:00 (Asia/Kolkata)"). */
export function scheduleText(trigger: WorkflowDefinition['trigger']): string {
  if (trigger.kind === 'manual') return 'only when you tap Run now';
  if (trigger.kind === 'interval') return `every ${trigger.everyMin} minutes`;
  const [mi, ho, dm, mo, dw] = trigger.expr.split(/\s+/);
  const simple = /^\d+$/.test(mi ?? '') && /^\d+$/.test(ho ?? '') && dm === '*' && mo === '*';
  if (!simple) return `on the schedule "${trigger.expr}" (${trigger.tz})`;
  const at = `${ho!.padStart(2, '0')}:${mi!.padStart(2, '0')}`;
  const names: Record<string, string> = {
    '0': 'Sun',
    '1': 'Mon',
    '2': 'Tue',
    '3': 'Wed',
    '4': 'Thu',
    '5': 'Fri',
    '6': 'Sat',
    '7': 'Sun',
  };
  const days =
    dw === '*'
      ? 'every day'
      : dw === '1-5'
        ? 'on weekdays'
        : /^[0-7](,[0-7])*$/.test(dw ?? '')
          ? `every ${dw!
              .split(',')
              .map((d) => names[d])
              .join(', ')}`
          : `on days "${dw}"`;
  return `${days} at ${at} (${trigger.tz})`;
}

export class WorkflowChatTools {
  constructor(private readonly deps: ChatToolsDeps) {}

  definitions(): readonly object[] {
    return CHAT_TOOL_DEFINITIONS;
  }

  handles(name: string): boolean {
    return CHAT_TOOL_NAMES.has(name);
  }

  async call(agent: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      if (name === 'list_workflows') return text(await this.list());
      if (name === 'create_workflow') return await this.save(agent, null, args);
      if (name === 'update_workflow') {
        const id = typeof args['workflowId'] === 'string' ? args['workflowId'] : '';
        if (!id) return text('workflowId is needed (from list_workflows).', true);
        return await this.save(agent, id, args);
      }
      return text('Unknown tool.', true);
    } catch (err) {
      this.deps.log?.('warn', `workflow chat tool ${name}: ${(err as Error).message}`);
      return text(`Could not do that: ${(err as Error).message.slice(0, 300)}`, true);
    }
  }

  // ───────────── Building a definition ─────────────

  private async build(
    args: Record<string, unknown>,
    runner: ProviderId,
  ): Promise<{ def: WorkflowDefinition; notes: string[] } | { errors: string[] }> {
    const spec = args as unknown as Spec;
    const errors: string[] = [];
    const name = typeof spec.name === 'string' ? spec.name.trim() : '';
    const task = typeof spec.task === 'string' ? spec.task.trim() : '';
    if (!name) errors.push('name is needed.');
    if (!task) errors.push('task is needed: the instructions the AI follows on each run.');
    if (!spec.schedule || typeof spec.schedule !== 'object') errors.push('schedule is needed.');
    const toolList = Array.isArray(spec.tools) ? spec.tools : [];
    const folderList = Array.isArray(spec.folders) ? spec.folders : [];
    const commandList = Array.isArray(spec.commands) ? spec.commands : [];
    if (!toolList.length && !folderList.length)
      errors.push('tools (or folders) is needed: everything the run uses.');
    if (errors.length) return { errors };

    const tz =
      spec.schedule.timezone?.trim() ||
      this.deps.timeZone?.() ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      'UTC';
    const sched = cronFor({ ...spec.schedule, timezone: tz });
    if ('error' in sched) return { errors: [sched.error] };

    const allowedIds = new Set(await this.deps.integrationIds(runner));
    const rules: ToolRule[] = [];
    const seen = new Set<string>();
    const notes: string[] = [];
    let anyAsk = false;
    for (const raw of toolList.slice(0, 60)) {
      if (typeof raw !== 'string') continue;
      const parsed = parseToolName(raw);
      if (!parsed) {
        errors.push(`"${raw}" is not a Pocket Agent connection tool (pa_<connection>.<tool>).`);
        continue;
      }
      if (parsed.id === 'workspace') continue; // file tools come with `folders`
      if (parsed.id === 'workflow') {
        errors.push(`"${raw}": workflow tools can't be added from a chat.`);
        continue;
      }
      const ref = `pa_${parsed.id}.${parsed.tool}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      if (!allowedIds.has(parsed.id)) {
        errors.push(
          `${parsed.id} is not connected on this PC, or not allowed for workflows (check the MCP tab).`,
        );
        continue;
      }
      const info = await this.deps.toolInfo(parsed.id, parsed.tool);
      if (!info) {
        errors.push(`${parsed.id} is not connected on this PC.`);
        continue;
      }
      if (!info.exists) {
        errors.push(
          `${parsed.id} has no tool "${parsed.tool}". Its tools: ${info.tools.slice(0, 40).join(', ')}${info.tools.length > 40 ? ', …' : ''}.`,
        );
        continue;
      }
      // Decided by what the tool is, never by the agent: reads and private writes may run without asking.
      const decision: ToolRule['decision'] =
        (info.read && !info.sensitive) || info.privateWrite ? 'allow' : 'ask';
      // A private write still asks (with a preview) whenever its arguments leave the user's own account.
      anyAsk ||= decision === 'ask' || info.privateWrite;
      if (info.privateWrite && info.sensitive)
        notes.push(
          `${ref} runs without asking only while it stays private (for an event: no guests, your primary calendar); otherwise each use asks with a preview.`,
        );
      else if (info.sensitive)
        notes.push(
          `${ref} is sensitive (it sends, shares or deletes): each use will ask the user with a preview.`,
        );
      else if (decision === 'ask')
        notes.push(`${ref} changes data: each use will ask the user with a preview.`);
      rules.push({ tool: ref as ToolRule['tool'], decision });
    }
    // Folders: the run's own file tools, inside them only (checked again on every call).
    const paths: string[] = [];
    for (const raw of folderList.slice(0, 8)) {
      const p = typeof raw === 'string' ? raw.trim() : '';
      if (!p || !path.isAbsolute(p)) {
        errors.push(`folders: "${String(raw)}" must be an absolute path.`);
        continue;
      }
      if (!(await this.deps.allowedPath(p))) {
        errors.push(`folders: ${p} is not a folder the phone may use on this PC.`);
        continue;
      }
      if (!paths.includes(p)) paths.push(p);
    }
    const commands: ArgvPattern[] = [];
    for (const raw of commandList.slice(0, 20)) {
      const problem = commandProblem(raw);
      if (problem) errors.push(`commands: ${problem}`);
      else commands.push({ argv: raw.map((a) => a.trim()), decision: 'allow' });
    }
    if (commands.length && !paths.length) errors.push('commands need folders: they run in the first folder.');
    if (errors.length) return { errors };
    if (!rules.length && !paths.length)
      return { errors: ['tools (or folders) is needed: everything the run uses.'] };
    if (paths.length) {
      for (const tool of ['read', 'list', 'search', 'write', 'edit'])
        rules.push({ tool: `pa_workspace.${tool}` as ToolRule['tool'], decision: 'allow' });
      notes.push(`It works in ${paths.join(', ')}: it can read and change files there, nowhere else.`);
    }
    if (commands.length) {
      rules.push({ tool: 'pa_workspace.run_command' as ToolRule['tool'], decision: 'allow' });
      notes.push(`It may run only: ${commands.map((c) => c.argv.join(' ')).join('; ')}.`);
    }

    const policy: RunPolicy = {
      paths,
      tools: rules,
      commands,
      onAskTimeout: 'deny',
      askTimeoutMin: 30,
      sensitiveTools: 'ask',
      // Writes that aren't private can only be approved with a preview of what they do; without one they'd be refused.
      sensitivePreview: anyAsk ? 'on' : 'off',
    };
    const def: WorkflowDefinition = {
      name: name.slice(0, 80),
      agent: { id: runner, continuity: 'fresh' },
      trigger: sched.trigger,
      catchUp: spec.runIfMissed === true ? 'once' : 'skip',
      overlap: 'skip',
      instructions: '',
      skills: [],
      steps: [{ kind: 'agent', id: 'main', prompt: task }],
      policy,
      retry: { maxAttempts: 0, backoffMin: 10, retryOn: [] },
      limits: { runTimeoutMin: 30, stepTimeoutMin: 25, maxRunsPerDay: runsPerDay(sched.trigger) },
      notify: { onSuccess: spec.notifyWhenDone !== false, onFailure: true },
      memory: { keepLastRuns: 30, passPreviousResult: false },
    };
    return { def, notes };
  }

  private async save(
    agent: string,
    workflowId: string | null,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const { store } = this.deps;
    // The agent that set it up runs it (the user's own, already signed in), unless they named another.
    const asked = ProviderId.safeParse(args['agent']);
    const own = ProviderId.safeParse(agent);
    const runner: ProviderId = asked.success ? asked.data : own.success ? own.data : 'claude-code';
    const built = await this.build(args, runner);
    if ('errors' in built)
      return text(`Not saved. Fix these and call again:\n- ${built.errors.join('\n- ')}`, true);

    const checked = await validateDefinition(this.deps, built.def, { kind: 'pc' });
    if (!checked.def) return text(`Not saved. ${formatErrors(checked.errors)}`, true);

    let expectedHead: number | null | undefined;
    if (workflowId) {
      const meta = await store.meta(workflowId);
      if (!meta || meta.deleted) return text('No such workflow on this PC (see list_workflows).', true);
      expectedHead = headRev(await store.states(workflowId));
    } else if ((await this.pendingCount()) >= MAX_PENDING_FROM_CHAT)
      return text(
        `Not saved: ${MAX_PENDING_FROM_CHAT} workflows are already waiting for the user's review. Ask them to approve or reject those in the Pocket Agent app first.`,
        true,
      );

    const created = await store.createRevision({
      ...(workflowId ? { workflowId, expectedHead } : {}),
      definition: checked.def,
      origin: { kind: 'pc' },
    });
    if (!created.ok) return text('The workflow changed meanwhile. Call list_workflows and try again.', true);
    this.deps.log?.(
      'info',
      `workflow ${created.revision.workflowId} rev ${created.revision.rev} written from a ${agent} chat (pending approval)`,
    );
    const enabled = await this.deps.workflowsEnabled();
    return text(
      [
        `Saved "${checked.def.name}" (workflow ${created.revision.workflowId}, version ${created.revision.rev}). It is waiting for the user's approval; nothing runs before that.`,
        '',
        'Show the user this summary in your own words:',
        this.summary(checked.def),
        ...(built.notes.length ? ['', ...built.notes] : []),
        '',
        "Tell them: open the notification on the phone (or Workflows in the Pocket Agent app or web dashboard) and tap Approve. You can't approve it yourself.",
        ...(await (async () => {
          const problem = await this.deps.readiness?.(runner);
          return problem
            ? [
                '',
                `Also tell them plainly: it is saved and can be approved, but its runs are blocked for now. ${problem} If Claude Code is installed on this PC, it can run this workflow instead: call update_workflow with agent "claude-code" if they want that.`,
              ]
            : [];
        })()),
        ...(enabled
          ? []
          : [
              '',
              'Also tell them: scheduled workflows are turned off on this PC. To turn them on, they run `pocket-agent workflows enable` on the PC once.',
            ]),
      ].join('\n'),
    );
  }

  private async pendingCount(): Promise<number> {
    let n = 0;
    for (const m of await this.deps.store.listMeta()) {
      if (m.deleted) continue;
      const states = await this.deps.store.states(m.workflowId);
      if (states.some((s) => s.status === 'pending')) n++;
    }
    return n;
  }

  // ───────────── Plain text ─────────────

  private appLabel(id: string): string {
    const a = this.deps.account(id);
    if (!a) return id;
    return a.account ? `${a.name} (${a.account})` : a.name;
  }

  /** A plain description of a definition (also what list_workflows shows). */
  summary(def: WorkflowDefinition): string {
    const byApp = (decision: 'allow' | 'ask') => {
      const groups = new Map<string, string[]>();
      for (const r of def.policy.tools.filter((t) => t.decision === decision)) {
        const p = parseToolName(r.tool);
        if (!p || p.id === 'workspace') continue; // folders and commands have their own lines
        const list = groups.get(p.id) ?? [];
        list.push(p.tool.replace(/^notion-/, '').replace(/[-_]+/g, ' '));
        groups.set(p.id, list);
      }
      return [...groups].map(([id, tools]) => `${this.appLabel(id)}: ${tools.join(', ')}`);
    };
    const free = byApp('allow');
    const asks = byApp('ask');
    const ai = def.steps.filter((s) => s.kind === 'agent');
    return [
      `• When: ${scheduleText(def.trigger)}${def.catchUp === 'once' ? ', or once when the PC is back if it was off' : ''}.`,
      ...ai.map(
        (s) => `• What the AI does: ${s.prompt.length > 600 ? `${s.prompt.slice(0, 600)}…` : s.prompt}`,
      ),
      ...(def.policy.paths.length
        ? [`• Works in: ${def.policy.paths.join(', ')} (reads and changes files there only).`]
        : []),
      ...(def.policy.commands.length
        ? [`• May run: ${def.policy.commands.map((c) => c.argv.join(' ')).join('; ')}.`]
        : []),
      ...(free.length ? [`• Without asking: ${free.join('; ')}.`] : []),
      ...(asks.length ? [`• Asks you first, with a preview: ${asks.join('; ')}.`] : []),
      '• Never without asking: sending, sharing, deleting, or invitations.',
      `• Tells you: ${def.notify.onSuccess ? 'the result of each run, and ' : ''}when a run fails.`,
    ].join('\n');
  }

  private async list(): Promise<string> {
    const { store } = this.deps;
    const out: string[] = [];
    for (const m of await store.listMeta()) {
      if (m.deleted) continue;
      const states = await store.states(m.workflowId);
      const revs = await store.revisions(m.workflowId);
      const head = headRev(states);
      const shown = revs.find((r) => r.rev === head) ?? revs.at(-1);
      if (!shown) continue;
      const pending = states.some((s) => s.status === 'pending');
      const state = m.activeRev
        ? `approved (version ${m.activeRev})${m.enabled ? '' : ', turned off'}${pending ? '; a newer version waits for approval' : ''}`
        : pending
          ? 'waiting for approval'
          : 'not approved';
      const def = shown.definition;
      out.push(
        [
          `${def.name} — workflowId ${m.workflowId}; ${state}.`,
          this.summary(def),
          `• Tools: ${def.policy.tools.map((t) => t.tool).join(', ') || 'none'}`,
          ...(m.lastRunAt ? [`• Last run: ${m.lastRunAt} (${m.lastRunStatus ?? 'unknown'})`] : []),
          ...(def.steps.some((s) => s.kind !== 'agent')
            ? [
                '• Has app-made steps: change it in the Pocket Agent app (update_workflow replaces all steps with one AI step).',
              ]
            : []),
        ].join('\n'),
      );
    }
    return out.length ? out.join('\n\n') : 'No workflows on this PC yet.';
  }
}

/** Programs that would run any code given to them: never allowed from a chat. */
const SHELLS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'fish',
  'wsl',
  'env',
  'sudo',
  'runas',
]);
/** Interpreters: allowed only with a named script (not -c / -e code, not any file). */
const INTERPRETERS = new Set([
  'python',
  'python3',
  'py',
  'node',
  'deno',
  'bun',
  'ruby',
  'perl',
  'php',
  'pythonw',
]);

/** Why an argv pattern from a chat can't be allowed (null: it can). */
export function commandProblem(raw: unknown): string | null {
  if (!Array.isArray(raw) || !raw.length || !raw.every((a) => typeof a === 'string' && a.trim()))
    return 'each command is a list of words, e.g. ["python", "run.py", "..."].';
  const argv = (raw as string[]).map((a) => a.trim());
  const shown = argv.join(' ');
  if (argv.length > 30 || argv.some((a) => a.length > 200)) return `${shown}: too long.`;
  if (argv.slice(0, -1).includes('...')) return `${shown}: "..." may only come last.`;
  const program = argv[0]!;
  if (program === '*' || program === '...') return `${shown}: name the program.`;
  const base = path
    .basename(program)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, '');
  if (SHELLS.has(base)) return `${shown}: shells can't be allowed (they run anything).`;
  if (INTERPRETERS.has(base)) {
    const script = argv[1];
    if (!script || script === '*' || script === '...' || script.startsWith('-'))
      return `${shown}: name the script it runs (e.g. ["${program}", "run.py", "..."]).`;
  }
  return null;
}

function formatErrors(errors: DraftError[]): string {
  return errors
    .map((e) => `${e.path}: ${e.message}`)
    .join('; ')
    .slice(0, 1500);
}
