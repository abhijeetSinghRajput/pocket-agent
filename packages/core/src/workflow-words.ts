import type { IntegrationMirror, WorkflowDefinition } from '@pocket-agent/protocol';
import { sensitiveToolMode } from '@pocket-agent/protocol';

/**
 * Workflows in plain words, shared by the web dashboard and the phone app: what a workflow does,
 * when it runs, what it may do, what changed between two revisions, and what a run did.
 *
 * Text may mark its key parts with `**…**`; the apps render those parts highlighted (`splitRich`).
 * Nothing here is shown as JSON: the raw definition stays behind "Technical details".
 */
export type Rich = string;

type Trigger = WorkflowDefinition['trigger'];
type Step = WorkflowDefinition['steps'][number];
type Policy = WorkflowDefinition['policy'];

/** `**a** b` → [{a, strong}, { b}]. */
export function splitRich(text: Rich): Array<{ text: string; strong: boolean }> {
  return text
    .split('**')
    .map((part, i) => ({ text: part, strong: i % 2 === 1 }))
    .filter((p) => p.text !== '');
}
export const plainText = (text: Rich): string => text.split('**').join('');
const hi = (s: string | number) => `**${String(s).split('**').join('')}**`;

// ───────────── Schedule ─────────────

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "09:05" / (9, 5) → "9:05 AM". */
export function clock12(hour: number, minute: number): string {
  const h = ((hour + 11) % 12) + 1;
  return `${h}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

const int = (s: string | undefined, min: number, max: number): number | null => {
  if (s === undefined || !/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
};

/** "1-5" / "1,3,5" / "0" → day numbers (0 = Sunday), or null when it is something else. */
function cronDays(field: string): number[] | null {
  if (field === '*') return [];
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a > b || b > 7) return null;
      for (let d = a; d <= b; d++) out.add(d % 7);
    } else if (/^\d$/.test(part) && Number(part) <= 7) out.add(Number(part) % 7);
    else return null;
  }
  return [...out].sort((a, b) => a - b);
}

const everyN = (n: number, unit: string) => (n === 1 ? `Every ${hi(unit)}` : `Every ${hi(`${n} ${unit}s`)}`);

function minutesText(everyMin: number): Rich {
  if (everyMin % 1440 === 0) return everyN(everyMin / 1440, 'day');
  if (everyMin % 60 === 0) return everyN(everyMin / 60, 'hour');
  return everyN(everyMin, 'minute');
}

/** When a workflow runs: "Every weekday at **9:00 AM**". The time zone is separate (`scheduleZone`). */
export function scheduleText(trigger: Trigger): Rich {
  if (trigger.kind === 'manual') return `Only when you tap ${hi('Run now')}`;
  if (trigger.kind === 'interval') return minutesText(trigger.everyMin);
  const f = trigger.expr.trim().split(/\s+/);
  const custom = `On a custom schedule (${hi(trigger.expr.trim())})`;
  if (f.length !== 5) return custom;
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  if (month !== '*') return custom;
  const m = int(min, 0, 59);
  const h = int(hour, 0, 23);
  const days = cronDays(dow);
  if (dom === '*' && days) {
    if (m !== null && h !== null) {
      const at = `at ${hi(clock12(h, m))}`;
      if (days.length === 0 || days.length === 7) return `Every ${hi('day')} ${at}`;
      if (days.join() === '1,2,3,4,5') return `Every ${hi('weekday')} ${at}`;
      if (days.join() === '0,6') return `Every ${hi('weekend')} day ${at}`;
      const names = days.length === 1 ? DAYS[days[0]!]! : days.map((d) => DAYS_SHORT[d]).join(', ');
      return `Every ${hi(names)} ${at}`;
    }
    if (days.length === 0) {
      if (min === '*' && hour === '*') return `Every ${hi('minute')}`;
      const stepMin = /^\*\/(\d{1,2})$/.exec(min);
      if (stepMin && hour === '*') return everyN(Number(stepMin[1]), 'minute');
      if (m !== null && hour === '*') return `Every ${hi('hour')}${m ? ` at ${hi(`${m} min`)} past` : ''}`;
      const stepHour = /^\*\/(\d{1,2})$/.exec(hour);
      if (m !== null && stepHour) return everyN(Number(stepHour[1]), 'hour');
    }
    return custom;
  }
  const d = int(dom, 1, 31);
  if (d !== null && dow === '*' && m !== null && h !== null)
    return `On day ${hi(d)} of every month at ${hi(clock12(h, m))}`;
  return custom;
}

/** The schedule's time zone, for a small note beside it ("Asia/Kolkata time"); null when it has none. */
export function scheduleZone(trigger: Trigger): string | null {
  return trigger.kind === 'cron' ? `${trigger.tz.replace(/_/g, ' ')} time` : null;
}

// ───────────── Schedule form (the editor) ─────────────

export type ScheduleMode = 'manual' | 'daily' | 'weekdays' | 'weekly' | 'interval' | 'custom';
export interface ScheduleForm {
  mode: ScheduleMode;
  /** "HH:MM", 24-hour (daily, weekdays, weekly). */
  time: string;
  /** 0 = Sunday (weekly). */
  days: number[];
  everyMin: number;
  /** The cron expression as typed (custom). */
  expr: string;
  tz: string;
}
export const SCHEDULE_MODES: Array<{ id: ScheduleMode; label: string }> = [
  { id: 'manual', label: 'Manual' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Chosen days' },
  { id: 'interval', label: 'Repeating' },
  { id: 'custom', label: 'Custom' },
];
/** Minutes the "Repeating" choice offers (the PC accepts 5 minutes or more). */
export const INTERVAL_CHOICES = [5, 15, 30, 60, 120, 360, 720, 1440];
export const intervalLabel = (everyMin: number) => plainText(minutesText(everyMin));

const hhmm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

export function scheduleFormOf(trigger: Trigger, defaultTz: string): ScheduleForm {
  const base: ScheduleForm = {
    mode: 'manual',
    time: '09:00',
    days: [1],
    everyMin: 60,
    expr: '0 9 * * *',
    tz: defaultTz,
  };
  if (trigger.kind === 'manual') return base;
  if (trigger.kind === 'interval') return { ...base, mode: 'interval', everyMin: trigger.everyMin };
  const form = { ...base, expr: trigger.expr.trim(), tz: trigger.tz };
  const f = form.expr.split(/\s+/);
  const m = int(f[0], 0, 59);
  const h = int(f[1], 0, 23);
  const days = f.length === 5 ? cronDays(f[4]!) : null;
  if (f.length !== 5 || m === null || h === null || f[2] !== '*' || f[3] !== '*' || !days)
    return { ...form, mode: 'custom' };
  const time = hhmm(h, m);
  if (days.length === 0 || days.length === 7) return { ...form, mode: 'daily', time };
  if (days.join() === '1,2,3,4,5') return { ...form, mode: 'weekdays', time };
  return { ...form, mode: 'weekly', time, days };
}

export function triggerOf(form: ScheduleForm): Trigger {
  if (form.mode === 'manual') return { kind: 'manual' };
  if (form.mode === 'interval') return { kind: 'interval', everyMin: Math.max(5, Math.round(form.everyMin)) };
  if (form.mode === 'custom') return { kind: 'cron', expr: form.expr.trim(), tz: form.tz };
  const [h, m] = form.time.split(':').map(Number) as [number, number];
  const at = `${Number.isFinite(m) ? m : 0} ${Number.isFinite(h) ? h : 9}`;
  const dow =
    form.mode === 'daily'
      ? '*'
      : form.mode === 'weekdays'
        ? '1-5'
        : [...new Set(form.days)].sort((a, b) => a - b).join(',') || '1';
  return { kind: 'cron', expr: `${at} * * ${dow}`, tz: form.tz };
}
export const DAY_LETTERS = DAYS_SHORT;

// ───────────── Steps ─────────────

/** "search_threads" / "notion-create-pages" → "search threads". */
export function humanTool(tool: string): string {
  return (
    tool
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .trim()
      .toLowerCase() || tool
  );
}
// ───────────── The PC's apps, by name ─────────────

/** One of the PC's connected apps as the words name it. Its id is never shown when this is known. */
export interface WorkflowApp {
  id: string;
  /** "Gmail" (or "Gmail · Work" when the user labelled it). */
  name: string;
  /** The signed-in account ("abhijeet@gmail.com"), so two connections of one app can be told apart. */
  account: string | null;
}
/** The PC's apps by integration id (`workflowApps`). Every helper below works without it (ids then). */
export type WorkflowApps = ReadonlyMap<string, WorkflowApp>;

type AppMirror = Pick<IntegrationMirror, 'id' | 'name' | 'google'> &
  Partial<Pick<IntegrationMirror, 'identity'>>;

/** The account a connection is signed in to: its Google email, else the verified email it reports. */
export function appAccount(m: AppMirror): string | null {
  const id = m.identity;
  return m.google?.email ?? id?.email ?? (id?.kind === 'email' && id.display ? id.display : null);
}

/** The integrations mirror as a lookup for the words below. */
export function workflowApps(mirrors: readonly AppMirror[] | null | undefined): WorkflowApps {
  return new Map(
    (mirrors ?? []).map((m) => [m.id, { id: m.id, name: m.name, account: appAccount(m) }] as const),
  );
}

/** "Gmail · abhijeet@gmail.com" (just "Gmail" without an account; the id only when the app is unknown). */
export function appLabel(id: string, apps?: WorkflowApps): string {
  const a = apps?.get(id);
  if (!a) return id;
  return a.account && !a.name.includes(a.account) ? `${a.name} · ${a.account}` : a.name;
}

/** `**Gmail** (abhijeet@gmail.com)`: an app inside a sentence. */
function appRich(id: string, apps?: WorkflowApps): Rich {
  const a = apps?.get(id);
  if (!a) return hi(id);
  return a.account && !a.name.includes(a.account) ? `${hi(a.name)} (${a.account})` : hi(a.name);
}

/** The integration a tool reference (`pa_<id>.<tool>`) belongs to, or null for the built-in servers. */
export function toolIntegration(ref: string): string | null {
  const dot = ref.indexOf('.');
  const server = dot < 0 ? ref : ref.slice(0, dot);
  if (server === 'pa_workspace' || server === 'pa_workflow' || !server.startsWith('pa_')) return null;
  return server.slice(3) || null;
}

/**
 * `pa_gmail.search_threads` → { app: 'gmail', action: 'search threads' } (`*` = anything). With the PC's
 * apps the app is named: { app: 'Gmail · abhijeet@gmail.com', integration: 'gmail_hm5888xb', … }.
 */
export function toolParts(
  ref: string,
  apps?: WorkflowApps,
): { app: string; action: string; integration: string | null } {
  const dot = ref.indexOf('.');
  const server = dot < 0 ? ref : ref.slice(0, dot);
  const tool = dot < 0 ? '*' : ref.slice(dot + 1);
  const integration = toolIntegration(ref);
  const app =
    server === 'pa_workspace'
      ? 'Files on this PC'
      : server === 'pa_workflow'
        ? 'Workflow'
        : integration
          ? appLabel(integration, apps)
          : server.replace(/^pa_/, '');
  return { app, action: tool === '*' ? 'anything' : humanTool(tool), integration };
}
const toolRich = (ref: string, apps?: WorkflowApps) => {
  const p = toolParts(ref, apps);
  return `${p.integration ? appRich(p.integration, apps) : hi(p.app)}: ${p.action}`;
};

const quote = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return `“${t.length > max ? `${t.slice(0, max - 1)}…` : t}”`;
};

/** `{{steps.search.output.count}} unread` → "(count from search) unread": placeholders in words. */
export function templateWords(text: string): string {
  return text.replace(
    /\{\{\s*steps\.([\w-]+)\.output\.?([\w.-]*)\s*\}\}/g,
    (_m, step: string, field: string) =>
      field ? `(${field.split('.').join(' ')} from ${step})` : `(result of ${step})`,
  );
}

const OPS: Record<string, string> = {
  exists: 'exists',
  missing: 'is missing',
  eq: 'is',
  neq: 'is not',
  gt: 'is more than',
  lt: 'is less than',
  contains: 'contains',
  nonEmpty: 'is not empty',
  empty: 'is empty',
};

export type StepKind = Step['kind'];
export const STEP_KIND_LABEL: Record<StepKind, string> = {
  mcp: 'Use an app',
  notify: 'Notify me',
  approval: 'Ask me first',
  condition: 'Check a result',
  agent: 'AI step',
};

export interface StepSummary {
  id: string;
  kind: StepKind;
  title: Rich;
  /** A second, quieter line (the prompt's start, the notification's text). */
  detail: string | null;
  /** App steps: the integration it uses (for its logo). */
  integration?: string;
  /** AI steps: the title with the whole prompt (`title` shortens it), for a page with room to fold it. */
  full?: Rich;
  /** AI steps: the heading ("AI step (Claude Code)") and the whole prompt as written (Markdown), to render. */
  head?: string;
  prompt?: string;
}

/** How much of an AI step's prompt a summary shows. */
const PROMPT_SHOWN = 140;

export function stepSummary(step: Step, agentName: string | null = null, apps?: WorkflowApps): StepSummary {
  const base = { id: step.id, kind: step.kind };
  switch (step.kind) {
    case 'mcp': {
      const keys = Object.keys(step.args);
      const app = step.integration ? appRich(step.integration, apps) : hi('an app');
      return {
        ...base,
        title: step.tool ? `Use ${app} to ${humanTool(step.tool)}` : `Use ${app}`,
        detail: keys.length ? `With ${keys.slice(0, 4).join(', ')}${keys.length > 4 ? '…' : ''}` : null,
        ...(step.integration ? { integration: step.integration } : {}),
      };
    }
    case 'notify':
      return {
        ...base,
        title: `Notify you: ${hi(templateWords(step.title))}`,
        detail: step.body ? templateWords(step.body) : null,
      };
    case 'approval':
      return { ...base, title: `${hi('Ask you')} before going on`, detail: quote(step.message, 160) };
    case 'condition': {
      const subject = step.path.replace(/^steps\./, '').replace(/\.output\.?/, ' → ');
      const value = step.value === undefined ? '' : ` ${JSON.stringify(step.value)}`;
      const then = step.then === 'end' ? 'stop' : `go to ${step.then}`;
      const other = step.else
        ? step.else === 'end'
          ? ', otherwise stop'
          : `, otherwise go to ${step.else}`
        : '';
      return {
        ...base,
        title: `If ${hi(subject.trim())} ${OPS[step.op] ?? step.op}${value}`,
        detail: `Then ${then}${other}`,
      };
    }
    case 'agent': {
      const prompt = templateWords(step.prompt).split('**').join('').replace(/\s+/g, ' ').trim();
      const shown = prompt.length > PROMPT_SHOWN ? `${prompt.slice(0, PROMPT_SHOWN - 1)}…` : prompt;
      return {
        ...base,
        title: `${hi('AI step')}${agentName ? ` (${agentName})` : ''}: ${shown || 'no instructions yet'}`,
        detail: null,
        full: `${hi('AI step')}${agentName ? ` (${agentName})` : ''}: ${templateWords(step.prompt).split('**').join('').trim() || 'no instructions yet'}`,
        head: `AI step${agentName ? ` (${agentName})` : ''}`,
        prompt: templateWords(step.prompt).trim() || 'No instructions yet.',
      };
    }
  }
}

// ───────────── Permissions ─────────────

export interface PermissionLine {
  tone: 'allow' | 'ask' | 'deny';
  text: Rich;
  /** App permissions: the integration it is for (for its logo). */
  integration?: string;
}

/** A permission's decision as the end of its sentence: "Gmail: create draft — asks you first". */
export const PERMISSION_TONE_WORDS: Record<PermissionLine['tone'], string> = {
  allow: 'without asking',
  ask: 'asks you first',
  deny: 'refused',
};

/** What the run may do, strongest first. Anything not listed is refused. */
export function permissionLines(policy: Policy, apps?: WorkflowApps): PermissionLine[] {
  const out: PermissionLine[] = [];
  for (const rule of policy.tools) {
    const where = rule.match ? ` in ${rule.match}` : '';
    const integration = toolIntegration(rule.tool);
    out.push({
      tone: rule.decision === 'allow' ? 'allow' : 'ask',
      text: `${toolRich(rule.tool, apps)}${where}`,
      ...(integration ? { integration } : {}),
    });
  }
  for (const c of policy.commands)
    out.push({
      tone: c.decision === 'allow' ? 'allow' : 'ask',
      text: `Run the command ${hi(c.argv.join(' '))}`,
    });
  out.sort((a, b) => Number(b.tone === 'ask') - Number(a.tone === 'ask'));
  return out;
}

/** How sensitive tools (send, delete, share) are handled, in one short line plus its explanation. */
export function sensitiveLine(policy: Policy): { tone: 'deny' | 'ask'; text: Rich; detail: string } {
  const mode = sensitiveToolMode(policy);
  if (mode === 'ask-with-preview')
    return {
      tone: 'ask',
      text: `Sending, deleting and sharing: ${hi('asks you with a preview')}`,
      detail:
        'Your phone shows the recipient, subject and the first 300 characters. That preview is kept in the cloud only while you decide.',
    };
  return {
    tone: 'deny',
    text: `Sending, deleting and sharing: ${hi('always refused')}`,
    detail:
      mode === 'deny'
        ? 'This workflow never sends, deletes or shares anything.'
        : 'Turn on approval previews to let this workflow ask you before it sends, deletes or shares.',
  };
}

// ───────────── The whole workflow ─────────────

export interface WorkflowOverview {
  schedule: Rich;
  zone: string | null;
  steps: StepSummary[];
  permissions: PermissionLine[];
  sensitive: ReturnType<typeof sensitiveLine>;
  folders: string[];
  /** Small facts: daily limit, what it tells you, missed runs. */
  notes: Rich[];
}

export function workflowOverview(
  def: WorkflowDefinition,
  agentName: string | null = null,
  apps?: WorkflowApps,
): WorkflowOverview {
  const notes: Rich[] = [];
  const tells = [def.notify.onSuccess && 'finishes', def.notify.onFailure && 'fails'].filter(Boolean);
  notes.push(
    tells.length ? `Tells you when it ${hi(tells.join(' or '))}` : `${hi('Silent')}: no run notifications`,
  );
  if (def.trigger.kind !== 'manual') {
    notes.push(
      def.catchUp === 'once'
        ? `Missed a run while the PC was off: ${hi('runs once')} when it's back`
        : `Missed a run while the PC was off: ${hi('skipped')}`,
    );
    notes.push(`At most ${hi(def.limits.maxRunsPerDay)} runs a day`);
  }
  if (def.retry.maxAttempts > 0)
    notes.push(`Tries again up to ${hi(def.retry.maxAttempts)} times after a failure`);
  return {
    schedule: scheduleText(def.trigger),
    zone: scheduleZone(def.trigger),
    steps: def.steps.map((s) => stepSummary(s, agentName, apps)),
    permissions: permissionLines(def.policy, apps),
    sensitive: sensitiveLine(def.policy),
    folders: def.policy.paths,
    notes,
  };
}

// ───────────── What changed between two revisions ─────────────

export interface ChangeLine {
  /** The section in plain words ("Schedule", "Permissions"). */
  label: string;
  before: Rich | null;
  after: Rich;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The differences that matter when approving, each as one before → after line. */
export function changeLines(
  from: WorkflowDefinition,
  to: WorkflowDefinition,
  apps?: WorkflowApps,
): ChangeLine[] {
  const out: ChangeLine[] = [];
  if (from.name !== to.name) out.push({ label: 'Name', before: from.name, after: hi(to.name) });
  if (!same(from.trigger, to.trigger))
    out.push({ label: 'Schedule', before: scheduleText(from.trigger), after: scheduleText(to.trigger) });
  if (!same(from.agent, to.agent))
    out.push({
      label: 'AI agent',
      before: from.agent ? from.agent.id : 'No AI',
      after: hi(to.agent ? to.agent.id : 'No AI'),
    });
  if (!same(from.steps, to.steps)) {
    const was = new Map(from.steps.map((s) => [s.id, s]));
    const now = new Map(to.steps.map((s) => [s.id, s]));
    const added = to.steps.filter((s) => !was.has(s.id)).length;
    const removed = from.steps.filter((s) => !now.has(s.id)).length;
    const changed = to.steps.filter((s) => was.has(s.id) && !same(was.get(s.id), s)).length;
    const parts = [
      added && `${hi(added)} added`,
      removed && `${hi(removed)} removed`,
      changed && `${hi(changed)} changed`,
    ].filter(Boolean);
    out.push({
      label: 'Steps',
      before: count(from.steps.length, 'step'),
      after: `${count(to.steps.length, 'step')}${parts.length ? ` (${parts.join(', ')})` : ' (reordered)'}`,
    });
  }
  if (!same(from.policy, to.policy)) {
    const key = (l: PermissionLine) => `${l.tone}|${l.text}`;
    const was = new Set(permissionLines(from.policy, apps).map(key));
    const now = permissionLines(to.policy, apps);
    const more = now.filter((l) => !was.has(key(l))).length;
    const less = was.size - now.filter((l) => was.has(key(l))).length;
    const parts = [
      more && `${hi(more)} new or changed`,
      less && `${hi(less)} removed`,
      !same(from.policy.paths, to.policy.paths) && 'folders changed',
      sensitiveToolMode(from.policy) !== sensitiveToolMode(to.policy) && hi('sensitive tools changed'),
    ].filter(Boolean);
    out.push({
      label: 'Permissions',
      before: null,
      after: parts.length ? parts.join(', ') : 'Approval timing changed',
    });
  }
  if (from.instructions !== to.instructions)
    out.push({ label: 'Instructions', before: null, after: 'The instructions for the AI changed' });
  if (!same(from.skills, to.skills)) out.push({ label: 'Skills', before: null, after: 'Skills changed' });
  const settings = (['catchUp', 'overlap', 'retry', 'limits', 'notify', 'memory'] as const).filter(
    (k) => !same(from[k], to[k]),
  );
  if (settings.length)
    out.push({ label: 'Settings', before: null, after: 'Limits, retries or notifications changed' });
  return out;
}

// ───────────── What a run did ─────────────

export interface LogLine {
  text: Rich;
  tone: 'muted' | 'ok' | 'bad' | 'ask';
  /** App calls: the integration it used (for its logo). */
  integration?: string;
  /**
   * App calls, in parts, so an app can show them at a glance: the app ("Gmail"), the action as a tag
   * ("search threads"), the account under it, and what went wrong (null when it simply ran).
   */
  call?: { app: string; action: string; account: string | null; problem: string | null };
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const sentence = (code: string) => humanTool(code).replace(/^./, (c) => c.toUpperCase());

/**
 * Whether a call that ran failed, from its journal detail. Integration calls note only failures
 * ("failed", "tool error"); the PC's file tools always note what they did ("notes.md (120 bytes)"),
 * and a command its exit code ("python → exit 0"): only a non-zero exit is a failure.
 */
export function callFailed(detail: string): boolean {
  if (!detail) return false;
  if (detail === 'failed' || detail === 'tool error') return true;
  const exit = /→ exit (-?\d+|null)$/.exec(detail);
  return !!exit && exit[1] !== '0';
}

/** One entry of a run's log as a sentence. Unknown entries fall back to their kind. */
export function logLine(kind: string, data: unknown, apps?: WorkflowApps): LogLine {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const step = str(d['stepId']);
  switch (kind) {
    case 'run.started':
      return { text: `Run started on ${hi(`revision ${String(d['rev'] ?? '?')}`)}`, tone: 'muted' };
    case 'step.started':
      return { text: `Step ${hi(step)} started`, tone: 'muted' };
    case 'gateway.call': {
      const ref = str(d['tool']);
      const tool = toolRich(ref, apps);
      const detail = str(d['detail']);
      const integration = toolIntegration(ref);
      const parts = toolParts(ref, apps);
      const known = integration ? apps?.get(integration) : undefined;
      const call = (problem: string | null) => ({
        call: {
          app: known?.name ?? parts.app,
          action: parts.action,
          account: known?.account && !known.name.includes(known.account) ? known.account : null,
          problem,
        },
      });
      const app = integration ? { integration } : {};
      if (d['ran'] === true)
        return callFailed(detail)
          ? { text: `Used ${tool}, but it failed`, tone: 'bad', ...app, ...call('Failed') }
          : { text: `Used ${tool}`, tone: 'ok', ...app, ...call(null) };
      if (d['decision'] === 'ask')
        return {
          text:
            detail === 'timeout'
              ? `Asked you about ${tool}: ${hi('no answer in time')}`
              : `Asked you about ${tool}: ${hi('you denied it')}`,
          tone: 'ask',
          ...app,
          ...call(detail === 'timeout' ? 'Asked you: no answer in time' : 'Asked you: you denied it'),
        };
      return {
        text: `${hi('Refused')} ${plainText(tool)}${detail ? ` (${detail})` : ''}`,
        tone: 'bad',
        ...app,
        ...call(`Refused${detail ? `: ${detail}` : ''}`),
      };
    }
    case 'result.reported':
      return { text: 'The AI reported its result', tone: 'ok' };
    case 'step.ended': {
      const status = str(d['status']);
      const why = str(d['failureCode']);
      return status === 'succeeded'
        ? { text: `Step ${hi(step)} finished`, tone: 'ok' }
        : {
            text: `Step ${hi(step)} ${status || 'ended'}${why ? `: ${sentence(why).toLowerCase()}` : ''}`,
            tone: 'bad',
          };
    }
    case 'run.ended': {
      const status = str(d['status']);
      const detail = str(d['detail']);
      return status === 'succeeded'
        ? { text: `Run ${hi('finished')}`, tone: 'ok' }
        : {
            text: `Run ${hi(status.replace(/_/g, ' ') || 'ended')}${detail ? `: ${detail}` : ''}`,
            tone: 'bad',
          };
    }
    case 'note':
      return { text: str(d['message']) || sentence(str(d['failureCode']) || 'note'), tone: 'muted' };
    default:
      return { text: sentence(kind.replace(/\./g, ' ')), tone: 'muted' };
  }
}

// ───────────── Editing ─────────────

const READ_VERBS = [
  'get',
  'list',
  'search',
  'read',
  'fetch',
  'find',
  'query',
  'describe',
  'view',
  'show',
  'count',
];
/** A guess for a new permission's default only: tools that read start at Allow, the rest at Ask. */
export const looksReadOnly = (tool: string) => READ_VERBS.includes(humanTool(tool).split(' ')[0] ?? '');

/** A step id that isn't taken yet: "notify", "notify-2", … */
export function freshStepId(kind: string, steps: ReadonlyArray<{ id: string }>): string {
  const taken = new Set(steps.map((s) => s.id));
  const base = kind === 'mcp' ? 'step' : kind === 'approval' ? 'ask' : kind;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/**
 * Adds a permission for every app step that has none yet (a step whose tool isn't in the policy is
 * refused by the PC's check). Existing permissions are never changed or removed.
 */
export function withStepPermissions(
  def: WorkflowDefinition,
  /** What the PC says about a tool, when known: true = it only reads. */
  readOnly?: (integration: string, tool: string) => boolean | undefined,
): WorkflowDefinition {
  const covered = (ref: string) =>
    def.policy.tools.some((r) => r.tool === ref || r.tool === `${ref.split('.')[0]}.*`);
  const added: Policy['tools'] = [];
  for (const s of def.steps) {
    if (s.kind !== 'mcp' || !s.integration || !s.tool) continue;
    const ref = `pa_${s.integration}.${s.tool}`;
    if (covered(ref) || added.some((r) => r.tool === ref)) continue;
    const reads = readOnly?.(s.integration, s.tool) ?? looksReadOnly(s.tool);
    added.push({ tool: ref, decision: reads ? 'allow' : 'ask' });
  }
  return added.length ? { ...def, policy: { ...def.policy, tools: [...def.policy.tools, ...added] } } : def;
}
