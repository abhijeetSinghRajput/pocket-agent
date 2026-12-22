import { recentWorkspaces } from '@pocket-agent/core';
import {
  FolderCreateResponse,
  FolderListResponse,
  folderNameProblem,
  isWithinFolder,
  type DeviceDto,
} from '@pocket-agent/protocol';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { ArrowLeft, ChevronRight, FolderOpen, FolderPlus, History, Info } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { ApiClientError, apiRequest } from '@/lib/api';
import { FolderIcon } from '@/features/sessions/folder-icon';
import { useDevices, useSessions } from '@/lib/data';
import { enter, exit } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Button, buzz, IconButton, Press, T } from '@/ui/core';
import { Field } from '@/ui/form';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';
import { TerminalGuide } from '@/ui/terminal-guide';

/** The corners where the pill's two buttons meet (their outer ends are fully round). */
const INNER = 14;

type Folder = { name: string; path: string };
/** A folder being browsed, on one PC. */
export type Place = Folder & { deviceId: string };
type Listing =
  { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: FolderListResponse };

/** A PC's section title, with an (i) that says where its workspaces come from. */
function WorkspacesHeader({ device }: { device: DeviceDto }) {
  const [info, setInfo] = useState(false);
  return (
    <View style={{ marginTop: 4, marginBottom: 4 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
        <T variant="overline" tone="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
          Folders on {device.name}
        </T>
        <IconButton
          icon={Info}
          label="About these folders"
          size={30}
          onPress={() => setInfo((v) => !v)}
          testID="workspaces-info"
        />
      </View>
      {info && (
        <Animated.View entering={enter.fade} exiting={exit.fade}>
          <T variant="caption" tone="muted" style={{ marginBottom: 6 }}>
            Your home folder and drives. System and hidden folders aren’t shown. To allow only some folders,
            run pocket-agent folders restrict on the PC.
          </T>
        </Animated.View>
      )}
    </View>
  );
}

const usableDevices = (all: DeviceDto[] | null) =>
  (all ?? []).filter((d) => d.status === 'Online' && d.projects.length > 0);

/**
 * The folders from a PC's top folder (home, a drive, an allowed project) down to `at`, outermost
 * first, so back walks up one parent at a time. Empty when `at` is under none of them.
 */
function trailTo(at: Place, devices: DeviceDto[] | null): Place[] {
  const device = usableDevices(devices).find((d) => d.id === at.deviceId);
  const root = device?.projects
    .filter((p) => isWithinFolder(at.path, p.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!root) return [];
  const sep = at.path.includes('\\') || root.path.includes('\\') ? '\\' : '/';
  const trail: Place[] = [{ name: root.name, path: root.path, deviceId: at.deviceId }];
  let cur = root.path;
  const parts = at.path.slice(root.path.length).split(/[\\/]+/).filter(Boolean);
  parts.forEach((name, i) => {
    cur = i === parts.length - 1 ? at.path : cur.endsWith(sep) ? cur + name : cur + sep + name;
    trail.push({ name, path: cur, deviceId: at.deviceId });
  });
  return trail;
}

/**
 * New chat, like a file browser: each PC's home folder and drives (or, if its owner restricted
 * it, the folders they allowed). Tapping a folder
 * opens it (the folders inside it, asked of the PC live); "Open in chat" opens the folder named in
 * the header in a new chat, where the first message starts Claude Code.
 */
export function NewChatSheet({
  open,
  onClose,
  start,
  onPick,
  at,
}: {
  /** Open inside this folder with its parents behind it (back goes up one at a time): the chat's folder. */
  at?: Place;
  open: boolean;
  onClose: () => void;
  /** Picking a folder hands it here instead of opening a new chat (changing a chat's folder). */
  onPick?: (place: Place) => void;
  /** Open inside this folder (a workspace picked elsewhere); back still goes up to the PCs. */
  start?: Place;
}) {
  const router = useRouter();
  const { c } = useTheme();
  const { height } = useWindowDimensions();
  const { state, refresh } = useDevices();
  const sessions = useSessions('all').state.data;
  // Folders opened, deepest last. Empty: the PCs and their projects.
  const [trail, setTrail] = useState<Place[]>([]);
  const [listing, setListing] = useState<Listing>({ status: 'loading' });
  // What each folder held when it was last listed: going back shows it at once.
  const seen = useRef(new Map<string, FolderListResponse>());
  const here = trail.at(-1);
  // Naming a new folder: the drawer shows only the name form (short, so it stays above the keyboard).
  const [naming, setNaming] = useState(false);

  const devices = state.data;
  // Set up once per opening (the PCs may still be loading when it opens at a folder).
  const placed = useRef(false);

  // Opening: the PCs as they are now, from the top (or inside the folder it was opened on).
  useEffect(() => {
    if (!open) {
      placed.current = false;
      return;
    }
    if (placed.current || (at && devices === null)) return;
    const t = setTimeout(() => {
      placed.current = true;
      setTrail(at ? trailTo(at, devices) : start ? [start] : []);
      setNaming(false);
      seen.current.clear();
      void refresh();
    }, 0);
    return () => clearTimeout(t);
  }, [open, refresh, start, at, devices]);

  // Opening a folder: ask the PC what is inside it.
  useEffect(() => {
    if (!here) return;
    const key = `${here.deviceId}|${here.path}`;
    let live = true;
    const t = setTimeout(() => {
      const known = seen.current.get(key);
      setListing(known ? { status: 'ready', data: known } : { status: 'loading' });
      apiRequest(
        `/devices/${here.deviceId}/folders?path=${encodeURIComponent(here.path)}`,
        FolderListResponse,
      )
        .then((data) => {
          seen.current.set(key, data);
          if (live) setListing({ status: 'ready', data });
        })
        .catch((err: Error) => {
          if (!live) return;
          // Gone from the PC (deleted, renamed): show its parent instead, and so on up.
          if (err instanceof ApiClientError && err.code === 'folder_not_found') {
            seen.current.delete(key);
            setTrail((t) => (t.at(-1) === here ? t.slice(0, -1) : t));
            return;
          }
          if (!known) setListing({ status: 'error', error: err.message });
        });
    }, 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [here]);

  const usable = usableDevices(devices);
  // Where you chatted lately: one tap starts a new chat there.
  const recent = recentWorkspaces(sessions ?? [], devices ?? []);
  const into = (deviceId: string, f: Folder) => setTrail((t) => [...t, { ...f, deviceId }]);

  function openInChat(place: Place) {
    onClose();
    if (onPick) return onPick(place);
    router.push({
      pathname: '/new-chat',
      params: { deviceId: place.deviceId, path: place.path, name: place.name },
    });
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      // Back goes up one folder, like a file browser; at the top it closes.
      onBack={() => {
        if (naming) {
          setNaming(false);
          return true;
        }
        if (!here) return false;
        setTrail((t) => t.slice(0, -1));
        return true;
      }}
      title={here ? undefined : 'New chat'}
      description={here ? undefined : 'Pick a folder on your PC. Claude Code starts there.'}
    >
      <>
        {here && (
          <Animated.View
            key={`head-${here.path}`}
            entering={enter.fade}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8, marginLeft: -6 }}
          >
            <IconButton
              icon={ArrowLeft}
              label="Back"
              tone="default"
              onPress={() => (naming ? setNaming(false) : setTrail((t) => t.slice(0, -1)))}
              testID="folder-back"
            />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="heading" numberOfLines={1} accessibilityRole="header">
                {here.name}
              </T>
              <T variant="caption" tone="muted" numberOfLines={1} style={{ fontFamily: fonts.mono }}>
                {here.path}
              </T>
            </View>
          </Animated.View>
        )}
        {here && naming ? (
          <NewFolderForm
            place={here}
            onCancel={() => setNaming(false)}
            onCreated={(f) => {
              // The new folder joins the list it was made in, then opens (ready for Open in chat).
              const key = `${here.deviceId}|${here.path}`;
              const was = seen.current.get(key);
              if (was)
                seen.current.set(key, {
                  ...was,
                  folders: [...was.folders, f].sort((a, b) =>
                    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
                  ),
                });
              setNaming(false);
              into(here.deviceId, f);
            }}
          />
        ) : (
          <>
            <View>
              <ScrollView
                key={here?.path ?? 'top'}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                style={{ maxHeight: Math.max(260, height * (here ? 0.58 : 0.66)) }}
                // Room under the last folder, so it can scroll clear of the fade.
                contentContainerStyle={{ paddingBottom: here ? 24 : 8 }}
              >
                {here ? (
                  listing.status === 'loading' ? (
                    <View style={{ gap: 10 }}>
                      {[0, 1, 2, 3].map((i) => (
                        <Skeleton key={i} height={44} round={radius.md} />
                      ))}
                    </View>
                  ) : listing.status === 'error' ? (
                    <Notice>{listing.error}</Notice>
                  ) : listing.data.folders.length === 0 ? (
                    <EmptyState
                      icon={FolderOpen}
                      title="No folders inside"
                      body="Open this folder in a chat, or go back."
                    />
                  ) : (
                    <>
                      {listing.data.folders.map((f, i) => (
                        <FolderRow
                          key={f.path}
                          folder={f}
                          index={i}
                          // Inside a folder: its path is in the header, so each row is just a name.
                          path={false}
                          chevron
                          onPress={() => into(here.deviceId, f)}
                        />
                      ))}
                      {listing.data.truncated && (
                        <T variant="caption" tone="muted" center style={{ marginTop: 8 }}>
                          Only the first {listing.data.folders.length} folders are shown.
                        </T>
                      )}
                    </>
                  )
                ) : (
                  <>
                    {devices === null && !state.error && <Skeleton height={112} round={radius.xl} />}
                    {devices === null && state.error && <Notice>{state.error}</Notice>}

                    {devices !== null && usable.length === 0 && (
                      <View testID="no-projects" style={{ gap: 10 }}>
                        <T variant="smallMedium">
                          {devices.some((d) => d.status === 'Online')
                            ? 'Update Pocket Agent on your PC to open any folder from here:'
                            : 'Your PC is offline. Start Pocket Agent on it, then try again.'}
                        </T>
                        {devices.some((d) => d.status === 'Online') && (
                          <TerminalGuide steps={[{ command: 'pocket-agent update' }]} />
                        )}
                      </View>
                    )}

                    {recent.length > 0 && (
                      <View testID="recent-workspaces" style={{ marginBottom: 8 }}>
                        <T variant="overline" tone="muted" style={{ marginTop: 4, marginBottom: 4 }}>
                          Recent
                        </T>
                        {recent.map((w, i) => (
                          <FolderRow
                            key={`${w.deviceId}|${w.path}`}
                            folder={w}
                            index={i}
                            icon="recent"
                            hint={`Starts a new chat here, on ${w.deviceName}`}
                            onPress={() => openInChat(w)}
                          />
                        ))}
                      </View>
                    )}

                    {usable.map((d) => (
                      <View key={d.id} style={{ marginBottom: 8 }}>
                        <WorkspacesHeader device={d} />
                        {d.projects.map((p, i) => (
                          <FolderRow
                            key={p.path}
                            folder={p}
                            index={i}
                            chevron
                            onPress={() => into(d.id, p)}
                          />
                        ))}
                      </View>
                    ))}
                  </>
                )}
              </ScrollView>
              {here && (
                // The last folders fade out under the button.
                <LinearGradient
                  pointerEvents="none"
                  colors={[alpha(c.popover, 0), c.popover]}
                  style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 32 }}
                />
              )}
            </View>
            {here && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 8 }}>
                {/* New folder and Open in chat as one pill, like the chat's action buttons: round at its two
                    ends, barely round where they meet. */}
                <Press
                  accessibilityRole="button"
                  accessibilityLabel={`New folder in ${here.name}`}
                  onPress={() => setNaming(true)}
                  scale={0.94}
                  testID="new-folder"
                  style={{
                    width: 64,
                    height: 52,
                    borderTopLeftRadius: radius.full,
                    borderBottomLeftRadius: radius.full,
                    borderTopRightRadius: INNER,
                    borderBottomRightRadius: INNER,
                    backgroundColor: c.secondary,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <FolderPlus size={22} color={c.foreground} strokeWidth={1.8} />
                </Press>
                <View style={{ flex: 1 }}>
                  <Button
                    label="Open in chat"
                    size="lg"
                    full
                    onPress={() => openInChat(here)}
                    style={{
                      borderTopRightRadius: radius.full,
                      borderBottomRightRadius: radius.full,
                      borderTopLeftRadius: INNER,
                      borderBottomLeftRadius: INNER,
                    }}
                    testID="open-in-chat"
                  />
                </View>
              </View>
            )}
          </>
        )}
      </>
    </Sheet>
  );
}

/** One folder, like a file browser's row: tap to open it. */
export function FolderRow({
  folder,
  index,
  onPress,
  hint = 'Shows the folders inside it',
  icon = 'folder',
  path = true,
  chevron = false,
  subtitle,
}: {
  folder: Folder;
  index: number;
  onPress: () => void;
  hint?: string;
  /** Its full path under the name (left out where the path is already shown above). */
  path?: boolean;
  /** A recent workspace opens straight in a chat: it shows a clock on its folder. */
  icon?: 'folder' | 'recent';
  /** A chevron at the end: it opens to the folders inside. */
  chevron?: boolean;
  /** A line under the path (e.g. "Browse folders inside"). */
  subtitle?: string;
}) {
  const { c } = useTheme();
  return (
    <Animated.View entering={enter.rise(Math.min(index, 10))}>
      <Press
        accessibilityRole="button"
        accessibilityLabel={icon === 'recent' ? `New chat in ${folder.name}` : `Open ${folder.name}`}
        accessibilityHint={hint}
        onPress={onPress}
        scale={0.985}
        testID="folder-row"
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 14,
          paddingVertical: 9,
          paddingHorizontal: 4,
          borderRadius: radius.md,
        }}
      >
        <View>
          <FolderIcon path={folder.path} />
          {icon === 'recent' && (
            <View
              style={{
                position: 'absolute',
                right: -3,
                bottom: 1,
                borderRadius: radius.full,
                backgroundColor: c.popover,
                padding: 1.5,
              }}
            >
              <History size={13} color={c.foreground} strokeWidth={2.4} />
            </View>
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="bodyMedium" numberOfLines={1}>
            {folder.name}
          </T>
          {path && (
            <T variant="caption" tone="muted" numberOfLines={1} style={{ fontFamily: fonts.mono }}>
              {folder.path}
            </T>
          )}
          {subtitle && (
            <T variant="caption" tone="primary" numberOfLines={1}>
              {subtitle}
            </T>
          )}
        </View>
        {chevron && <ChevronRight size={18} color={c.mutedForeground} strokeWidth={2} />}
      </Press>
    </Animated.View>
  );
}

/**
 * Naming a new folder, in place of the folder list: the name, then Create. The PC makes the folder inside
 * the one shown (only where the phone may open folders), and it opens.
 */
function NewFolderForm({
  place,
  onCreated,
  onCancel,
}: {
  place: Place;
  onCreated: (f: Folder) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function create() {
    if (busy) return;
    const problem = folderNameProblem(name);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const { folder } = await apiRequest(`/devices/${place.deviceId}/folders`, FolderCreateResponse, {
        method: 'POST',
        body: { path: place.path, name: name.trim() },
      });
      buzz(true);
      onCreated(folder);
    } catch (err) {
      buzz(false);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Animated.View entering={enter.fade} style={{ gap: 12, paddingTop: 4 }}>
      <Field
        label="New folder"
        hint={`Inside ${place.name}`}
        value={name}
        onChangeText={(t) => {
          setName(t);
          setError(null);
        }}
        error={error}
        placeholder="Folder name"
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={255}
        returnKeyType="done"
        onSubmitEditing={() => void create()}
        testID="new-folder-name"
      />
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <View style={{ flex: 1 }}>
          <Button
            label="Cancel"
            variant="outline"
            size="lg"
            full
            disabled={busy}
            onPress={onCancel}
            style={{ borderRadius: radius.full }}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            label={busy ? 'Creating…' : 'Create'}
            size="lg"
            full
            loading={busy}
            disabled={!name.trim()}
            testID="new-folder-create"
            onPress={() => void create()}
            style={{ borderRadius: radius.full }}
          />
        </View>
      </View>
    </Animated.View>
  );
}
