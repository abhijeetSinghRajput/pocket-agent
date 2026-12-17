import { freshness, timeAgo, type WorkflowAskView } from '@pocket-agent/core';
import { useRouter } from 'expo-router';
import { ShieldCheck } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { IntegrationDetails } from '@/features/approvals/integration-details';
import { ApiClientError } from '@/lib/api';
import { enter, exit, layout } from '@/lib/motion';
import {
  decideAsk,
  requestErrorText,
  useRefreshWorkflows,
  useWorkflowAsks,
  useWorkflows,
} from '@/lib/workflows';
import { Button, buzz, T, thud } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Screen } from '@/ui/screen';
import { useToast } from '@/ui/toast';
import { NeedsPcOnline, RowCard, stamp } from './parts';

const DECIDE_ERRORS: Record<string, string> = {
  already_decided: 'Already answered.',
  expired: 'This request expired.',
};

function AskCard({
  ask: a,
  online,
  highlighted,
  index,
  onDecided,
}: {
  ask: WorkflowAskView;
  online: boolean;
  highlighted: boolean;
  index: number;
  /** `decision`: what this phone just recorded, or null when it failed. */
  onDecided: (decision: 'allow' | 'deny' | null) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(decision);
    thud();
    let recorded: 'allow' | 'deny' | null = null;
    try {
      await decideAsk(a.askId, decision);
      recorded = decision;
      buzz(true);
      toast({ title: decision === 'allow' ? 'Allowed' : 'Denied', tone: 'success', key: `ask-${a.askId}` });
    } catch (err) {
      buzz(false);
      const known = err instanceof ApiClientError ? DECIDE_ERRORS[err.code] : undefined;
      toast({ title: known ?? requestErrorText(err), tone: 'danger', key: `ask-${a.askId}` });
    } finally {
      setBusy(null);
      onDecided(recorded);
    }
  };
  return (
    <Animated.View entering={enter.rise(index)} exiting={exit.fade} layout={layout}>
      <RowCard accent={highlighted} testID="workflow-ask">
        <T variant="captionMedium" tone="muted" numberOfLines={1}>
          {a.workflowName}
          {a.stepId ? ` · ${a.stepId}` : ''}
        </T>
        <T variant="bodyMedium">{a.message}</T>
        {/* A sensitive tool's preview: sent by the server only while the approval waits. */}
        {a.preview && <IntegrationDetails preview={a.preview} />}
        {a.tool && (
          <T variant="mono" selectable numberOfLines={2}>
            {a.tool}
          </T>
        )}
        <T variant="caption" tone="muted">
          Asked {stamp(a.createdAt)}
          {a.expiresAt ? ` · expires ${timeAgo(a.expiresAt)}` : ''}
        </T>
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
          <Button
            label="Deny"
            variant="outline"
            style={{ flex: 1 }}
            full
            testID="workflow-ask-deny"
            loading={busy === 'deny'}
            disabled={!online || busy !== null}
            onPress={() => void decide('deny')}
          />
          <Button
            label="Allow"
            style={{ flex: 1 }}
            full
            testID="workflow-ask-allow"
            loading={busy === 'allow'}
            disabled={!online || busy !== null}
            onPress={() => void decide('allow')}
          />
        </View>
        <NeedsPcOnline online={online} />
        <Button
          label="Open the run"
          variant="ghost"
          size="sm"
          onPress={() =>
            router.push({
              pathname: '/workflows/[id]/runs/[runId]',
              params: { id: a.workflowId, runId: a.runId },
            })
          }
        />
      </RowCard>
    </Animated.View>
  );
}

/** Run approvals: a workflow run asking before a step or tool. A notification opens one (`askId`). */
export function AsksScreen({ askId }: { askId?: string }) {
  const asks = useWorkflowAsks();
  const list = useWorkflows();
  const refreshAll = useRefreshWorkflows();
  const devices = list.state.data?.devices ?? [];
  const items = asks.state.data ?? [];
  // The opened request first.
  const sorted = askId
    ? [...items].sort((x, y) => Number(y.askId === askId) - Number(x.askId === askId))
    : items;
  const missing = !!askId && asks.state.status === 'ready' && !items.some((a) => a.askId === askId);
  // Answered here a moment ago: say so, not "already answered" (Stage A device finding 2026-12-17).
  const [answered, setAnswered] = useState<Record<string, 'allow' | 'deny'>>({});
  const mine = askId ? answered[askId] : undefined;

  return (
    <Screen
      title="Run approvals"
      subtitle="Workflow runs waiting for your decision"
      back
      tabBar={false}
      onRefresh={() => void Promise.all([asks.refresh(), list.refresh()])}
      refreshing={asks.refreshing}
      contentStyle={{ paddingHorizontal: 16, gap: 12 }}
    >
      {asks.state.status === 'loading' && (
        <Animated.View exiting={exit.fade} accessibilityState={{ busy: true }}>
          <Skeleton height={150} />
        </Animated.View>
      )}
      {asks.state.status === 'error' && <Notice>{asks.state.error}</Notice>}
      {missing &&
        (mine ? (
          <Notice tone="muted">
            {mine === 'allow' ? 'You allowed this request.' : 'You denied this request.'}
          </Notice>
        ) : (
          <Notice tone="muted">This request was already answered or expired.</Notice>
        ))}
      {asks.state.status === 'ready' && items.length === 0 && (
        <EmptyState
          icon={ShieldCheck}
          title="Nothing waiting"
          body="When a workflow run asks before a step or a tool, it shows up here."
        />
      )}
      {sorted.map((a, i) => (
        <AskCard
          key={a.askId}
          ask={a}
          index={i}
          highlighted={a.askId === askId}
          // Until the PCs load, the API decides (it refuses with "PC offline").
          online={!list.state.data || freshness(devices.find((d) => d.deviceId === a.deviceId)).online}
          onDecided={(d) => {
            if (d) setAnswered((m) => ({ ...m, [a.askId]: d }));
            void refreshAll();
          }}
        />
      ))}
    </Screen>
  );
}
