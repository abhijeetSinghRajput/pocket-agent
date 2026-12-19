import {
  clockTime,
  failureText,
  freshness,
  logLine,
  runStatusText,
  STEP_KIND_LABEL,
  type RunDetailResponse,
  type WorkflowApps,
} from '@pocket-agent/core';
import {
  TERMINAL_RUN_STATUSES,
  type IntegrationMirror,
  type ProviderId,
  type RunStatus,
} from '@pocket-agent/protocol';
import { Square } from 'lucide-react-native';
import { useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { enter, layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { requestErrorText, useRefreshWorkflows, useWorkflowRun, workflowRequest } from '@/lib/workflows';
import { Badge, Button, buzz, Card, Divider, Dot, T } from '@/ui/core';
import { Notice, Roll, Skeleton } from '@/ui/feedback';
import { GROUP_GAP } from '@/ui/group-tile';
import { NavBar } from '@/ui/screen';
import { useToast } from '@/ui/toast';
import {
  AppIcon,
  FreshnessBanner,
  Hi,
  InfoRow,
  JsonBlock,
  NeedsPcOnline,
  RowCard,
  Technical,
  runTone,
  Section,
  stamp,
  useWorkflowApps,
  AgentLabel,
} from './parts';
import { Markdown } from '@/features/chat/markdown';
import { AgentLogo } from '@/features/sessions/badges';
import { CopyIconButton } from '@/ui/copy';
import { useHighlighted } from './use-highlighted';

type Step = RunDetailResponse['steps'][number];
type Log = RunDetailResponse['logs'][number];

/** The newest logs first shown; the rest on demand (a run can have thousands). */
const LOGS_SHOWN = 100;

function StepCard({
  step: s,
  online,
  index,
  first,
  last,
}: {
  step: Step;
  online: boolean;
  index: number;
  first: boolean;
  last: boolean;
}) {
  const failure = failureText(s.failureCode);
  return (
    // No entering of its own: it is inside a section that rises (nested entering animations can stay
    // invisible on Android).
    <Animated.View layout={layout}>
      <RowCard first={first} last={last} testID="workflow-step">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <T variant="bodyMedium" numberOfLines={1} style={{ flex: 1 }}>
            {s.stepId}
          </T>
          {s.finalText ? <CopyIconButton value={s.finalText} label="Copy the report" size={32} /> : null}
          <Badge label={runStatusText(s.status, online)} tone={runTone(s.status)} />
        </View>
        <T variant="caption" tone="muted">
          {s.kind in STEP_KIND_LABEL ? STEP_KIND_LABEL[s.kind as keyof typeof STEP_KIND_LABEL] : s.kind}
          {s.attempt > 1 ? ` · attempt ${s.attempt}` : ''} · {stamp(s.startedAt)}
          {s.endedAt ? ` → ${stamp(s.endedAt)}` : ''}
        </T>
        {failure && (
          <T variant="small" tone="danger">
            {failure}
            {s.failureDetail ? ` ${s.failureDetail}` : ''}
          </T>
        )}
        {/* The AI's report is Markdown (bold, lists, links): shown as the chat shows a reply. */}
        {s.finalText ? <Markdown text={s.finalText} contained /> : null}
        {/* An AI step without a result format keeps its answer as both: show it once. */}
        {s.output !== null && s.output !== undefined && s.output !== s.finalText && (
          <JsonBlock value={s.output} maxHeight={220} />
        )}
      </RowCard>
    </Animated.View>
  );
}

const LOG_TONE = { muted: 'mutedForeground', ok: 'success', bad: 'destructive', ask: 'warning' } as const;

/** One thing the run did, as a sentence with its time; the raw entry is under "Raw log". */
/** Lines the agent itself wrote (its result, its reply, the end of its turn): they get its logo. */
const AGENT_LOG_KINDS = new Set(['result.reported', 'assistant', 'transport.end']);

/** The width of the timeline's left column (logos, dots and the line between them). */
const MARK = 22;

/**
 * One thing the run did, as a point on a timeline: its logo (or a dot) on a vertical line that joins it
 * to the next. An app call reads at a glance: the app, its action as a tag, the account under it.
 */
function LogLine({
  log,
  apps,
  mirrors,
  agentId,
  last,
}: {
  log: Log;
  apps?: WorkflowApps | undefined;
  mirrors: readonly IntegrationMirror[];
  /** The run's agent (its logo on the agent's own lines). */
  agentId?: string | undefined;
  /** The last point: no line below it. */
  last: boolean;
}) {
  const { c } = useTheme();
  const line = logLine(log.kind, log.data, apps);
  const call = line.call;
  const mark = line.integration ? (
    <AppIcon id={line.integration} mirrors={mirrors} size={MARK} />
  ) : agentId && AGENT_LOG_KINDS.has(log.kind) ? (
    <AgentLogo provider={agentId as ProviderId} size={MARK} />
  ) : (
    <View style={{ width: MARK, height: MARK, alignItems: 'center', justifyContent: 'center' }}>
      <Dot color={c[LOG_TONE[line.tone]]} size={8} />
    </View>
  );
  return (
    <View style={{ flexDirection: 'row', gap: 12 }}>
      <View style={{ width: MARK, alignItems: 'center' }}>
        {mark}
        {!last && (
          <View
            style={{
              flex: 1,
              width: 1.5,
              minHeight: 10,
              marginVertical: 4,
              borderRadius: 1,
              backgroundColor: c.border,
            }}
          />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
          {call ? (
            <View
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: MARK,
                flexDirection: 'row',
                alignItems: 'center',
                flexWrap: 'wrap',
                columnGap: 8,
                rowGap: 4,
              }}
            >
              <T variant="bodyMedium" numberOfLines={1} style={{ flexShrink: 1 }}>
                {call.app}
              </T>
              <Badge label={call.action} />
            </View>
          ) : (
            <Hi
              text={line.text}
              tone={line.tone === 'muted' ? 'muted' : 'default'}
              style={{ flex: 1, marginTop: 1 }}
            />
          )}
          <T variant="caption" tone="muted" style={{ marginTop: 3 }}>
            {log.at ? clockTime(log.at) : `#${log.seq}`}
          </T>
        </View>
        {call?.account && (
          <T variant="caption" tone="muted" numberOfLines={1} style={{ marginTop: 2 }}>
            {call.account}
          </T>
        )}
        {call?.problem && (
          <T variant="caption" tone={line.tone === 'ask' ? 'warning' : 'danger'} style={{ marginTop: 2 }}>
            {call.problem}
          </T>
        )}
      </View>
    </View>
  );
}

/** The PC's apps name the calls (and show their logos) when the PC is known. */
function NamedLogLines({
  logs,
  deviceId,
  agentId,
}: {
  logs: Log[];
  deviceId: string;
  agentId?: string | undefined;
}) {
  const { apps, mirrors } = useWorkflowApps(deviceId);
  return logs.map((l, i) => (
    <LogLine
      key={l.seq}
      log={l}
      apps={apps}
      mirrors={mirrors}
      agentId={agentId}
      last={i === logs.length - 1}
    />
  ));
}

/**
 * One run, from the cloud copy: status (never "running now" while the PC is offline), why it failed,
 * each step with its output, and the logs. Cancel needs the PC online.
 */
export function RunDetailScreen({ workflowId, runId }: { workflowId: string; runId: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const run = useWorkflowRun(runId);
  const refreshAll = useRefreshWorkflows();
  const [cancelling, setCancelling] = useState(false);
  const [allLogs, setAllLogs] = useState(false);

  if (run.state.status !== 'ready')
    return (
      <View style={{ flex: 1, backgroundColor: c.background }}>
        <NavBar title="Run" />
        <View style={{ padding: 16, gap: 12 }}>
          {run.state.status === 'loading' ? (
            <View style={{ gap: 12 }} accessibilityState={{ busy: true }}>
              <Skeleton height={44} />
              <Skeleton height={140} />
            </View>
          ) : (
            <>
              <Notice>{run.state.error}</Notice>
              <Button label="Try again" variant="outline" size="sm" onPress={() => void run.refresh()} />
            </>
          )}
        </View>
      </View>
    );

  const { device, run: r, steps, logs } = run.state.data;
  const online = freshness(device).online;
  const going = !TERMINAL_RUN_STATUSES.has(r.status as RunStatus);
  const failure = failureText(r.failureCode);
  const shownLogs = allLogs ? logs : logs.slice(-LOGS_SHOWN);

  const cancel = async () => {
    setCancelling(true);
    try {
      await workflowRequest(workflowId || r.workflowId, { op: 'cancelRun', runId: r.runId });
      buzz(true);
      toast({ title: 'Cancelling the run', tone: 'success', key: 'workflow-cancel' });
    } catch (err) {
      buzz(false);
      toast({ title: requestErrorText(err), tone: 'danger', key: 'workflow-cancel' });
    } finally {
      setCancelling(false);
      void refreshAll();
    }
  };

  const usage = r.usage
    ? [
        r.usage.inputTokens !== undefined ? `${r.usage.inputTokens} in` : null,
        r.usage.outputTokens !== undefined ? `${r.usage.outputTokens} out` : null,
        r.usage.costUsd !== undefined ? `$${r.usage.costUsd.toFixed(2)}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <NavBar title={r.workflowName} />
      <ScrollView
        contentContainerStyle={{ padding: 16, gap: 22, paddingBottom: insets.bottom + 32 }}
        refreshControl={
          <RefreshControl
            refreshing={run.refreshing}
            onRefresh={() => void run.refresh()}
            tintColor={c.primary}
            colors={[c.primary]}
            progressBackgroundColor={c.card}
          />
        }
      >
        <FreshnessBanner device={device} />

        <Animated.View entering={enter.rise(0)}>
          <Card style={{ padding: 16, gap: 10 }}>
            <View testID="workflow-run-status">
              <Roll text={runStatusText(r.status, online)} variant="heading" tone={runTone(r.status)} />
            </View>
            {failure && (
              <T variant="small" tone="danger" testID="workflow-run-failure">
                {failure}
                {r.failureDetail ? ` ${r.failureDetail}` : ''}
              </T>
            )}
            <Divider />
            <InfoRow label="Started" value={stamp(r.startedAt)} />
            <InfoRow label="Ended" value={r.endedAt ? stamp(r.endedAt) : '—'} />
            <InfoRow label="Revision" value={String(r.rev)} />
            <InfoRow
              label="Trigger"
              value={
                r.trigger.kind === 'manual'
                  ? 'Run now'
                  : r.trigger.kind === 'retry'
                    ? 'Retry'
                    : `Schedule${r.trigger.catchUp ? ' (catch-up)' : ''}${
                        r.trigger.scheduledFor ? `, due ${stamp(r.trigger.scheduledFor)}` : ''
                      }`
              }
            />
            {r.agent && (
              <InfoRow
                label="Agent"
                value={
                  <AgentLabel agentId={r.agent.id} {...(r.agent.model ? { extra: r.agent.model } : {})} />
                }
              />
            )}
            {usage !== '' && <InfoRow label="Usage" value={usage} />}
            {r.truncated && (
              <T variant="caption" tone="muted">
                Some output was too long to sync and was shortened.
              </T>
            )}
            {going && (
              <>
                <Button
                  label={cancelling ? 'Cancelling…' : 'Cancel run'}
                  icon={Square}
                  variant="outline"
                  size="sm"
                  testID="workflow-run-cancel"
                  loading={cancelling}
                  disabled={!online}
                  onPress={() => void cancel()}
                />
                <NeedsPcOnline online={online} />
              </>
            )}
          </Card>
        </Animated.View>

        <Section title="Steps" index={1}>
          {steps.length === 0 && (
            <T variant="small" tone="muted">
              No steps synced yet.
            </T>
          )}
          <View style={{ gap: GROUP_GAP }}>
            {steps.map((s, i) => (
              <StepCard
                key={`${s.stepId}:${s.attempt}`}
                step={s}
                online={online}
                index={i}
                first={i === 0}
                last={i === steps.length - 1}
              />
            ))}
          </View>
        </Section>

        <Section
          title="What happened"
          index={2}
          right={
            logs.length > LOGS_SHOWN && !allLogs ? (
              <Button
                label={`Show all ${logs.length}`}
                size="sm"
                variant="ghost"
                onPress={() => setAllLogs(true)}
              />
            ) : undefined
          }
        >
          {logs.length === 0 ? (
            <T variant="small" tone="muted">
              Nothing recorded yet.
            </T>
          ) : (
            // A timeline in one card: each entry joined to the next by a line.
            <Card style={{ padding: 16, gap: 12 }}>
              {device ? (
                <NamedLogLines logs={shownLogs} deviceId={device.deviceId} agentId={r.agent?.id} />
              ) : (
                shownLogs.map((l, i) => (
                  <LogLine
                    key={l.seq}
                    log={l}
                    mirrors={[]}
                    agentId={r.agent?.id}
                    last={i === shownLogs.length - 1}
                  />
                ))
              )}
              <Divider />
              <Technical label="Raw log" testID="run-logs-raw">
                {shownLogs.map((l) => (
                  <View key={l.seq} style={{ gap: 2 }}>
                    <T variant="mono" tone="muted" style={{ fontSize: 12 }}>
                      {l.kind}
                    </T>
                    {Object.keys(l.data).length > 0 && <LogData data={l.data} />}
                  </View>
                ))}
              </Technical>
            </Card>
          )}
        </Section>
      </ScrollView>
    </View>
  );
}

/** A log entry's data as one line of JSON, coloured like code in the chat. */
function LogData({ data }: { data: unknown }) {
  const text = JSON.stringify(data);
  const coloured = useHighlighted(text, 'json');
  return (
    <T variant="mono" selectable style={{ fontSize: 12.5, lineHeight: 18 }}>
      {coloured}
    </T>
  );
}
