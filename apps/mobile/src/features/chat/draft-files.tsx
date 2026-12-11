import { Image } from 'expo-image';
import { FileText, Pencil, X } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { ImageViewer as SharedViewer } from '@/features/chat/image-viewer';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { fileSize, isImage, type DraftFile, type PickedFile } from '@/features/chat/upload';
import { canMarkUp, PhotoMarkup } from '@/features/chat/photo-markup';
import { API_URL, authHeaders } from '@/lib/api';
import { dur, ease, enter, exit, layout } from '@/lib/motion';
import { alpha, radius, useTheme } from '@/lib/theme';
import { IconButton, Press, T } from '@/ui/core';

export type { DraftFile } from '@/features/chat/upload';

/** A file on this phone, or one already on the server (a sent photo put back to edit): signed in. */
const imageSource = (uri: string) => (uri.startsWith(API_URL) ? { uri, headers: authHeaders() } : { uri });

/** A picked file as a chip: its preview, name and what is happening to it; the X takes it out. */
function DraftChip({ draft, onRemove }: { draft: DraftFile; onRemove: () => void }) {
  const { c } = useTheme();
  const picture = isImage(draft.file);
  const failed = draft.status === 'error';
  const uploading = draft.status === 'uploading';
  const name = draft.file.name || 'Pasted image';

  // The upload's progress, drawn as a bar along the chip's bottom edge. An upload is three steps
  // (the server signs it, the bytes go to storage, the server checks them), and only the middle one
  // reports progress; so the bar also creeps on by itself, slowing as it goes, and never stalls.
  const sent = useSharedValue(0);
  const creep = useSharedValue(0);
  useEffect(() => {
    sent.set(withTiming(draft.progress ?? 0, { duration: dur.quick, easing: ease.move }));
  }, [draft.progress, sent]);
  useEffect(() => {
    if (uploading) creep.set(withTiming(0.9, { duration: 6000, easing: Easing.out(Easing.cubic) }));
    else creep.set(withTiming(1, { duration: dur.quick, easing: ease.out }));
  }, [uploading, creep]);
  const bar = useAnimatedStyle(() => ({
    transform: [{ scaleX: Math.max(creep.value, 0.08 + 0.8 * sent.value) }],
  }));
  const shade = useAnimatedStyle(() => ({
    opacity: withTiming(uploading ? 1 : 0, { duration: dur.quick, easing: ease.out }),
  }));

  return (
    <Animated.View
      entering={enter.pop}
      exiting={exit.fade}
      layout={layout}
      testID="draft-file"
      accessibilityLabel={`${name}, ${failed ? (draft.error ?? 'Could not upload') : uploading ? 'uploading' : fileSize(draft.file.size)}`}
      style={{
        height: 56,
        maxWidth: 220,
        borderRadius: radius.lg,
        backgroundColor: failed ? alpha(c.destructive, 0.1) : c.muted,
        overflow: 'hidden',
      }}
    >
      {/* The whole chip opens the picture (all but the X, which takes it out). */}
      <Press
        disabled={!picture}
        dim={false}
        haptic={false}
        scale={0.98}
        onPress={() => undefined}
        accessibilityRole={picture ? 'imagebutton' : undefined}
        accessibilityLabel={picture ? `View ${name}` : undefined}
        testID="draft-file-open"
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          height: 56,
          paddingLeft: 6,
          paddingRight: 34,
          borderRadius: radius.lg,
        }}
      >
        <View
          style={{
            width: 44,
            height: 44,
            borderRadius: radius.sm,
            overflow: 'hidden',
            backgroundColor: c.background,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {picture ? (
            <Image
              source={imageSource(draft.file.uri)}
              style={{ width: 44, height: 44 }}
              contentFit="cover"
              transition={dur.quick}
              accessibilityIgnoresInvertColors
            />
          ) : (
            <FileText size={20} color={c.mutedForeground} strokeWidth={2} />
          )}
          <Animated.View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' },
              shade,
            ]}
          >
            <ActivityIndicator size="small" color="#ffffff" />
          </Animated.View>
        </View>
        <View style={{ minWidth: 0, flexShrink: 1 }}>
          <T variant="captionMedium" numberOfLines={1} style={failed ? { color: c.destructive } : undefined}>
            {name}
          </T>
          <T
            variant="caption"
            numberOfLines={1}
            style={{ fontSize: 11, lineHeight: 15, color: failed ? c.destructive : c.mutedForeground }}
          >
            {failed
              ? (draft.error ?? 'Could not upload')
              : uploading
                ? 'Uploading…'
                : fileSize(draft.file.size)}
          </T>
        </View>
      </Press>
      <View style={{ position: 'absolute', top: 2, right: 2 }}>
        <IconButton icon={X} label={`Remove ${draft.file.name || 'file'}`} size={28} onPress={onRemove} />
      </View>
      {uploading && (
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: 3,
              backgroundColor: c.primary,
              transformOrigin: 'left',
            },
            bar,
          ]}
        />
      )}
    </Animated.View>
  );
}

/** A picked picture as a small square: the picture alone (no name or size), its X, its upload. */
function DraftThumb({
  draft,
  onRemove,
  onView,
  onDraw,
}: {
  draft: DraftFile;
  onRemove: () => void;
  onView: () => void;
  /** Draw on it (only where the app can save drawings). */
  onDraw?: () => void;
}) {
  const { c } = useTheme();
  const failed = draft.status === 'error';
  const uploading = draft.status === 'uploading';
  const name = draft.file.name || 'Pasted image';
  const sent = useSharedValue(0);
  const creep = useSharedValue(0);
  useEffect(() => {
    sent.set(withTiming(draft.progress ?? 0, { duration: dur.quick, easing: ease.move }));
  }, [draft.progress, sent]);
  useEffect(() => {
    if (uploading) creep.set(withTiming(0.9, { duration: 6000, easing: Easing.out(Easing.cubic) }));
    else creep.set(withTiming(1, { duration: dur.quick, easing: ease.out }));
  }, [uploading, creep]);
  const bar = useAnimatedStyle(() => ({
    transform: [{ scaleX: Math.max(creep.value, 0.08 + 0.8 * sent.value) }],
  }));
  return (
    <Animated.View
      entering={enter.pop}
      exiting={exit.fade}
      layout={layout}
      testID="draft-file"
      accessibilityLabel={`${name}, ${failed ? (draft.error ?? 'Could not upload') : uploading ? 'uploading' : 'attached'}`}
      style={{ width: THUMB, height: THUMB }}
    >
      <Press
        dim={false}
        haptic={false}
        scale={0.96}
        onPress={onView}
        accessibilityRole="imagebutton"
        accessibilityLabel={`View ${name}`}
        testID="draft-file-open"
        style={{
          width: THUMB,
          height: THUMB,
          borderRadius: radius.md,
          overflow: 'hidden',
          backgroundColor: c.muted,
          borderWidth: failed ? 2 : 0,
          borderColor: c.destructive,
        }}
      >
        <Image
          source={imageSource(draft.file.uri)}
          style={{ width: THUMB, height: THUMB }}
          contentFit="cover"
          transition={dur.quick}
          accessibilityIgnoresInvertColors
        />
        {uploading && (
          <View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: 'rgba(0,0,0,0.35)', alignItems: 'center', justifyContent: 'center' },
            ]}
          >
            <ActivityIndicator size="small" color="#ffffff" />
            <Animated.View
              style={[
                {
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 3,
                  backgroundColor: c.primary,
                  transformOrigin: 'left',
                },
                bar,
              ]}
            />
          </View>
        )}
      </Press>
      {onDraw && !uploading && (
        <Press
          accessibilityRole="button"
          accessibilityLabel={`Draw on ${name}`}
          onPress={onDraw}
          hitSlop={6}
          scale={0.9}
          testID="draft-draw"
          style={{
            position: 'absolute',
            left: 4,
            bottom: 4,
            width: 22,
            height: 22,
            borderRadius: 11,
            backgroundColor: 'rgba(0,0,0,0.6)',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Pencil size={12} color="#ffffff" strokeWidth={2.4} />
        </Press>
      )}
      <Press
        accessibilityRole="button"
        accessibilityLabel={`Remove ${name}`}
        onPress={onRemove}
        hitSlop={8}
        scale={0.9}
        style={{
          position: 'absolute',
          top: -6,
          right: -6,
          width: 22,
          height: 22,
          borderRadius: 11,
          backgroundColor: c.foreground,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <X size={13} color={c.background} strokeWidth={2.6} />
      </Press>
    </Animated.View>
  );
}

const THUMB = 64;

/**
 * What is attached to the message being written: pictures as small squares in one line that scrolls
 * (tap one to see them all full screen and swipe between them), other files as chips after them.
 */
export function DraftFiles({
  drafts,
  onRemove,
  onReplace,
}: {
  drafts: DraftFile[];
  onRemove: (key: string) => void;
  /** A picture drawn on takes the old one's place. */
  onReplace?: (key: string, file: PickedFile) => void;
}) {
  const [viewing, setViewing] = useState<number | null>(null);
  const [drawing, setDrawing] = useState<DraftFile | null>(null);
  const draw = canMarkUp && onReplace ? (d: DraftFile) => setDrawing(d) : undefined;
  if (!drafts.length) return null;
  const pictures = drafts.filter((d) => isImage(d.file));
  const others = drafts.filter((d) => !isImage(d.file));
  const byKey = new Map(pictures.map((d) => [d.key, d.file.uri]));
  return (
    <Animated.View layout={layout} accessibilityLabel="Attached files">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: 10, paddingHorizontal: 12, paddingTop: 14, paddingRight: 18, alignItems: 'center' }}
      >
        {pictures.map((d, i) => (
          <DraftThumb
            key={d.key}
            draft={d}
            onRemove={() => onRemove(d.key)}
            onView={() => setViewing(i)}
            {...(draw ? { onDraw: () => draw(d) } : {})}
          />
        ))}
        {others.map((d) => (
          <DraftChip key={d.key} draft={d} onRemove={() => onRemove(d.key)} />
        ))}
      </ScrollView>
      {pictures.length > 0 && (
        <SharedViewer
          files={pictures.map((d) => ({ id: d.key, name: d.file.name || 'Pasted image' })) as never}
          start={viewing ?? 0}
          open={viewing !== null}
          onClose={() => setViewing(null)}
          thumb={(id: string) => imageSource(byKey.get(id) ?? '')}
          original={(id: string) => imageSource(byKey.get(id) ?? '')}
          link={() => new Promise<string>(() => undefined)}
          {...(draw
            ? {
                action: {
                  label: 'Draw on this photo',
                  icon: Pencil,
                  onPress: (i: number) => {
                    setViewing(null);
                    const d = pictures[i];
                    if (d) draw(d);
                  },
                },
              }
            : {})}
        />
      )}
      {drawing && onReplace && (
        <PhotoMarkup
          uri={drawing.file.uri}
          name={drawing.file.name || 'photo'}
          open
          onClose={() => setDrawing(null)}
          onDone={(file) => {
            onReplace(drawing.key, file);
            setDrawing(null);
          }}
        />
      )}
    </Animated.View>
  );
}
