import {
  agentName,
  appAccount,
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
  workflowApps,
  type ScheduleForm,
  type ScheduleMode,
  type WorkflowApps,
} from '@pocket-agent/core';
import type { IntegrationMirror, WorkflowDefinition } from '@pocket-agent/protocol';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  ChevronDown,
  Clock,
  Plug,
  ShieldQuestion,
  Trash2,
} from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { useIntegrations } from '@/lib/integrations';
import { alpha, radius, useTheme } from '@/lib/theme';
import { FilterChip } from '@/ui/chip';
import { Button, Card, Divider, IconButton, Press, T } from '@/ui/core';
import { Field, Segmented, Toggle } from '@/ui/form';
import { Sheet } from '@/ui/sheet';
import { Fold } from '@/ui/fold';
import { clockWords, TimeSheet } from '@/ui/time-sheet';
import { ConnectorIcon } from '../integrations/connector-icon';
import { AppIcon, Hi } from './parts';

type Step = WorkflowDefinition['steps'][number];
type AppStep = Extract<Step, { kind: 'mcp' }>;

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <Card style={{ padding: 16, gap: 14 }}>
      <View style={{ gap: 2 }}>
        <T variant="subheading" accessibilityRole="header">
          {title}
        </T>
        {hint && (
          <T variant="small" tone="muted">
            {hint}
          </T>
        )}
      </View>
      {children}
    </Card>
  );
}

/** A choice that opens a list (an app's actions can be many). */
function PickRow({
  label,
  value,
  placeholder,
  options,
  onPick,
}: {
  label: string;
  value: string;
  placeholder: string;
  /** `selected`: how the field reads once chosen (default: the label); `icon`: a logo before it. */
  options: { value: string; label: string; note?: string; selected?: string; icon?: ReactNode }[];
  onPick: (value: string) => void;
}) {
  const { c } = useTheme();
  const { height } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);
  return (
    <View style={{ gap: 6 }}>
      <T variant="smallMedium">{label}</T>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${current?.selected ?? current?.label ?? (value || placeholder)}`}
        onPress={() => setOpen(true)}
        scale={0.99}
        style={{
          height: 50,
          borderRadius: radius.lg,
          borderWidth: 1.5,
          borderColor: c.input,
          backgroundColor: c.card,
          paddingHorizontal: 14,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
        }}
      >
        {current?.icon}
        <T variant="body" tone={current || value ? 'default' : 'muted'} numberOfLines={1} style={{ flex: 1 }}>
          {current?.selected ?? current?.label ?? (value || placeholder)}
        </T>
        <ChevronDown size={18} color={c.mutedForeground} />
      </Press>
      <Sheet open={open} onClose={() => setOpen(false)} title={label}>
        <ScrollView style={{ maxHeight: height * 0.55 }}>
          {options.map((o, i) => (
            <View key={o.value}>
              {i > 0 && <Divider />}
              <Press
                accessibilityRole="button"
                accessibilityState={{ selected: o.value === value }}
                onPress={() => {
                  onPick(o.value);
                  setOpen(false);
                }}
                style={{ paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12 }}
              >
                {o.icon}
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <T
                    variant={o.value === value ? 'bodyMedium' : 'body'}
                    tone={o.value === value ? 'primary' : 'default'}
                  >
                    {o.label}
                  </T>
                  {o.note && (
                    <T variant="caption" tone="muted" numberOfLines={2}>
                      {o.note}
                    </T>
                  )}
                </View>
              </Press>
            </View>
          ))}
        </ScrollView>
      </Sheet>
    </View>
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
  disabled,
  onChange,
}: {
  definition: WorkflowDefinition;
  deviceId: string;
  disabled?: boolean;
  onChange: (next: WorkflowDefinition) => void;
}) {
  const { c } = useTheme();
  const mirrors = useIntegrations(deviceId).state.data?.integrations ?? [];
  const apps = mirrors.filter((i) => i.enabled);
  // Names for everything shown ("Gmail · you@gmail.com"), turned-off apps included.
  const names = workflowApps(mirrors);
  const agent = def.agent ? agentName(def.agent.id) : null;
  // The schedule fields as typed (a half-typed time must not snap to another mode).
  const [schedule, setSchedule] = useState<ScheduleForm>(() => scheduleFormOf(def.trigger, localZone()));
  const setWhen = (patch: Partial<ScheduleForm>) => {
    const next = { ...schedule, ...patch };
    setSchedule(next);
    if (next.mode === 'custom' || next.mode === 'manual' || next.mode === 'interval' || TIME.test(next.time))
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
    setSteps([
      ...def.steps,
      kind === 'mcp'
        ? { kind, id, integration: first?.id ?? '', tool: first?.tools[0]?.name ?? '', args: {} }
        : kind === 'notify'
          ? { kind, id, title: def.name || 'Workflow', body: '' }
          : { kind, id, message: 'Continue?' },
    ]);
  };
  const policy = def.policy;
  const setPolicy = (patch: Partial<WorkflowDefinition['policy']>) =>
    onChange({ ...def, policy: { ...policy, ...patch } });
  const previews = policy.sensitiveTools !== 'deny' && policy.sensitivePreview === 'on';
  const timed = schedule.mode === 'daily' || schedule.mode === 'weekdays' || schedule.mode === 'weekly';

  return (
    <View style={{ gap: 14 }} testID="workflow-form" pointerEvents={disabled ? 'none' : 'auto'}>
      <Group title="Name">
        <Field
          label="What should it be called?"
          value={def.name}
          maxLength={120}
          placeholder="Morning inbox check"
          onChangeText={(name) => onChange({ ...def, name })}
          testID="wf-name"
        />
      </Group>

      <Group title="When should it run?">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {SCHEDULE_MODES.map((m) => (
            <FilterChip
              key={m.id}
              label={m.label}
              outlined
              selected={schedule.mode === m.id}
              onPress={() => setWhen({ mode: m.id as ScheduleMode })}
            />
          ))}
        </View>
        {timed && <TimeField value={schedule.time} onChange={(time) => setWhen({ time })} />}
        {schedule.mode === 'weekly' && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {DAY_LETTERS.map((d, i) => {
              const on = schedule.days.includes(i);
              return (
                <FilterChip
                  key={d}
                  label={d}
                  outlined
                  selected={on}
                  onPress={() => {
                    const days = on ? schedule.days.filter((x) => x !== i) : [...schedule.days, i];
                    if (days.length) setWhen({ days });
                  }}
                />
              );
            })}
          </View>
        )}
        {schedule.mode === 'interval' && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {[...new Set([...INTERVAL_CHOICES, schedule.everyMin])]
              .sort((a, b) => a - b)
              .map((m) => (
                <FilterChip
                  key={m}
                  label={intervalLabel(m).replace(/^Every /, '')}
                  outlined
                  selected={schedule.everyMin === m}
                  onPress={() => setWhen({ everyMin: m })}
                />
              ))}
          </View>
        )}
        {schedule.mode === 'custom' && (
          <Field
            label="Cron schedule"
            value={schedule.expr}
            autoCapitalize="none"
            autoCorrect={false}
            hint="Minute, hour, day of month, month, day of week. 0 9 1 * * is 9:00 AM on the 1st."
            onChangeText={(expr) => setWhen({ expr })}
          />
        )}
        <View
          testID="wf-schedule-words"
          style={{ backgroundColor: alpha(c.foreground, 0.05), borderRadius: radius.md, padding: 12, gap: 2 }}
        >
          <Hi text={scheduleText(def.trigger)} variant="body" />
          {scheduleZone(def.trigger) && (
            <T variant="caption" tone="muted">
              {scheduleZone(def.trigger)}
            </T>
          )}
        </View>
        {def.trigger.kind !== 'manual' && (
          <View style={{ gap: 6 }}>
            <T variant="smallMedium">If your PC was off at that time</T>
            <Segmented
              compact
              value={def.catchUp}
              options={[
                { value: 'skip', label: 'Skip that run' },
                { value: 'once', label: 'Run when it’s back' },
              ]}
              onChange={(catchUp) => onChange({ ...def, catchUp })}
            />
          </View>
        )}
      </Group>

      <Group title="What should it do?" hint="Steps run from top to bottom. A failed step stops the run.">
        {def.steps.length === 0 && (
          <T variant="small" tone="muted">
            No steps yet. Add the first one below.
          </T>
        )}
        {def.steps.map((step, i) => (
          <View
            key={`${step.id}-${i}`}
            testID="wf-step"
            style={{ borderWidth: 1, borderColor: c.border, borderRadius: radius.lg, padding: 12, gap: 12 }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <T variant="smallMedium" style={{ flex: 1 }}>
                {i + 1}. {STEP_KIND_LABEL[step.kind]}
              </T>
              {i > 0 && <IconButton icon={ArrowUp} label="Move up" size={34} onPress={() => move(i, -1)} />}
              {i < def.steps.length - 1 && (
                <IconButton icon={ArrowDown} label="Move down" size={34} onPress={() => move(i, 1)} />
              )}
              <IconButton
                icon={Trash2}
                label={`Remove step ${i + 1}`}
                size={34}
                onPress={() => setSteps(def.steps.filter((_, j) => j !== i))}
              />
            </View>
            {step.kind === 'mcp' && (
              <AppStepFields step={step} apps={apps} names={names} onChange={(s) => setStep(i, s)} />
            )}
            {step.kind === 'notify' && (
              <>
                <Field
                  label="Title"
                  value={step.title}
                  maxLength={120}
                  onChangeText={(title) => setStep(i, { ...step, title })}
                />
                <Field
                  label="Message"
                  value={step.body}
                  maxLength={1000}
                  hint="Use an earlier result like {{steps.search.output.count}}."
                  onChangeText={(body) => setStep(i, { ...step, body })}
                />
              </>
            )}
            {step.kind === 'approval' && (
              <Field
                label="Question on your phone"
                value={step.message}
                maxLength={500}
                hint="The run waits here until you answer."
                onChangeText={(message) => setStep(i, { ...step, message })}
              />
            )}
            {(step.kind === 'agent' || step.kind === 'condition') && (
              <View style={{ gap: 4 }}>
                {/* The whole step, folded when long (Show more). */}
                <Fold
                  render={(fold) => {
                    const sum = stepSummary(step, agent, names);
                    return <Hi text={sum.full ?? sum.title} {...fold} />;
                  }}
                />
                {stepSummary(step, agent, names).detail && (
                  <T variant="caption" tone="muted">
                    {stepSummary(step, agent, names).detail}
                  </T>
                )}
                <T variant="caption" tone="muted">
                  Change this step under Advanced.
                </T>
              </View>
            )}
          </View>
        ))}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Button
            label="Use an app"
            icon={Plug}
            variant="outline"
            size="sm"
            onPress={() => add('mcp')}
            testID="wf-add-app"
          />
          <Button label="Notify me" icon={Bell} variant="outline" size="sm" onPress={() => add('notify')} />
          <Button
            label="Ask me first"
            icon={ShieldQuestion}
            variant="outline"
            size="sm"
            onPress={() => add('approval')}
          />
        </View>
      </Group>

      <Group
        title="What may it do?"
        hint="Only what is listed here is allowed. Everything else is refused on your PC."
      >
        {policy.tools.length === 0 && (
          <T variant="small" tone="muted">
            Nothing yet. Add an app step and it appears here.
          </T>
        )}
        {policy.tools.map((rule, i) => {
          const part = toolParts(rule.tool, names);
          return (
            <View key={`${rule.tool}-${i}`} style={{ gap: 8 }}>
              {i > 0 && <Divider />}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                {part.integration && <AppIcon id={part.integration} mirrors={mirrors} size={26} />}
                <T variant="small" style={{ flex: 1, minWidth: 0 }}>
                  <T variant="smallMedium">{part.app}</T>: {part.action}
                  {rule.match ? ` in ${rule.match}` : ''}
                </T>
                <IconButton
                  icon={Trash2}
                  label={`Remove permission ${part.app}: ${part.action}`}
                  size={34}
                  onPress={() => setPolicy({ tools: policy.tools.filter((_, j) => j !== i) })}
                />
              </View>
              <Segmented
                compact
                value={rule.decision}
                options={[
                  { value: 'allow', label: 'Without asking' },
                  { value: 'ask', label: 'Ask me first' },
                ]}
                onChange={(decision) =>
                  setPolicy({ tools: policy.tools.map((r, j) => (j === i ? { ...r, decision } : r)) })
                }
              />
            </View>
          );
        })}
        <Divider />
        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
          <View style={{ flex: 1, gap: 4 }}>
            <T variant="smallMedium">Sending, deleting and sharing</T>
            <Hi
              tone="muted"
              text={
                previews
                  ? '**On.** Your phone shows the recipient, subject and the first 300 characters, kept in the cloud only while you decide.'
                  : '**Off: always refused.** Turn on to be asked with a preview of what would be sent.'
              }
            />
          </View>
          <Toggle
            value={previews}
            label="Ask me with a preview before sending, deleting or sharing"
            testID="wf-previews"
            onChange={(on) => {
              const rest = { ...policy };
              delete rest.sensitivePreview;
              delete rest.sensitiveTools;
              onChange({ ...def, policy: on ? { ...rest, sensitivePreview: 'on' } : rest });
            }}
          />
        </View>
      </Group>

      <Group title="Tell me">
        <ToggleRow
          label="When it fails"
          value={def.notify.onFailure}
          onChange={(onFailure) => onChange({ ...def, notify: { ...def.notify, onFailure } })}
        />
        <ToggleRow
          label="When it finishes"
          value={def.notify.onSuccess}
          onChange={(onSuccess) => onChange({ ...def, notify: { ...def.notify, onSuccess } })}
        />
      </Group>
    </View>
  );
}

function ToggleRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <T variant="body" style={{ flex: 1 }}>
        {label}
      </T>
      <Toggle value={value} label={label} onChange={onChange} />
    </View>
  );
}

/** An app step: which connected app, which of its actions, and what to pass it. */
function AppStepFields({
  step,
  apps,
  names,
  onChange,
}: {
  step: AppStep;
  apps: IntegrationMirror[];
  names: WorkflowApps;
  onChange: (s: AppStep) => void;
}) {
  const app = apps.find((a) => a.id === step.integration);
  const tool = app?.tools.find((t) => t.name === step.tool);
  const [inputs, setInputs] = useState(() => JSON.stringify(step.args));
  const [bad, setBad] = useState(false);
  return (
    <>
      {apps.length ? (
        <PickRow
          label="App"
          value={step.integration}
          placeholder="Choose an app"
          options={apps.map((a) => {
            const account = appAccount(a);
            return {
              value: a.id,
              label: a.name,
              selected: appLabel(a.id, names),
              icon: <ConnectorIcon integration={a} size={28} />,
              ...(account ? { note: account } : {}),
            };
          })}
          onPick={(id) => {
            const next = apps.find((a) => a.id === id);
            onChange({ ...step, integration: id, tool: next?.tools[0]?.name ?? '' });
          }}
        />
      ) : (
        <Field
          label="App"
          value={step.integration}
          placeholder="gmail"
          autoCapitalize="none"
          autoCorrect={false}
          hint="Your PC's apps couldn't be loaded. Type the app's id."
          onChangeText={(integration) => onChange({ ...step, integration: integration.trim() })}
        />
      )}
      {app ? (
        <PickRow
          label="Action"
          value={step.tool}
          placeholder="Choose an action"
          options={app.tools.map((t) => ({
            value: t.name,
            label: `${t.title ?? humanTool(t.name)}${t.sensitive ? ' (sensitive)' : t.readOnly ? ' (reads only)' : ''}`,
            ...(t.description ? { note: t.description } : {}),
          }))}
          onPick={(name) => onChange({ ...step, tool: name })}
        />
      ) : (
        <Field
          label="Action"
          value={step.tool}
          placeholder="search_threads"
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={(t) => onChange({ ...step, tool: t.trim() })}
        />
      )}
      {tool?.sensitive && (
        <T variant="caption" tone="warning">
          This action can send, delete or share. It runs only if previews are turned on below, and only after
          you approve it.
        </T>
      )}
      <Field
        label="Inputs"
        value={inputs}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
        error={
          bad ? 'Not valid yet. Example: { "query": "is:unread" }. The last valid inputs are kept.' : null
        }
        hint="What to pass to the action, as JSON. Leave {} when it needs nothing."
        onChangeText={(t) => {
          setInputs(t);
          try {
            const v: unknown = JSON.parse(t || '{}');
            if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
            setBad(false);
            onChange({ ...step, args: v as AppStep['args'] });
          } catch {
            setBad(true);
          }
        }}
      />
    </>
  );
}

/** The time a schedule runs: shown as a time; tapping it opens the hour and minute wheels. */
function TimeField({ value, onChange }: { value: string; onChange: (hhmm: string) => void }) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <T variant="smallMedium">At</T>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`Time: ${clockWords(value)}. Change it`}
        testID="wf-time"
        onPress={() => setOpen(true)}
        scale={0.98}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          height: 50,
          paddingHorizontal: 14,
          borderRadius: radius.lg,
          borderWidth: 1.5,
          borderColor: c.input,
          backgroundColor: c.card,
        }}
      >
        <Clock size={18} color={c.mutedForeground} />
        <T variant="body" style={{ flex: 1 }}>
          {clockWords(value)}
        </T>
      </Press>
      {open && <TimeSheet open={open} value={value} onClose={() => setOpen(false)} onPick={onChange} />}
    </View>
  );
}
