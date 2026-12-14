import { recentWorkspaces } from '@pocket-agent/core';
import type { DeviceDto } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { FolderRow, NewChatSheet, type Place } from '@/features/sessions/new-chat-sheet';
import { useDevices, useSessions } from '@/lib/data';
import { radius } from '@/lib/theme';
import { T } from '@/ui/core';
import { FilterChip } from '@/ui/chip';
import { Notice, Skeleton } from '@/ui/feedback';
import { TerminalGuide } from '@/ui/terminal-guide';

/**
 * No active chats: the folders chatted in lately (one tap starts a new chat there), then each PC's
 * folders. With more than one PC, a chip per PC shows only its folders.
 */
export function Workspaces() {
  const router = useRouter();
  const { state } = useDevices();
  const sessions = useSessions('all').state.data;
  const [picked, setPicked] = useState<string | null>(null);
  // The workspace open in the New chat browser, if any.
  const [browsing, setBrowsing] = useState<Place | null>(null);
  // The chip strip's width and its chips' width: it scrolls only when they don't fit.
  const [stripWidth, setStripWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const overflows = stripWidth > 0 && contentWidth > stripWidth + 1;

  if (state.data === null) {
    return state.error ? (
      <Notice>{state.error}</Notice>
    ) : (
      <View accessibilityState={{ busy: true }} style={{ gap: 10 }}>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} height={52} round={radius.md} />
        ))}
      </View>
    );
  }

  const devices = state.data.filter((d) => d.status !== 'Revoked');
  // A PC picked earlier that is gone now shows them all again.
  const selected = devices.find((d) => d.id === picked) ?? null;
  const shown = selected ? [selected] : devices;
  const recent = recentWorkspaces(sessions ?? [], devices, 5).filter(
    (w) => !selected || w.deviceId === selected.id,
  );
  // Where each PC's rows start, so the whole list arrives in reading order.
  const starts = shown.map(
    (_, i) => recent.length + shown.slice(0, i).reduce((n, d) => n + d.projects.length, 0),
  );
  const total = shown.reduce((n, d) => n + d.projects.length, 0);

  // A workspace opens in the New chat browser, inside that folder: pick a folder in it, or open it.
  const browse = (d: DeviceDto, p: { name: string; path: string }) =>
    setBrowsing({ deviceId: d.id, name: p.name, path: p.path });

  return (
    <View style={{ gap: 12 }} testID="workspaces">
      {devices.length > 1 && (
        <ScrollView
          horizontal
          // Only scrolls when the chips don't fit: otherwise a sideways swipe here goes to the pages
          // (Active / All / Archived) like anywhere else on the screen.
          scrollEnabled={overflows}
          onLayout={(e) => setStripWidth(e.nativeEvent.layout.width)}
          onContentSizeChange={(w) => setContentWidth(w)}
          showsHorizontalScrollIndicator={false}
          testID="workspace-devices"
          style={{ marginHorizontal: -20 }}
          contentContainerStyle={{ paddingHorizontal: 20, gap: 4 }}
        >
          <FilterChip label="All" selected={!selected} onPress={() => setPicked(null)} />
          {devices.map((d) => (
            <FilterChip
              key={d.id}
              label={d.name}
              selected={selected?.id === d.id}
              testID="workspace-device"
              onPress={() => setPicked((p) => (p === d.id ? null : d.id))}
            />
          ))}
        </ScrollView>
      )}

      {recent.length > 0 && (
        <View testID="recent-workspaces">
          <T variant="overline" tone="muted" style={{ marginTop: 4, marginBottom: 4 }}>
            Recent
          </T>
          <View style={{ marginHorizontal: -4 }}>
            {recent.map((w, i) => (
              <FolderRow
                key={`${w.deviceId}|${w.path}`}
                folder={w}
                index={i}
                icon="recent"
                hint={`Starts a new chat here, on ${w.deviceName}`}
                onPress={() =>
                  router.push({
                    pathname: '/new-chat',
                    params: { deviceId: w.deviceId, path: w.path, name: w.name },
                  })
                }
              />
            ))}
          </View>
        </View>
      )}

      <T variant="overline" tone="muted" style={{ marginTop: 4 }}>
        {selected || devices.length === 1 ? `Folders on ${shown[0]?.name ?? ''}` : 'Folders'}
      </T>
      {total === 0 ? (
        <View testID="no-workspaces" style={{ gap: 10 }}>
          <T variant="small" tone="muted">
            Update Pocket Agent on your PC to open any of its folders here:
          </T>
          <TerminalGuide steps={[{ command: 'pocket-agent update' }]} />
        </View>
      ) : (
        <View style={{ marginHorizontal: -4 }}>
          {shown.map((d, di) =>
            d.projects.length === 0 ? null : (
              <View key={d.id} style={{ marginBottom: 6 }}>
                {!selected && devices.length > 1 && (
                  <T variant="caption" tone="muted" style={{ marginLeft: 4, marginBottom: 2 }}>
                    {d.name}
                    {d.status === 'Online' ? '' : ' · offline'}
                  </T>
                )}
                {d.projects.map((p, pi) => (
                  <FolderRow
                    key={p.path}
                    folder={p}
                    index={starts[di]! + pi}
                    hint="Shows the folders inside it, or opens it in a new chat"
                    onPress={() => browse(d, p)}
                  />
                ))}
              </View>
            ),
          )}
        </View>
      )}
      <NewChatSheet open={!!browsing} start={browsing ?? undefined} onClose={() => setBrowsing(null)} />
    </View>
  );
}
