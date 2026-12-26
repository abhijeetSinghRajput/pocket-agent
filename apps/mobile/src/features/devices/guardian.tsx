import {
  guardianConditionText,
  guardianFacts,
  guardianOfflineNotice,
  guardianStatus,
  timeAgo,
} from '@pocket-agent/core';
import { GuardianView, type DeviceDto } from '@pocket-agent/protocol';
import { ChevronRight, ShieldCheck } from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { z } from 'zod';
import { ApiClientError, apiRequest } from '@/lib/api';
import { enter, exit, layout } from '@/lib/motion';
import { usePoll } from '@/lib/query';
import { useTheme } from '@/lib/theme';
import { Button, Dot, Press, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { GroupTile } from '@/ui/group-tile';
import { Sheet } from '@/ui/sheet';

const GuardianResponse = z.object({ guardian: GuardianView });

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
    </Sheet>
  );
}
