import {
  clockTime,
  failureText,
  freshness,
  agentName,
  logLine,
  plainText,
  type LogLine as LogLineT,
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
import { Check, ChevronDown, CircleAlert, CircleCheck, CircleX, Square, X } from 'lucide-react-native';
import { useState } from 'react';
import { RefreshControl, ScrollView, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { dur, ease, enter, layout } from '@/lib/motion';
import { useTheme } from '@/lib/theme';
import { requestErrorText, useRefreshWorkflows, useWorkflowRun, workflowRequest } from '@/lib/workflows';
import { Badge, Button, buzz, Card, Divider, Dot, Press, T } from '@/ui/core';
import { Notice, Roll, Skeleton } from '@/ui/feedback';
import { GROUP_GAP } from '@/ui/group-tile';
import { NavBar } from '@/ui/screen';
import { useToast } from '@/ui/toast';
import {
  AppIcon,
  FreshnessBanner,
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

/** Lines the agent itself wrote (its result, its reply, the end of its turn): grouped under its logo. */
const AGENT_LOG_KINDS = new Set(['result.reported', 'assistant', 'transport.end']);

/** The width of the timeline's left column (logos, ticks and the line between them). */
const MARK = 24;

type Item = { label: string; count: number; tone: LogLineT['tone']; problem: string | null };
/** One point of the timeline: a moment (run started, run complete…), or an app (or the agent) with what it did. */
type Node =
  | {
      kind: 'event';
      key: string;
      text: string;
      tone: LogLineT['tone'];
      at: string | null;
      end: boolean;
      start: boolean;
    }
  | {
      kind: 'app';
      key: string;
      integration: string | null;
      agent: boolean;
      name: string;
      account: string | null;
      items: Item[];
    };

const sentenceCase = (s: string) => s.replace(/^./, (x) => x.toUpperCase());

/**
 * The run's log as a short timeline: calls one after another to the same app become one point with
 * each action once and how many times it ran ("Label thread ×7"); the agent's own lines go under
 * its logo; a step starting or finishing well is left out (failures stay).
 */
function timeline(logs: Log[], apps: WorkflowApps | undefined, agentId: string | undefined): Node[] {
  const out: Node[] = [];
  const agentTitle = agentId ? agentName(agentId) : 'Agent';
  const add = (
    key: string,
    group: Omit<Extract<Node, { kind: 'app' }>, 'items' | 'key' | 'kind'>,
    item: Item,
  ) => {
    const last = out[out.length - 1];
    const same = last?.kind === 'app' && last.agent === group.agent && last.integration === group.integration;
    const node = same ? last : { kind: 'app' as const, key, ...group, items: [] };
    if (!same) out.push(node);
    const twin = node.items.find((x) => x.label === item.label && x.problem === item.problem);
    if (twin) twin.count += 1;
    else node.items.push(item);
  };
  for (const l of logs) {
    const line = logLine(l.kind, l.data, apps);
    const key = String(l.seq);
    if (line.call) {
      add(
        key,
        {
          integration: line.integration ?? null,
          agent: false,
          name: line.call.app,
          account: line.call.account,
        },
        { label: sentenceCase(line.call.action), count: 1, tone: line.tone, problem: line.call.problem },
      );
    } else if (AGENT_LOG_KINDS.has(l.kind)) {
      const label = l.kind === 'result.reported' ? 'Reported its result' : plainText(line.text);
      add(
        key,
        { integration: null, agent: true, name: agentTitle, account: null },
        {
          label,
          count: 1,
          tone: line.tone,
          problem: null,
        },
      );
    } else if (l.kind === 'step.started' || (l.kind === 'step.ended' && line.tone === 'ok')) {
      continue;
    } else {
      const ok = l.kind === 'run.ended' && line.tone === 'ok';
      out.push({
        kind: 'event',
        key,
        text: l.kind === 'run.started' ? 'Run started' : ok ? 'Run complete' : plainText(line.text),
        tone: line.tone,
        at: l.at ?? null,
        end: l.kind === 'run.ended',
        start: l.kind === 'run.started',
      });
    }
  }
  return out;
}

/** The line down the left column from a point to the next. */
function Rail() {
  const { c } = useTheme();
  return (
    <View
      style={{
        flex: 1,
        width: 1.5,
        minHeight: 12,
        marginVertical: 4,
        borderRadius: 1,
        backgroundColor: c.border,
      }}
    />
  );
}

function EventPoint({ node, last }: { node: Extract<Node, { kind: 'event' }>; last: boolean }) {
  const { c } = useTheme();
  const bad = node.tone === 'bad';
  // A start gets a tick, the end a filled check (or a cross), anything else a quiet dot.
  const Icon = bad ? CircleX : node.end ? CircleCheck : node.start ? Check : null;
  const color = bad ? c.destructive : node.end ? c.success : c.mutedForeground;
  return (
    <View style={{ flexDirection: 'row', gap: 12 }}>
      <View style={{ width: MARK, alignItems: 'center' }}>
        <View style={{ height: MARK, justifyContent: 'center' }}>
          {Icon ? (
            <Icon size={node.end ? 20 : 17} color={color} strokeWidth={node.end ? 2.2 : 2.4} />
          ) : (
            <Dot color={c.mutedForeground} size={7} />
          )}
        </View>
        {!last && <Rail />}
      </View>
      <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', gap: 8, paddingBottom: last ? 0 : 14 }}>
        <T
          variant={node.end ? 'bodyMedium' : 'body'}
          tone={bad ? 'danger' : node.end ? 'default' : 'muted'}
          style={{ flex: 1, marginTop: 1 }}
        >
          {node.text}
        </T>
        {node.at && (
          <T variant="caption" tone="muted" style={{ marginTop: 4 }}>
            {clockTime(node.at)}
          </T>
        )}
      </View>
    </View>
  );
}

function AppPoint({
  node,
  last,
  mirrors,
  agentId,
}: {
  node: Extract<Node, { kind: 'app' }>;
  last: boolean;
  mirrors: readonly IntegrationMirror[];
  agentId: string | undefined;
}) {
  const { c } = useTheme();
  const [open, setOpen] = useState(true);
  const turn = useSharedValue(1);
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${(turn.value - 1) * 90}deg` }] }));
  const toggle = () => {
    turn.set(withTiming(open ? 0 : 1, { duration: dur.quick, easing: ease.out }));
    setOpen(!open);
  };
  const total = node.items.reduce((n, x) => n + x.count, 0);
  return (
    <View style={{ flexDirection: 'row', gap: 12 }}>
      <View style={{ width: MARK, alignItems: 'center' }}>
        {node.integration ? (
          <AppIcon id={node.integration} mirrors={mirrors} size={MARK} />
        ) : node.agent && agentId ? (
          <AgentLogo provider={agentId as ProviderId} size={MARK} />
        ) : (
          <View style={{ height: MARK, justifyContent: 'center' }}>
            <Dot color={c.mutedForeground} size={8} />
          </View>
        )}
        {!last && <Rail />}
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : 14 }}>
        <Press
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`${node.name}${node.account ? `, ${node.account}` : ''}: ${total} ${total === 1 ? 'action' : 'actions'}`}
          onPress={toggle}
          scale={0.99}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: MARK }}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
            <T variant="bodyMedium" numberOfLines={1} style={{ flexShrink: 0 }}>
              {node.name}
            </T>
            {node.account && (
              <T variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                {node.account}
              </T>
            )}
          </View>
          {!open && (
            <T variant="caption" tone="muted">
              {total}
            </T>
          )}
          <Animated.View style={chevron}>
            <ChevronDown size={18} color={c.primary} strokeWidth={2.2} />
          </Animated.View>
        </Press>
        {open && (
          <View style={{ gap: 6, paddingTop: 6 }}>
            {node.items.map((x) => {
              const color =
                x.tone === 'bad' ? c.destructive : x.tone === 'ask' ? c.warning : c.mutedForeground;
              const Icon = x.tone === 'bad' ? X : x.tone === 'ask' ? CircleAlert : Check;
              return (
                <View key={`${x.label}|${x.problem ?? ''}`} style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ height: 20, justifyContent: 'center' }}>
                    <Icon size={15} color={color} strokeWidth={2.4} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T variant="small" style={{ lineHeight: 20 }}>
                      {x.label}
                      {x.count > 1 && (
                        <T variant="small" tone="muted">
                          {'  '}×{x.count}
                        </T>
                      )}
                    </T>
                    {x.problem && (
                      <T variant="caption" tone={x.tone === 'ask' ? 'warning' : 'danger'}>
                        {x.problem}
                      </T>
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );
}

/** The run's log as a timeline; with the PC known, its apps name the calls and show their logos. */
function Timeline({
  logs,
  deviceId,
  agentId,
}: {
  logs: Log[];
  deviceId: string | null;
  agentId?: string | undefined;
}) {
  return deviceId ? (
    <NamedTimeline logs={logs} deviceId={deviceId} agentId={agentId} />
  ) : (
    <Points logs={logs} mirrors={[]} agentId={agentId} />
  );
}

function NamedTimeline({
  logs,
  deviceId,
  agentId,
}: {
  logs: Log[];
  deviceId: string;
  agentId?: string | undefined;
}) {
  const { apps, mirrors } = useWorkflowApps(deviceId);
  return <Points logs={logs} apps={apps} mirrors={mirrors} agentId={agentId} />;
}

function Points({
  logs,
  apps,
  mirrors,
  agentId,
}: {
  logs: Log[];
  apps?: WorkflowApps;
  mirrors: readonly IntegrationMirror[];
  agentId?: string | undefined;
}) {
  const nodes = timeline(logs, apps, agentId);
  return nodes.map((n, i) =>
    n.kind === 'event' ? (
      <EventPoint key={n.key} node={n} last={i === nodes.length - 1} />
    ) : (
      <AppPoint key={n.key} node={n} last={i === nodes.length - 1} mirrors={mirrors} agentId={agentId} />
    ),
  );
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
            // A timeline in one card: each point joined to the next by a line.
            <Card style={{ padding: 16, gap: 14 }}>
              <Timeline logs={shownLogs} deviceId={device?.deviceId ?? null} agentId={r.agent?.id} />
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
