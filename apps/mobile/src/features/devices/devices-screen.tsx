import { deviceList, formatDate, timeAgo } from '@pocket-agent/core';
import { type DeviceDto } from '@pocket-agent/protocol';
import { ChevronRight, Monitor, Plug, Plus, Workflow } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { AddDeviceSheet } from '@/features/devices/add-device-sheet';
import { AwayMode } from '@/features/devices/away-mode';
import { GuardianRow } from '@/features/devices/guardian';
import { DeviceStatusBadge, PLATFORM } from '@/features/devices/device-status';
import { apiRequest } from '@/lib/api';
import { useDevices } from '@/lib/data';
import { enter, exit, layout } from '@/lib/motion';
import { radius, useTheme } from '@/lib/theme';
import { Button, Card, IconTile, Press, T, buzz, thud } from '@/ui/core';
import { GROUP_GAP, GroupTile } from '@/ui/group-tile';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { Screen } from '@/ui/screen';
import { Sheet } from '@/ui/sheet';

function DeviceRow({
  device,
  index,
  onRevoke,
  onRename,
}: {
  device: DeviceDto;
  index: number;
  onRevoke: (d: DeviceDto) => void;
  /** Long-press: rename the PC. */
  onRename: (d: DeviceDto) => void;
}) {
  const { c } = useTheme();
  const router = useRouter();
  const { icon: Icon, label } = PLATFORM[device.platform];
  const revoked = device.status === 'Revoked';
  const seen = revoked
    ? `Revoked ${timeAgo(device.revokedAt)}`
    : device.status === 'Online'
      ? 'Connected now'
      : `Last seen ${timeAgo(device.lastHeartbeatAt)}`;
  return (
    <Animated.View
      entering={enter.rise(index)}
      exiting={exit.fade}
      layout={layout}
      testID="device-row"
      accessibilityLabel={`${device.name}, ${device.status}`}
      style={{ opacity: revoked ? 0.6 : 1 }}
    >
      {/* A grouped list, as on the MCP page: each part its own tile, round at the group's two ends. */}
      <View style={{ gap: GROUP_GAP }}>
        <GroupTile first last={revoked}>
          <Press
            accessibilityRole="button"
            accessibilityLabel={device.name}
            accessibilityHint={revoked ? undefined : 'Long-press to rename'}
            accessibilityActions={revoked ? undefined : [{ name: 'longpress', label: 'Rename' }]}
            onAccessibilityAction={() => onRename(device)}
            disabled={revoked}
            onLongPress={() => {
              thud();
              onRename(device);
            }}
            delayLongPress={350}
            haptic={false}
            scale={0.98}
            testID="device-card"
            style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}
          >
            <IconTile icon={Icon} tone="muted" />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="bodyMedium" numberOfLines={1}>
                {device.name}
              </T>
              <T variant="small" tone="muted" numberOfLines={1}>
                {label} · Agent {device.agentVersion}
              </T>
            </View>
            <View style={{ alignItems: 'flex-end', gap: 4, flexShrink: 0 }}>
              <DeviceStatusBadge status={device.status} />
              <T variant="caption" tone="muted">
                {seen}
              </T>
            </View>
          </Press>
        </GroupTile>
        {!revoked && (
          <>
            <GroupTile first={false} last={false}>
              <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
                {/* Remounts when the server value changes (e.g. switched from the PC). */}
                <AwayMode key={String(device.awayMode)} device={device} />
              </View>
            </GroupTile>
            <GuardianRow device={device} />
            <GroupTile first={false} last={false}>
              <Press
                accessibilityRole="button"
                accessibilityLabel={`MCP of ${device.name}`}
                testID="device-integrations"
                scale={0.98}
                onPress={() =>
                  router.push({ pathname: '/devices/[id]/integrations', params: { id: device.id } })
                }
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 10,
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                }}
              >
                <Plug size={18} color={c.mutedForeground} />
                <T variant="body" style={{ flex: 1 }}>
                  MCP
                </T>
                <ChevronRight size={18} color={c.mutedForeground} />
              </Press>
            </GroupTile>
            <GroupTile first={false} last={false}>
              <Press
                accessibilityRole="button"
                accessibilityLabel={`Workflows of ${device.name}`}
                testID="device-workflows"
                scale={0.98}
                onPress={() => router.push({ pathname: '/workflows', params: { deviceId: device.id } })}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 10,
                  paddingHorizontal: 16,
                  paddingVertical: 12,
                }}
              >
                <Workflow size={18} color={c.mutedForeground} />
                <T variant="body" style={{ flex: 1 }}>
                  Workflows
                </T>
                <ChevronRight size={18} color={c.mutedForeground} />
              </Press>
            </GroupTile>
            <GroupTile first={false} last>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  paddingLeft: 16,
                  paddingRight: 8,
                  paddingVertical: 6,
                }}
              >
                <T variant="caption" tone="muted">
                  Paired {formatDate(device.createdAt)}
                </T>
                <Press
                  accessibilityRole="button"
                  accessibilityLabel={`Revoke ${device.name}`}
                  onPress={() => onRevoke(device)}
                  scale={0.94}
                  style={{
                    height: 36,
                    paddingHorizontal: 12,
                    borderRadius: radius.md,
                    justifyContent: 'center',
                  }}
                >
                  <T variant="smallMedium" style={{ color: c.destructive }}>
                    Revoke
                  </T>
                </Press>
              </View>
            </GroupTile>
          </>
        )}
      </View>
    </Animated.View>
  );
}

function RevokeSheet({
  device,
  onClose,
  onRevoked,
}: {
  device: DeviceDto | null;
  onClose: () => void;
  onRevoked: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The name stays while the sheet leaves.
  const [shown, setShown] = useState<DeviceDto | null>(device);
  if (device && device !== shown) setShown(device);
  const close = () => {
    setError(null);
    onClose();
  };
  return (
    <Sheet
      open={!!device}
      onClose={close}
      dismissable={!pending}
      title={`Revoke “${shown?.name ?? ''}”?`}
      description="The agent disconnects immediately and can never reconnect with its current credentials. To use this PC again, pair it with a new code."
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
        {error && <Notice>{error}</Notice>}
        <Button
          label={pending ? 'Revoking…' : 'Revoke device'}
          variant="destructive"
          size="lg"
          full
          loading={pending}
          testID="revoke-confirm"
          onPress={async () => {
            if (!shown) return;
            setPending(true);
            try {
              await apiRequest(`/devices/${shown.id}/revoke`, null, { method: 'POST' });
              buzz(true);
              onRevoked();
              close();
            } catch (err) {
              setError((err as Error).message);
              buzz(false);
            } finally {
              setPending(false);
            }
          }}
        />
        <Button label="Cancel" variant="outline" size="lg" full disabled={pending} onPress={close} />
      </View>
    </Sheet>
  );
}

function RenameSheet({
  device,
  onClose,
  onRenamed,
}: {
  device: DeviceDto | null;
  onClose: () => void;
  onRenamed: () => void;
}) {
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The name stays while the sheet leaves; a newly opened sheet starts with the current name.
  const [shown, setShown] = useState<DeviceDto | null>(device);
  if (device && device !== shown) {
    setShown(device);
    setName(device.name);
    setError(null);
  }
  const trimmed = name.trim();
  const close = () => {
    setError(null);
    onClose();
  };
  async function save() {
    if (!shown || pending) return;
    if (!trimmed) return setError('Enter a name.');
    if (trimmed === shown.name) return close();
    setPending(true);
    try {
      await apiRequest(`/devices/${shown.id}`, null, { method: 'PATCH', body: { name: trimmed } });
      buzz(true);
      onRenamed();
      close();
    } catch (err) {
      setError((err as Error).message);
      buzz(false);
    } finally {
      setPending(false);
    }
  }
  return (
    <Sheet
      open={!!device}
      onClose={close}
      dismissable={!pending}
      title="Rename device"
      description="The name this PC has in the app. The PC itself is not changed."
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
        <Field
          label="Name"
          value={name}
          onChangeText={(t) => {
            setName(t);
            setError(null);
          }}
          error={error}
          maxLength={100}
          autoFocus
          selectTextOnFocus
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          testID="rename-device-name"
        />
        <Button
          label={pending ? 'Saving…' : 'Save'}
          size="lg"
          full
          loading={pending}
          disabled={!trimmed}
          testID="rename-device-save"
          onPress={() => void save()}
        />
        <Button label="Cancel" variant="outline" size="lg" full disabled={pending} onPress={close} />
      </View>
    </Sheet>
  );
}

function LoadingRows() {
  return (
    <Animated.View
      entering={enter.fade}
      exiting={exit.fade}
      accessibilityState={{ busy: true }}
      style={{ gap: 12 }}
    >
      {[0, 1].map((i) => (
        <Card key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 }}>
          <Skeleton width={44} height={44} round={13} />
          <View style={{ flex: 1, gap: 8 }}>
            <Skeleton width={160} height={16} />
            <Skeleton width="80%" height={12} />
          </View>
        </Card>
      ))}
    </Animated.View>
  );
}

/** The account's PCs: status, Away mode, rename (long-press), revoke, and pairing a new one. */
export function DevicesScreen() {
  const { state, refresh, refreshing } = useDevices();
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<DeviceDto | null>(null);
  const [renaming, setRenaming] = useState<DeviceDto | null>(null);

  const devices = state.data ?? [];
  // Revoked PCs are gone; online ones first, then by when they were last seen.
  const sorted = deviceList(devices);

  return (
    <Screen
      title="Devices"
      actions={
        <Button
          label="Add device"
          icon={Plus}
          size="sm"
          onPress={() => setAdding(true)}
          testID="add-device"
        />
      }
      onRefresh={() => void refresh()}
      refreshing={refreshing}
      contentStyle={{ paddingHorizontal: 16 }}
    >
      {state.status === 'loading' && <LoadingRows />}

      {state.status === 'error' && (
        <Animated.View entering={enter.fade} style={{ gap: 12 }}>
          <Notice>{state.error}</Notice>
          <Button label="Try again" variant="outline" size="sm" onPress={() => void refresh()} />
        </Animated.View>
      )}

      {state.status === 'ready' && state.error && (
        <Animated.View entering={enter.fade} exiting={exit.fade} layout={layout} style={{ marginBottom: 12 }}>
          <T variant="small" tone="muted" accessibilityLiveRegion="polite">
            Showing the last known state; refreshing failed: {state.error}
          </T>
        </Animated.View>
      )}

      {state.status === 'ready' && sorted.length === 0 && (
        <EmptyState
          icon={Monitor}
          title="No devices paired"
          body="Pair a PC with a one-time code. The Local Agent only connects outward to Pocket Agent; nothing on your computer is exposed to the internet. You can revoke a device at any time."
          action="Add device"
          onAction={() => setAdding(true)}
        />
      )}

      {state.status === 'ready' && sorted.length > 0 && (
        <View accessibilityLabel="Devices" style={{ gap: 20 }}>
          {sorted.map((d, i) => (
            <DeviceRow key={d.id} device={d} index={i} onRevoke={setRevoking} onRename={setRenaming} />
          ))}
        </View>
      )}

      <AddDeviceSheet
        open={adding}
        onClose={() => setAdding(false)}
        knownDeviceIds={devices.map((d) => d.id)}
        onPaired={() => void refresh()}
      />
      <RenameSheet device={renaming} onClose={() => setRenaming(null)} onRenamed={() => void refresh()} />
      <RevokeSheet device={revoking} onClose={() => setRevoking(null)} onRevoked={() => void refresh()} />
    </Screen>
  );
}
