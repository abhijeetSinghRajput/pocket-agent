import {
  guardianActionButtons,
  guardianActionError,
  guardianActionOpen,
  guardianActionStatusText,
  guardianActionWords,
  guardianConditionText,
  guardianFacts,
  guardianOfflineNotice,
  guardianStatus,
  timeAgo,
  type GuardianActionWords,
} from '@pocket-agent/core';
import { GuardianActionView, GuardianView, type DeviceDto } from '@pocket-agent/protocol';
import { ChevronRight, ShieldCheck } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { z } from 'zod';
import { API_URL, ApiClientError, apiRequest, authHeaders } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { newId } from '@/features/chat/upload';
import { SelectTextSheet } from '@/features/chat/select-text-sheet';
import { enter, exit, layout } from '@/lib/motion';
import { usePoll } from '@/lib/query';
import { useTheme } from '@/lib/theme';
import { Button, Dot, Press, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { GroupTile } from '@/ui/group-tile';
import { Sheet } from '@/ui/sheet';
import { ScrollView } from 'react-native';

const GuardianResponse = z.object({ guardian: GuardianView });
const GuardianActionResponse = z.object({ action: GuardianActionView });
const GuardianActionsResponse = z.object({ actions: z.array(GuardianActionView) });

/**
 * The Guardian's remote actions for a PC (G2), newest first: refreshed by `guardian.action.changed`, polled every
 * 10 s while shown as a net. `null` while the server has no G2 yet (404): nothing is offered.
 */
function useGuardianActions(deviceId: string) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/devices/${deviceId}/guardian/actions`, GuardianActionsResponse, { signal })
        .then((r): GuardianActionView[] | null => r.actions)
        .catch((err: unknown) => {
          if (err instanceof ApiClientError && err.status === 404) return null;
          throw err;
        }),
    [deviceId],
  );
  const poll = usePoll(['guardian-actions', deviceId], fetcher, 10_000, 10_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'guardian.action.changed',
  );
  return poll;
}

/** Polled every 45 s while shown (no live event for it yet), live or not. */
function useGuardian(deviceId: string) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/devices/${deviceId}/guardian`, GuardianResponse, { signal })
        .then((r): GuardianView | null => r.guardian)
        // A server without the Guardian yet: nothing to show (not an error).
        .catch((err: unknown) => {
          if (err instanceof ApiClientError && err.status === 404) return null;
          throw err;
        }),
    [deviceId],
  );
  return usePoll(['guardian', deviceId], fetcher, 45_000, 45_000);
}

/**
 * The PC's Guardian: the separate process that keeps Pocket Agent recoverable and reports on its own,
 * even when Pocket Agent itself is down. One row in the PC's group; a tap opens its report, with
 * "Turn off Guardian" / "Allow Guardian". No remote repairs yet.
 */
export function GuardianRow({ device }: { device: DeviceDto }) {
  const { c } = useTheme();
  const q = useGuardian(device.id);
  const view = q.state.data ?? null;
  const [open, setOpen] = useState(false);
  // A server without the Guardian yet: no row at all.
  if (q.state.data === null) return null;
  const line = view ? guardianStatus(view) : null;
  const color =
    line?.tone === 'success' ? c.success : line?.tone === 'warning' ? c.warning : c.mutedForeground;
  const text = !view
    ? q.state.error
      ? 'Guardian: not available'
      : 'Guardian…'
    : line!.withTime
      ? `${line!.label} · ${view.status === 'reachable' ? 'last seen ' : ''}${timeAgo(view.seenAt)}`
      : line!.label;
  const offline = view ? guardianOfflineNotice(view) : null;
  const condition = view?.health && (view.health.condition !== 'ok' || offline) ? view.health : null;
  return (
    <GroupTile first={false} last={false}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={`Guardian: ${text}`}
        disabled={!view}
        onPress={() => setOpen(true)}
        scale={0.98}
        testID="device-guardian"
        style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 4 }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ShieldCheck size={18} color={color} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="body">Guardian</T>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {view && <Dot color={color} size={6} pulse={view.status === 'reachable'} />}
              <T variant="small" style={{ color }} numberOfLines={2}>
                {text}
              </T>
            </View>
          </View>
          {view && <ChevronRight size={18} color={c.mutedForeground} />}
        </View>
        {offline ? (
          <T variant="small" tone="warning" testID="guardian-offline">
            {offline}
          </T>
        ) : condition ? (
          <T variant="small" tone="muted">
            {guardianConditionText(condition.condition)}
          </T>
        ) : null}
      </Press>
      {view && (
        <GuardianSheet
          device={device}
          view={view}
          open={open}
          onClose={() => setOpen(false)}
          onChanged={() => void q.refresh()}
        />
      )}
    </GroupTile>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
      <T variant="small" tone="muted" style={{ paddingRight: 4 }}>
        {label}
      </T>
      <T variant="small" style={{ flex: 1 }} numberOfLines={4}>
        {value}
      </T>
    </View>
  );
}

/** The Guardian's report in full, and the switch: turn it off (with a confirm), or allow it again. */
function GuardianSheet({
  device,
  view,
  open,
  onClose,
  onChanged,
}: {
  device: DeviceDto;
  view: GuardianView;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = useGuardianActions(device.id);
  const [asking, setAsking] = useState<GuardianActionWords | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<string | null>(null);
  const [loadingDiagnostics, setLoadingDiagnostics] = useState<string | null>(null);
  const run = async (words: GuardianActionWords) => {
    setAsking(null);
    setSending(words.type);
    setActionError(null);
    try {
      await apiRequest(`/devices/${device.id}/guardian/actions`, GuardianActionResponse, {
        method: 'POST',
        body: {
          type: words.type,
          idempotencyKey: newId(),
          ...(words.type === 'stop-all' ? { confirmStopAll: true } : {}),
        },
      });
      buzz(true);
      void actions.refresh();
    } catch (err) {
      setActionError(guardianActionError((err as ApiClientError).code, (err as Error).message));
      buzz(false);
    } finally {
      setSending(null);
    }
  };
  const viewDiagnostics = async (a: GuardianActionView) => {
    setLoadingDiagnostics(a.id);
    setActionError(null);
    try {
      const res = await fetch(`${API_URL}/devices/${device.id}/guardian/actions/${a.id}/diagnostics`, {
        headers: authHeaders(),
      });
      if (!res.ok)
        throw new Error(
          res.status === 404
            ? 'The diagnostics are no longer kept (7 days).'
            : 'Could not load the diagnostics.',
        );
      setDiagnostics(await res.text());
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setLoadingDiagnostics(null);
    }
  };
  const offered =
    view.status === 'reachable' && actions.state.data
      ? guardianActionButtons(view.health?.desired.state ?? null)
      : [];
  const history = actions.state.data ?? [];
  const line = guardianStatus(view);
  const offline = guardianOfflineNotice(view);
  const close = () => {
    setError(null);
    setConfirmOff(false);
    onClose();
  };
  const act = async (path: 'revoke' | 'allow') => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/devices/${device.id}/guardian/${path}`, null, { method: 'POST' });
      buzz(true);
      onChanged();
      close();
    } catch (err) {
      setError((err as Error).message);
      buzz(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open={open}
      onClose={close}
      dismissable={!busy}
      title={`Guardian of ${device.name}`}
      description="The Guardian keeps Pocket Agent on this PC recoverable: it restores the supervisor and rolls a broken update back, and reports on its own even when Pocket Agent is down."
    >
      <Animated.View layout={layout} style={{ gap: 12, paddingTop: 4 }}>
        {error && <Notice>{error}</Notice>}
        {offline && <Notice tone="warning">{offline}</Notice>}
        <View style={{ gap: 6 }}>
          <Fact label="Status" value={line.withTime ? `${line.label} ${timeAgo(view.seenAt)}` : line.label} />
          {view.health && <Fact label="Condition" value={guardianConditionText(view.health.condition)} />}
          {view.health?.note && <Fact label="Note" value={view.health.note} />}
          {guardianFacts(view).map(([k, v]) => (
            <Fact key={k} label={k} value={v} />
          ))}
          <Fact
            label="Pocket Agent"
            value={view.runtime.online ? 'Connected now' : `Last seen ${timeAgo(view.runtime.lastSeenAt)}`}
          />
        </View>
        {offered.length > 0 && (
          <View style={{ gap: 8 }} testID="guardian-actions">
            <T variant="smallMedium">Remote actions</T>
            <T variant="caption" tone="muted">
              Run by the Guardian on the PC, even while Pocket Agent is down. Needs `pocket-agent guardian
              actions on` once on the PC.
            </T>
            {actionError && <Notice>{actionError}</Notice>}
            {asking ? (
              <Animated.View entering={enter.fade} exiting={exit.fade} style={{ gap: 10 }}>
                <T variant="bodyMedium">{asking.confirm?.title ?? asking.label}</T>
                <T variant="small" tone="muted">
                  {asking.confirm?.body ?? asking.description}
                </T>
                <Button
                  label={asking.confirm?.button ?? asking.label}
                  variant={asking.destructive ? 'destructive' : 'primary'}
                  size="lg"
                  full
                  testID={`guardian-action-confirm-${asking.type}`}
                  onPress={() => void run(asking)}
                />
                <Button label="Cancel" variant="outline" size="lg" full onPress={() => setAsking(null)} />
              </Animated.View>
            ) : (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {offered.map((a) => (
                  <Button
                    key={a.type}
                    label={a.label}
                    variant={a.destructive ? 'destructive' : 'outline'}
                    size="sm"
                    loading={sending === a.type}
                    disabled={sending !== null}
                    testID={`guardian-action-${a.type}`}
                    onPress={() => (a.confirm ? setAsking(a) : void run(a))}
                  />
                ))}
              </View>
            )}
            {history.length > 0 && (
              <View style={{ gap: 6, paddingTop: 4 }} testID="guardian-history">
                {history.slice(0, 10).map((a) => (
                  <View key={a.id} style={{ gap: 2 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <T variant="smallMedium">{guardianActionWords(a.type).label}</T>
                      <T
                        variant="small"
                        tone={
                          a.status === 'done'
                            ? 'success'
                            : a.status === 'failed' || a.status === 'refused' || a.status === 'expired'
                              ? 'danger'
                              : 'muted'
                        }
                        style={{ flex: 1 }}
                        numberOfLines={1}
                      >
                        {guardianActionStatusText(a.status)}
                        {guardianActionOpen(a) ? '…' : ''}
                      </T>
                      <T variant="caption" tone="muted">
                        {timeAgo(a.resultAt ?? a.requestedAt)}
                      </T>
                    </View>
                    {a.detail && (
                      <T variant="caption" tone="muted" numberOfLines={3}>
                        {a.detail}
                      </T>
                    )}
                    {a.hasDiagnostics && (
                      <Button
                        label={loadingDiagnostics === a.id ? 'Loading…' : 'View diagnostics'}
                        variant="outline"
                        size="sm"
                        loading={loadingDiagnostics === a.id}
                        testID="guardian-diagnostics"
                        onPress={() => void viewDiagnostics(a)}
                      />
                    )}
                  </View>
                ))}
              </View>
            )}
          </View>
        )}
        {view.status === 'revoked' ? (
          <Button
            label={busy ? 'Allowing…' : 'Allow Guardian'}
            size="lg"
            full
            loading={busy}
            testID="guardian-allow"
            onPress={() => void act('allow')}
          />
        ) : view.status === 'off' || view.status === 'device-revoked' ? null : !confirmOff ? (
          <Button
            label="Turn off Guardian"
            variant="outline"
            size="lg"
            full
            testID="guardian-off"
            onPress={() => setConfirmOff(true)}
          />
        ) : (
          <Animated.View entering={enter.fade} exiting={exit.fade} style={{ gap: 12 }}>
            <T variant="small" tone="muted">
              The Guardian is told at its next report and turns itself off. The PC can’t turn it back on by
              itself: you allow it again from here.
            </T>
            <Button
              label={busy ? 'Turning off…' : 'Turn off Guardian'}
              variant="destructive"
              size="lg"
              full
              loading={busy}
              testID="guardian-off-confirm"
              onPress={() => void act('revoke')}
            />
            <Button
              label="Keep it on"
              variant="outline"
              size="lg"
              full
              disabled={busy}
              onPress={() => setConfirmOff(false)}
            />
          </Animated.View>
        )}
      </Animated.View>
      <SelectTextSheet
        text={diagnostics ?? ''}
        open={diagnostics !== null}
        onClose={() => setDiagnostics(null)}
      />
    </Sheet>
  );
}
