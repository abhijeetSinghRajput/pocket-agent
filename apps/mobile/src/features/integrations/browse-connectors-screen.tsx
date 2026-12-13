import type { ConnectorDirectoryResponse, DirectoryEntry } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { ArrowLeft, BadgeCheck, ChevronRight, ListFilter, SearchX } from 'lucide-react-native';
import { useDeferredValue, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { connectedTo, useAddTemplate } from '@/features/integrations/add-connector';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { changesBlocked } from '@/features/integrations/integrations-list-screen';
import { Command } from '@/features/integrations/parts';
import { useConnectorDirectory } from '@/lib/connector-directory';
import { ADD_TEMPLATES, useIntegrations, type AddTemplate } from '@/lib/integrations';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Badge, IconButton, Press, T } from '@/ui/core';
import { EmptyState, Notice, Skeleton } from '@/ui/feedback';
import { SearchField } from '@/ui/search';
import { Sheet } from '@/ui/sheet';

type Groups = NonNullable<ConnectorDirectoryResponse['groups']>;

const NO_GROUPS: Groups = [];

/** The group whose categories are offered as chips under the search (the rest are in the filter sheet). */
const CHIP_GROUP = 'topic';

/**
 * Browse connectors (Milestone 9.3): Pocket Agent's verified connectors, then a hand-picked list of popular remote
 * MCP servers, with search (typos allowed), category chips and a filter sheet. A connector this PC already has
 * says "Connected" and opens it; a verified one is added the way its registry entry says; a listed server is added
 * trusted (taken from Claude's verified connectors) and opens on its sign-in.
 */
export function BrowseConnectorsScreen({ deviceId }: { deviceId: string }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const search = useDeferredValue(query.trim());
  const [category, setCategory] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [pcOnly, setPcOnly] = useState<DirectoryEntry | null>(null);
  const { add, addListed, pending, error, setError } = useAddTemplate(deviceId);

  const directory = useConnectorDirectory(deviceId, search, category);
  const integrations = useIntegrations(deviceId);
  const view = integrations.state.data;
  const blocked = view ? changesBlocked(view) : null;

  // The groups come with every first page (the previous list stays on screen while a new one loads).
  const groups: Groups = directory.data?.pages[0]?.groups ?? NO_GROUPS;

  const items = useMemo(() => directory.data?.pages.flatMap((p) => p.items) ?? [], [directory.data]);
  const names = useMemo(
    () => new Map(groups.flatMap((g) => g.categories.map((cat) => [cat.id, cat.name] as const))),
    [groups],
  );
  const chips = useMemo(() => {
    const topic = groups.find((g) => g.id === CHIP_GROUP)?.categories ?? [];
    // A category picked in the filter sheet shows as a chip too, first after All.
    const picked =
      category && !topic.some((t) => t.id === category)
        ? [{ id: category, name: names.get(category) ?? '' }]
        : [];
    return [...picked, ...topic.map(({ id, name }) => ({ id, name }))];
  }, [groups, category, names]);

  const open = (iid: string) =>
    router.push({ pathname: '/devices/[id]/integrations/[iid]', params: { id: deviceId, iid } });

  const onPress = async (entry: DirectoryEntry) => {
    setError(null);
    const existing = connectedTo(entry, view);
    if (existing) return open(existing);
    if (entry.access === 'pc_only') return setPcOnly(entry);
    if (blocked) return setError(blocked);
    // From Claude's verified connector list: added trusted straight away (no untrusted-server warning).
    if (entry.source === 'community' && entry.remote) return addListed({ ...entry, remote: entry.remote });
    if (!entry.template || !ADD_TEMPLATES.includes(entry.template))
      return setError('Update the Pocket Agent app to add this connector.');
    await add(entry.id, entry.template as AddTemplate);
  };

  // The large title folds into the top row as the list scrolls (the iOS large-title pattern); the
  // search and categories ride up with it and then stay at the top, the list scrolling under them.
  const y = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    y.set(e.contentOffset.y);
  });
  const [headerH, setHeaderH] = useState(0);
  const rowTop = insets.top + 8;
  // The app's standard sizes: 40 px buttons (as in every NavBar), a 24 px title.
  const ROW = 40;
  const GAP = 8;
  /** The room the large title takes below the row; folding it away is how far the header moves up. */
  const FOLD = 40;
  const headerShift = useAnimatedStyle(() => ({
    transform: [{ translateY: -interpolate(y.get(), [0, FOLD], [0, FOLD], Extrapolation.CLAMP) }],
  }));
  // From its own line (scale 1) to beside the back button, centred on the row (scale 0.6).
  const titleMorph = useAnimatedStyle(() => {
    const t = interpolate(y.get(), [0, FOLD], [0, 1], Extrapolation.CLAMP);
    return {
      transform: [
        { translateX: t * (ROW + 12) },
        // Its centre (half its 36 px line below where it starts) onto the row's centre.
        { translateY: -t * (ROW / 2 + GAP + 15) },
        { scale: 1 - 0.3 * t },
      ],
    };
  });
  const divider = useAnimatedStyle(() => ({
    opacity: interpolate(y.get(), [FOLD, FOLD + 24], [0, 1], Extrapolation.CLAMP),
  }));

  const header = (
    <Animated.View
      onLayout={(e) => setHeaderH(Math.round(e.nativeEvent.layout.height))}
      style={[
        {
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 2,
          paddingTop: rowTop + ROW + GAP + FOLD,
          paddingHorizontal: 16,
          paddingBottom: 8,
          gap: 12,
          backgroundColor: c.background,
        },
        headerShift,
      ]}
    >
      <SearchField
        value={query}
        onChangeText={setQuery}
        label="Search connectors"
        placeholder="Search connectors"
        testID="browse-search"
      />
      {chips.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={{ marginHorizontal: -16 }}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 4 }}
        >
          <Chip label="All" selected={!category} onPress={() => setCategory(null)} />
          {chips.map((chip) => (
            <Chip
              key={chip.id}
              label={chip.name}
              selected={category === chip.id}
              onPress={() => setCategory(category === chip.id ? null : chip.id)}
            />
          ))}
        </ScrollView>
      )}
      {error && <Notice>{error}</Notice>}
      <Animated.View
        pointerEvents="none"
        style={[
          { position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, backgroundColor: c.border },
          divider,
        ]}
      />
    </Animated.View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <Animated.FlatList
        data={items}
        keyExtractor={(e) => e.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onScroll={onScroll}
        scrollEventThrottle={16}
        // The title never rests half folded: a scroll that stops inside the fold settles open or folded.
        // Past the fold the list scrolls freely (snapToEnd off).
        snapToOffsets={[0, FOLD]}
        snapToEnd={false}
        contentContainerStyle={{
          paddingTop: (headerH || rowTop + ROW + GAP + FOLD + 120) + 4,
          paddingHorizontal: 16,
          paddingBottom: insets.bottom + 24,
          // One grouped list (as in Claude's directory): rows split by a thin gap, round only at its ends.
          gap: 2,
        }}
        renderItem={({ item, index }) => (
          <EntryCard
            entry={item}
            first={index === 0}
            last={index === items.length - 1}
            connected={!!connectedTo(item, view)}
            pending={pending === item.id}
            disabled={!!pending}
            onPress={() => void onPress(item)}
          />
        )}
        onEndReachedThreshold={0.6}
        onEndReached={() => {
          if (directory.hasNextPage && !directory.isFetchingNextPage) void directory.fetchNextPage();
        }}
        ListEmptyComponent={
          directory.isPending ? (
            <View style={{ gap: 6 }}>
              {[0, 1, 2, 3, 4].map((n) => (
                <Skeleton key={n} height={84} round={radius.xl} />
              ))}
            </View>
          ) : directory.isError ? (
            <Notice>{(directory.error as Error).message}</Notice>
          ) : (
            <EmptyState
              icon={SearchX}
              title="No connectors found"
              body={search ? `Nothing matches “${search}”.` : 'Nothing in this category yet.'}
              action={category || search ? 'Show all' : undefined}
              onAction={() => {
                setQuery('');
                setCategory(null);
              }}
            />
          )
        }
        ListFooterComponent={
          directory.isFetchingNextPage ? <Skeleton height={84} round={radius.xl} /> : undefined
        }
      />
      {header}
      {/* The top row stays put: back, the folding title, categories. */}
      <View
        pointerEvents="box-none"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 3,
          paddingTop: rowTop,
          paddingHorizontal: 16,
          height: rowTop + ROW + GAP,
          backgroundColor: c.background,
        }}
      >
        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <IconButton
            icon={ArrowLeft}
            label="Back"
            tone="default"
            filled
            size={ROW}
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          />
          <IconButton
            icon={ListFilter}
            label={category ? `Categories: ${names.get(category) ?? ''}` : 'Categories'}
            tone={category ? 'primary' : 'default'}
            filled
            size={ROW}
            disabled={!groups.length}
            testID="browse-filter"
            onPress={() => setFilterOpen(true)}
          />
        </View>
      </View>
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            zIndex: 4,
            left: 16,
            top: rowTop + ROW + GAP,
            transformOrigin: 'left center',
          },
          titleMorph,
        ]}
      >
        <T variant="title" accessibilityRole="header" numberOfLines={1}>
          Browse connectors
        </T>
      </Animated.View>

      <Sheet open={filterOpen} onClose={() => setFilterOpen(false)} title="Categories">
        <ScrollView style={{ maxHeight: 520 }} contentContainerStyle={{ gap: 16, paddingBottom: 8 }}>
          {groups.map((g) => (
            <View key={g.id} style={{ gap: 8 }}>
              <T variant="overline" tone="muted">
                {g.name.toUpperCase()}
              </T>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {g.categories.map((cat) => (
                  <Chip
                    key={cat.id}
                    label={`${cat.name}  ${cat.count}`}
                    selected={category === cat.id}
                    outlined
                    onPress={() => {
                      setCategory(category === cat.id ? null : cat.id);
                      setFilterOpen(false);
                    }}
                  />
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      </Sheet>

      <Sheet open={!!pcOnly} onClose={() => setPcOnly(null)} title={pcOnly?.title}>
        {pcOnly?.pc && (
          <View style={{ gap: 8 }}>
            <T variant="small" tone="muted">{`${pcOnly.title} is set up on the PC itself. Run there:`}</T>
            <Command>{pcOnly.pc.command}</Command>
          </View>
        )}
      </Sheet>
    </View>
  );
}

/** The connection on this PC an entry stands for: a verified connector's template, or a server at the same host. */
function Chip({
  label,
  selected,
  outlined,
  onPress,
}: {
  label: string;
  selected: boolean;
  /** With a border when not selected (the filter sheet's wrapped chips). */
  outlined?: boolean;
  onPress: () => void;
}) {
  const { c } = useTheme();
  return (
    <Press
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      onPress={onPress}
      scale={0.96}
      style={{
        paddingHorizontal: 14,
        height: 32,
        justifyContent: 'center',
        borderRadius: radius.full,
        backgroundColor: selected ? c.muted : 'transparent',
        borderWidth: outlined && !selected ? 1 : 0,
        borderColor: c.border,
      }}
    >
      <T variant="smallMedium" tone={selected ? 'default' : 'muted'} numberOfLines={1}>
        {label}
      </T>
    </Press>
  );
}

function EntryCard({
  entry,
  first,
  last,
  connected,
  pending,
  disabled,
  onPress,
}: {
  entry: DirectoryEntry;
  first: boolean;
  last: boolean;
  connected: boolean;
  pending: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { c, dark } = useTheme();
  const outer = radius.xl;
  const inner = 4;
  return (
    <View
      style={{
        backgroundColor: c.card,
        borderTopLeftRadius: first ? outer : inner,
        borderTopRightRadius: first ? outer : inner,
        borderBottomLeftRadius: last ? outer : inner,
        borderBottomRightRadius: last ? outer : inner,
        borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
        borderColor: c.border,
        overflow: 'hidden',
      }}
    >
      <Press
        accessibilityRole="button"
        accessibilityLabel={`${entry.title}${connected ? ', connected' : ''}`}
        disabled={disabled}
        onPress={onPress}
        scale={0.99}
        testID={`browse-${entry.id}`}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 14,
          paddingVertical: 12,
        }}
      >
        <View style={{ alignSelf: 'flex-start', paddingTop: 2 }}>
          <EntryIcon entry={entry} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <T variant="subheading" numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.regular }}>
              {entry.title}
            </T>
            {entry.source === 'verified' && (
              <BadgeCheck size={15} color={c.mutedForeground} accessibilityLabel="Verified by Pocket Agent" />
            )}
            {entry.interactive && <Badge label="Interactive" />}
          </View>
          {!!entry.description && (
            <T variant="small" tone="muted" numberOfLines={2}>
              {entry.description}
            </T>
          )}
          {(connected || pending) && (
            <T variant="small" tone="muted">
              {pending ? 'Adding…' : 'Connected'}
            </T>
          )}
        </View>
        <ChevronRight size={20} color={c.mutedForeground} />
      </Press>
    </View>
  );
}

/** The connector mark: small, as in Claude's directory. */
const ICON = 26;

/**
 * A verified connector's reviewed brand mark, or a community entry's icon on a white tile (publishers draw their
 * marks for light backgrounds, so white keeps dark logos visible in dark mode too).
 */
function EntryIcon({ entry }: { entry: DirectoryEntry }) {
  return (
    <ConnectorIcon
      integration={{ template: entry.template, url: entry.remote?.url ?? null, registryIcon: entry.icon }}
      size={ICON}
    />
  );
}
