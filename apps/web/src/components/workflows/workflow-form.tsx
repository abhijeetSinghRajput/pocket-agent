'use client';

import {
  agentName,
  appLabel,
  DAY_LETTERS,
  freshStepId,
  humanTool,
  INTERVAL_CHOICES,
  intervalLabel,
  SCHEDULE_MODES,
  scheduleFormOf,
  scheduleText,
  scheduleZone,
  STEP_KIND_LABEL,
  stepSummary,
  toolParts,
  triggerOf,
  withStepPermissions,
  type ScheduleForm,
  type WorkflowApps,
} from '@pocket-agent/core';
import type { IntegrationMirror, WorkflowDefinition } from '@pocket-agent/protocol';
import { ArrowDown, ArrowUp, Bell, Plug, ShieldQuestion, Trash2 } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { Switch } from '@/components/ui/switch';
import { AppIcon, Hi, useWorkflowApps } from '@/components/workflows/shared';
import { cn } from '@/lib/utils';

type Step = WorkflowDefinition['steps'][number];
type AppStep = Extract<Step, { kind: 'mcp' }>;

const FIELD =
  'h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base shadow-xs outline-none transition-[border-color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-50 sm:h-10 sm:text-sm';
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl bg-card p-4 sm:p-5">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {hint && <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p>}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

function Labeled({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children(id)}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * A workflow edited as a form: its name, when it runs, its steps, what it may do and what it tells
 * you. Every change goes back as a whole definition (the editor keeps the JSON in step, under
 * "Advanced"). AI steps and checks are shown and kept, and edited in Advanced.
 */
export function WorkflowForm({
  definition: def,
  deviceId,
  onChange,
}: {
  definition: WorkflowDefinition;
  deviceId: string | null;
  onChange: (next: WorkflowDefinition) => void;
}) {
  // The PC's apps: turned-on ones for the step picker (empty while offline or unknown); all of them
  // to name what is shown ("Gmail · you@gmail.com").
  const { mirrors, apps: names } = useWorkflowApps(deviceId);
  const apps = mirrors.filter((i) => i.enabled);
  const agent = def.agent ? agentName(def.agent.id) : null;
  // The schedule fields as typed (a half-typed custom schedule must not snap to another mode).
  const [schedule, setSchedule] = useState<ScheduleForm>(() => scheduleFormOf(def.trigger, localZone()));
  const setWhen = (patch: Partial<ScheduleForm>) => {
    const next = { ...schedule, ...patch };
    setSchedule(next);
    onChange({ ...def, trigger: triggerOf(next) });
  };
  const readOnly = (integration: string, tool: string) =>
    apps.find((a) => a.id === integration)?.tools.find((t) => t.name === tool)?.readOnly;
  const setSteps = (steps: Step[]) => onChange(withStepPermissions({ ...def, steps }, readOnly));
  const setStep = (i: number, step: Step) => setSteps(def.steps.map((s, j) => (j === i ? step : s)));
  const move = (i: number, by: number) => {
    const steps = [...def.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(i + by, 0, s!);
    setSteps(steps);
  };
  const add = (kind: 'mcp' | 'notify' | 'approval') => {
    const id = freshStepId(kind, def.steps);
    const first = apps[0];
    const step: Step =
      kind === 'mcp'
        ? { kind, id, integration: first?.id ?? '', tool: first?.tools[0]?.name ?? '', args: {} }
        : kind === 'notify'
          ? { kind, id, title: def.name || 'Workflow', body: '' }
          : { kind, id, message: 'Continue?' };
    setSteps([...def.steps, step]);
  };
  const policy = def.policy;
  const setPolicy = (patch: Partial<WorkflowDefinition['policy']>) =>
    onChange({ ...def, policy: { ...policy, ...patch } });
  const previews = policy.sensitiveTools !== 'deny' && policy.sensitivePreview === 'on';

  return (
    <div className="flex flex-col gap-4" data-testid="workflow-form">
      <Group title="Name">
        <Labeled label="What should it be called?">
          {(id) => (
            <Input
              id={id}
              value={def.name}
              maxLength={120}
              placeholder="Morning inbox check"
              onChange={(e) => onChange({ ...def, name: e.target.value })}
              data-testid="wf-name"
            />
          )}
        </Labeled>
      </Group>

      <Group title="When should it run?">
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Schedule">
          {SCHEDULE_MODES.map((m) => (
            <Choice key={m.id} on={schedule.mode === m.id} onClick={() => setWhen({ mode: m.id })}>
              {m.label}
            </Choice>
          ))}
        </div>
        {(schedule.mode === 'daily' || schedule.mode === 'weekdays' || schedule.mode === 'weekly') && (
          <div className="flex flex-wrap items-end gap-4">
            <Labeled label="At">
              {(id) => (
                <input
                  id={id}
                  type="time"
                  value={schedule.time}
                  onChange={(e) => e.target.value && setWhen({ time: e.target.value })}
                  className={cn(FIELD, 'w-36')}
                />
              )}
            </Labeled>
            {schedule.mode === 'weekly' && (
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">On</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days">
                  {DAY_LETTERS.map((d, i) => {
                    const on = schedule.days.includes(i);
                    return (
                      <Choice
                        key={d}
                        on={on}
                        multi
                        onClick={() => {
                          const days = on ? schedule.days.filter((x) => x !== i) : [...schedule.days, i];
                          if (days.length) setWhen({ days });
                        }}
                      >
                        {d}
                      </Choice>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
        {schedule.mode === 'interval' && (
          <Labeled label="Repeat">
            {(id) => (
              <select
                id={id}
                value={schedule.everyMin}
                onChange={(e) => setWhen({ everyMin: Number(e.target.value) })}
                className={cn(FIELD, 'max-w-xs')}
              >
                {[...new Set([...INTERVAL_CHOICES, schedule.everyMin])]
                  .sort((a, b) => a - b)
                  .map((m) => (
                    <option key={m} value={m}>
                      {intervalLabel(m)}
                    </option>
                  ))}
              </select>
            )}
          </Labeled>
        )}
        {schedule.mode === 'custom' && (
          <Labeled
            label="Cron schedule"
            hint="Five parts: minute, hour, day of month, month, day of week. Example: 0 9 1 * * is 9:00 AM on the 1st."
          >
            {(id) => (
              <Input
                id={id}
                value={schedule.expr}
                spellCheck={false}
                className="max-w-xs font-mono"
                onChange={(e) => setWhen({ expr: e.target.value })}
              />
            )}
          </Labeled>
        )}
        <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm" data-testid="wf-schedule-words">
          <Hi text={scheduleText(def.trigger)} />
          {scheduleZone(def.trigger) && (
            <span className="ml-2 text-xs text-muted-foreground">{scheduleZone(def.trigger)}</span>
          )}
        </p>
        {def.trigger.kind !== 'manual' && (
          <Labeled label="If your PC was off at that time">
            {(id) => (
              <select
                id={id}
                value={def.catchUp}
                onChange={(e) => onChange({ ...def, catchUp: e.target.value as 'skip' | 'once' })}
                className={cn(FIELD, 'max-w-xs')}
              >
                <option value="skip">Skip that run</option>
                <option value="once">Run once when it is back</option>
              </select>
            )}
          </Labeled>
        )}
      </Group>

      <Group title="What should it do?" hint="Steps run from top to bottom. A failed step stops the run.">
        {def.steps.length === 0 && (
          <p className="rounded-lg border border-dashed px-3 py-4 text-sm text-muted-foreground">
            No steps yet. Add the first one below.
          </p>
        )}
        <ol className="flex flex-col gap-3">
          {def.steps.map((step, i) => (
            <li
              key={`${step.id}-${i}`}
              className="rounded-xl border bg-background p-3.5"
              data-testid="wf-step"
            >
              <div className="mb-3 flex items-center gap-2">
                <span className="grid size-6 place-items-center rounded-md bg-muted text-xs font-medium tabular-nums">
                  {i + 1}
                </span>
                <span className="text-sm font-medium">{STEP_KIND_LABEL[step.kind]}</span>
                <span className="ml-auto flex items-center">
                  <IconButton label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp />
                  </IconButton>
                  <IconButton
                    label="Move down"
                    disabled={i === def.steps.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown />
                  </IconButton>
                  <IconButton
                    label={`Remove step ${i + 1}`}
                    onClick={() => setSteps(def.steps.filter((_, j) => j !== i))}
                  >
                    <Trash2 />
                  </IconButton>
                </span>
              </div>
              {step.kind === 'mcp' && (
                <AppStepFields
                  names={names}
                  mirrors={mirrors}
                  step={step}
                  apps={apps}
                  onChange={(s) => setStep(i, s)}
                />
              )}
              {step.kind === 'notify' && (
                <div className="flex flex-col gap-3">
                  <Labeled label="Title">
                    {(id) => (
                      <Input
                        id={id}
                        value={step.title}
                        maxLength={120}
                        onChange={(e) => setStep(i, { ...step, title: e.target.value })}
                      />
                    )}
                  </Labeled>
                  <Labeled
                    label="Message"
                    hint="Use a result from an earlier step like {{steps.search.output.count}}."
                  >
                    {(id) => (
                      <Input
                        id={id}
                        value={step.body}
                        maxLength={1000}
                        onChange={(e) => setStep(i, { ...step, body: e.target.value })}
                      />
                    )}
                  </Labeled>
                </div>
              )}
              {step.kind === 'approval' && (
                <Labeled label="Question on your phone" hint="The run waits here until you answer.">
                  {(id) => (
                    <Input
                      id={id}
                      value={step.message}
                      maxLength={500}
                      onChange={(e) => setStep(i, { ...step, message: e.target.value })}
                    />
                  )}
                </Labeled>
              )}
              {(step.kind === 'agent' || step.kind === 'condition') && (
                <div className="text-sm">
                  <Hi text={stepSummary(step, agent, names).title} />
                  {stepSummary(step, agent, names).detail && (
                    <p className="mt-0.5 text-muted-foreground">{stepSummary(step, agent, names).detail}</p>
                  )}
                  <p className="mt-2 text-xs text-muted-foreground">Change this step under Advanced.</p>
                </div>
              )}
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => add('mcp')}
            data-testid="wf-add-app"
          >
            <Plug aria-hidden /> Use an app
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => add('notify')}>
            <Bell aria-hidden /> Notify me
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => add('approval')}>
            <ShieldQuestion aria-hidden /> Ask me first
          </Button>
        </div>
      </Group>

      <Group
        title="What may it do?"
        hint="Only what is listed here is allowed. Everything else is refused on your PC."
      >
        {policy.tools.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing yet. Add an app step and it appears here.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/70">
            {policy.tools.map((rule, i) => {
              const part = toolParts(rule.tool, names);
              return (
                <li key={`${rule.tool}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                  <span className="flex min-w-0 flex-1 basis-full items-center gap-2.5 text-sm sm:basis-0">
                    {part.integration && <AppIcon id={part.integration} mirrors={mirrors} size={24} />}
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="font-medium">{part.app}</span>
                      <span className="text-muted-foreground">: {part.action}</span>
                      {rule.match && <span className="text-muted-foreground"> in {rule.match}</span>}
                    </span>
                  </span>
                  <Segmented<'allow' | 'ask'>
                    label={`Permission for ${part.app}: ${part.action}`}
                    value={rule.decision}
                    options={[
                      { value: 'allow', label: 'Without asking' },
                      { value: 'ask', label: 'Ask me first' },
                    ]}
                    onChange={(decision) =>
                      setPolicy({ tools: policy.tools.map((r, j) => (j === i ? { ...r, decision } : r)) })
                    }
                  />
                  <IconButton
                    label={`Remove permission ${part.app}: ${part.action}`}
                    onClick={() => setPolicy({ tools: policy.tools.filter((_, j) => j !== i) })}
                  >
                    <Trash2 />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex items-start gap-3 rounded-xl bg-muted/60 p-3.5">
          <Switch
            on={previews}
            label="Ask me with a preview before sending, deleting or sharing"
            testId="wf-previews"
            onChange={(on) => {
              const rest = { ...policy };
              delete rest.sensitivePreview;
              delete rest.sensitiveTools;
              onChange({ ...def, policy: on ? { ...rest, sensitivePreview: 'on' } : rest });
            }}
          />
          <div className="min-w-0 text-sm">
            <p className="font-medium">Sending, deleting and sharing</p>
            <p className="mt-0.5 text-muted-foreground">
              {previews ? (
                <Hi text="**On.** Your phone shows the recipient, subject and the first 300 characters, kept in the cloud only while you decide." />
              ) : (
                <Hi text="**Off: always refused.** Turn on to be asked with a preview of what would be sent." />
              )}
            </p>
          </div>
        </div>
      </Group>

      <Group title="Tell me">
        <ToggleRow
          label="When it fails"
          on={def.notify.onFailure}
          onChange={(onFailure) => onChange({ ...def, notify: { ...def.notify, onFailure } })}
        />
        <ToggleRow
          label="When it finishes"
          on={def.notify.onSuccess}
          onChange={(onSuccess) => onChange({ ...def, notify: { ...def.notify, onSuccess } })}
        />
      </Group>
    </div>
  );
}

/** One of a few choices as a pill (they wrap on a phone, where a segmented row would not fit). */
function Choice({
  on,
  multi,
  onClick,
  children,
}: {
  on: boolean;
  multi?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={multi ? undefined : 'radio'}
      aria-checked={multi ? undefined : on}
      aria-pressed={multi ? on : undefined}
      onClick={onClick}
      className={cn(
        'h-10 min-w-11 rounded-full border px-3.5 text-sm font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40',
        on
          ? 'border-primary bg-primary text-primary-foreground'
          : 'bg-background text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

function ToggleRow({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm">{label}</span>
      <Switch on={on} label={label} onChange={onChange} />
    </div>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-9 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-35 disabled:hover:bg-transparent [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

/** An app step: which connected app, which of its actions, and what to pass it. */
function AppStepFields({
  step,
  apps,
  names,
  mirrors,
  onChange,
}: {
  step: AppStep;
  apps: IntegrationMirror[];
  names: WorkflowApps;
  mirrors: IntegrationMirror[];
  onChange: (s: AppStep) => void;
}) {
  const app = apps.find((a) => a.id === step.integration);
  const tool = app?.tools.find((t) => t.name === step.tool);
  const [inputs, setInputs] = useState(() => JSON.stringify(step.args, null, 2));
  const [bad, setBad] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="App">
          {(id) =>
            apps.length ? (
              <div className="flex items-center gap-2">
                {step.integration && <AppIcon id={step.integration} mirrors={mirrors} size={28} />}
                <select
                  id={id}
                  value={step.integration}
                  onChange={(e) => {
                    const next = apps.find((a) => a.id === e.target.value);
                    onChange({ ...step, integration: e.target.value, tool: next?.tools[0]?.name ?? '' });
                  }}
                  className={cn(FIELD, 'flex-1')}
                >
                  {!app && (
                    <option value={step.integration}>
                      {step.integration ? appLabel(step.integration, names) : 'Choose an app'}
                    </option>
                  )}
                  {apps.map((a) => (
                    <option key={a.id} value={a.id}>
                      {appLabel(a.id, names)}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <Input
                id={id}
                value={step.integration}
                placeholder="gmail"
                onChange={(e) => onChange({ ...step, integration: e.target.value.trim() })}
              />
            )
          }
        </Labeled>
        <Labeled label="Action">
          {(id) =>
            app ? (
              <select
                id={id}
                value={step.tool}
                onChange={(e) => onChange({ ...step, tool: e.target.value })}
                className={FIELD}
              >
                {!tool && <option value={step.tool}>{step.tool || 'Choose an action'}</option>}
                {app.tools.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.title ?? humanTool(t.name)}
                    {t.sensitive ? ' (sensitive)' : t.readOnly ? ' (reads only)' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                id={id}
                value={step.tool}
                placeholder="search_threads"
                onChange={(e) => onChange({ ...step, tool: e.target.value.trim() })}
              />
            )
          }
        </Labeled>
      </div>
      {tool?.description && <p className="text-xs text-muted-foreground">{tool.description}</p>}
      {tool?.sensitive && (
        <p className="text-xs text-warning">
          This action can send, delete or share. It runs only if previews are turned on below, and only after
          you approve it.
        </p>
      )}
      <Labeled
        label="Inputs"
        hint={bad ? undefined : 'What to pass to the action, as JSON. Leave {} when it needs nothing.'}
      >
        {(id) => (
          <textarea
            id={id}
            value={inputs}
            rows={Math.min(8, Math.max(2, inputs.split('\n').length))}
            spellCheck={false}
            aria-invalid={bad || undefined}
            onChange={(e) => {
              setInputs(e.target.value);
              try {
                const v: unknown = JSON.parse(e.target.value || '{}');
                if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
                setBad(false);
                onChange({ ...step, args: v as AppStep['args'] });
              } catch {
                setBad(true);
              }
            }}
            className="rounded-md border bg-background px-3 py-2 font-mono text-[13px] leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 aria-invalid:border-destructive"
          />
        )}
      </Labeled>
      {bad && (
        <p className="text-xs text-destructive">
          Not valid yet. Example: {'{ "query": "is:unread" }'}. The last valid inputs are kept.
        </p>
      )}
    </div>
  );
}
