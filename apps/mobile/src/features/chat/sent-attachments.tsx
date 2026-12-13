import {
  AttachmentLinkResponse,
  fileExtension,
  isPdf,
  isPreviewable,
  type AttachmentRef,
} from '@pocket-agent/protocol';
import { fileSize, type ChatItem } from '@pocket-agent/core';
import { Image } from 'expo-image';
import * as WebBrowser from 'expo-web-browser';
import { FileText, ImageOff } from 'lucide-react-native';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { ImageViewer } from '@/features/chat/image-viewer';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { API_URL, apiRequest, authHeaders } from '@/lib/api';
import { dur, ease, enter, exit } from '@/lib/motion';
import { alpha, fonts, radius, useTheme } from '@/lib/theme';
import { Press, T, tap } from '@/ui/core';

/** The same words as the web app's lib/attachments. */
/** The small preview the server keeps (also after the file itself was removed). Needs the session. */
export const thumbUrl = (id: string) => `${API_URL}/attachments/${id}/thumb`;
const thumbSource = (id: string) => ({ uri: thumbUrl(id), headers: authHeaders() });

/** Links the server signed, by file: each is valid for 5 minutes; reused for 4. */
const links = new Map<string, { url: Promise<string>; until: number }>();
const LINK_REUSE_MS = 4 * 60_000;

/**
 * A short-lived link to the original file; throws with the reason if it can't be opened any more.
 * Scrolling a photo out of view and back reuses the link instead of asking for a new one.
 */
export function attachmentLink(id: string): Promise<string> {
  const now = Date.now();
  const known = links.get(id);
  if (known && known.until > now) return known.url;
  const url = apiRequest(`/attachments/${id}/link`, AttachmentLinkResponse).then((r) => r.url);
  links.set(id, { url, until: now + LINK_REUSE_MS });
  url.catch(() => links.delete(id));
  if (links.size > 200) links.delete(links.keys().next().value!);
  return url;
}

/** The original, cached on the phone by file (each signed link is a different address). */
const originalSource = (id: string, uri: string) => ({ uri, cacheKey: `attachment-${id}` });

/** Opens the original file in the system browser (PDF viewer, download…). */
export async function openAttachment(id: string): Promise<void> {
  const url = await attachmentLink(id);
  await WebBrowser.openBrowserAsync(url, {
    presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
  });
}

const WHITE = '#ffffff';
/** A picture in a message with several: one line that scrolls sideways, each a portrait tile. */
const STRIP_W = 132;
const STRIP_H = 176;
const ON_BUBBLE = 'rgba(0, 0, 0, 0.15)';
const ON_BUBBLE_DEEP = 'rgba(0, 0, 0, 0.2)';

/** What file cards are drawn on: the bubble's tint inside it; outside it, the chat's lighter card. */
const Surface = createContext({ card: ON_BUBBLE, deep: ON_BUBBLE_DEEP });

/** One sent photo or PDF: its preview; tapping opens the original (while it still exists). */

/** A file card is as wide as its name, up to this (it never stretches across the chat). */
const FILE_CARD_MAX = 300;
function SentFile({
  file,
  single,
  fg,
  onView,
}: {
  file: AttachmentRef;
  single: boolean;
  fg: string;
  /** Opens the message's pictures at this one. */
  onView?: () => void;
}) {
  const surface = useContext(Surface);
  const [broken, setBroken] = useState(false);
  // A photo shown large swaps its preview for the original once that arrives, so it is sharp;
  // the preview shows meanwhile (and stays if the original is gone).
  const [sharp, setSharp] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pdf = isPdf(file);
  const image = isPreviewable(file.mime) && !pdf;

  useEffect(() => {
    if (!image || !single) return;
    let live = true;
    attachmentLink(file.id)
      .then((url) => live && setSharp(url))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [image, single, file.id]);

  async function open() {
    tap();
    if (image && !broken && onView) {
      // A picture opens right here, full screen; the viewer fetches the original behind the preview.
      onView();
      return;
    }
    setOpening(true);
    setError(null);
    try {
      await openAttachment(file.id);
    } catch (err) {
      // Usually: the file was removed after 30 days and only this preview is left.
      setError((err as Error).message);
    } finally {
      setOpening(false);
    }
  }

  const errorText = error && (
    <Animated.View entering={enter.fade}>
      <T variant="caption" style={{ color: fg, opacity: 0.9, marginTop: 4 }} accessibilityRole="alert">
        {error}
      </T>
    </Animated.View>
  );

  if (!isPreviewable(file.mime)) {
    // Not a picture: the file as a card (type, name, size), as wide as its name (at most 300); tapping opens it.
    const ext = fileExtension(file.name) || 'file';
    return (
      <View style={{ maxWidth: FILE_CARD_MAX, minWidth: 0 }}>
        <Press
          accessibilityRole="button"
          accessibilityLabel={`Open ${file.name}`}
          testID="attachment"
          onPress={() => void open()}
          haptic={false}
          scale={0.98}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            padding: 8,
            paddingRight: 12,
            borderRadius: radius.lg,
            backgroundColor: surface.card,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: radius.md,
              backgroundColor: surface.deep,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {opening ? (
              <ActivityIndicator size="small" color={WHITE} />
            ) : (
              <T style={{ fontFamily: fonts.monoMedium, fontSize: 10.5, lineHeight: 14, color: fg }}>
                {ext.slice(0, 4).toUpperCase()}
              </T>
            )}
          </View>
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <T variant="smallMedium" style={{ color: fg, fontSize: 13 }} numberOfLines={1}>
              {file.name}
            </T>
            <T variant="caption" style={{ color: fg, opacity: 0.8, fontSize: 11 }}>
              {fileSize(file.size)}
            </T>
          </View>
        </Press>
        {errorText}
      </View>
    );
  }

  return (
    <View style={single ? { width: 224, maxWidth: '100%' } : { width: STRIP_W }}>
      <Press
        accessibilityRole="imagebutton"
        accessibilityLabel={`Open ${file.name}`}
        accessibilityHint={`${file.name} · ${fileSize(file.size)}`}
        testID="attachment"
        onPress={() => void open()}
        haptic={false}
        scale={0.98}
        style={{ borderRadius: radius.lg, overflow: 'hidden', backgroundColor: surface.card }}
      >
        {broken ? (
          <View
            style={{
              ...(single ? { aspectRatio: 4 / 3 } : { width: STRIP_W, height: STRIP_H }),
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {pdf ? (
              <FileText size={28} color={fg} strokeWidth={1.8} style={{ opacity: 0.8 }} />
            ) : (
              <ImageOff size={28} color={fg} strokeWidth={1.8} style={{ opacity: 0.8 }} />
            )}
          </View>
        ) : (
          <Image
            source={sharp ? originalSource(file.id, sharp) : thumbSource(file.id)}
            placeholder={sharp ? thumbSource(file.id) : undefined}
            placeholderContentFit="cover"
            recyclingKey={file.id}
            contentFit="cover"
            transition={{ duration: dur.enter, effect: 'cross-dissolve' }}
            onError={() => setBroken(true)}
            style={
              single
                ? { width: '100%', height: 224, backgroundColor: WHITE }
                : { width: STRIP_W, height: STRIP_H, backgroundColor: WHITE }
            }
            accessibilityIgnoresInvertColors
          />
        )}
        {pdf && (
          <View
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              paddingHorizontal: 8,
              paddingVertical: 4,
              backgroundColor: 'rgba(0, 0, 0, 0.65)',
            }}
          >
            <FileText size={14} color={WHITE} strokeWidth={2} />
            <T variant="captionMedium" style={{ color: WHITE, fontSize: 11, flex: 1 }} numberOfLines={1}>
              {file.name}
            </T>
          </View>
        )}
        {opening && (
          <Animated.View
            entering={enter.fade}
            exiting={exit.fade}
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: 'rgba(0, 0, 0, 0.4)', alignItems: 'center', justifyContent: 'center' },
            ]}
          >
            <ActivityIndicator size="small" color={WHITE} />
          </Animated.View>
        )}
      </Press>
      {errorText}
    </View>
  );
}

type UploadingFile = NonNullable<Extract<ChatItem, { kind: 'user' }>['uploading']>[number];

/**
 * A file of the message still uploading from this phone: the picture itself (from the phone),
 * dimmed, with its progress; a PDF or other file as a card. It turns into the sent file when stored.
 */
function UploadingTile({ file, single, fg }: { file: UploadingFile; single: boolean; fg: string }) {
  const surface = useContext(Surface);
  const failed = file.progress < 0;
  // Only the bytes' part of an upload reports progress (the server also signs and checks it), so
  // the bar creeps on by itself too, slowing as it goes, and never stalls.
  const sent = useSharedValue(0);
  const creep = useSharedValue(0);
  useEffect(() => {
    sent.set(withTiming(Math.max(0, file.progress), { duration: dur.quick, easing: ease.move }));
  }, [file.progress, sent]);
  useEffect(() => {
    creep.set(withTiming(0.9, { duration: 6000, easing: Easing.out(Easing.cubic) }));
  }, [creep]);
  const bar = useAnimatedStyle(() => ({
    transform: [{ scaleX: Math.max(creep.value, 0.08 + 0.8 * sent.value) }],
  }));
  const percent = Math.round(Math.max(0, Math.min(1, file.progress)) * 100);
  const label = `${file.name}, uploading${percent ? ` ${percent}%` : ''}`;
  const track = (
    <View
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        height: 3,
        backgroundColor: alpha(fg, 0.25),
      }}
    >
      <Animated.View
        style={[{ height: 3, width: '100%', backgroundColor: fg, transformOrigin: 'left' }, bar]}
      />
    </View>
  );

  if (!isPreviewable(file.mime) || isPdf(file)) {
    const ext = fileExtension(file.name) || 'file';
    return (
      <View
        accessibilityLabel={label}
        testID="attachment-uploading"
        style={{
          maxWidth: FILE_CARD_MAX,
          minWidth: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          padding: 8,
          paddingRight: 12,
          borderRadius: radius.lg,
          backgroundColor: surface.card,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radius.md,
            backgroundColor: surface.deep,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {failed ? (
            <FileText size={20} color={fg} strokeWidth={1.8} />
          ) : (
            <ActivityIndicator size="small" color={WHITE} />
          )}
        </View>
        <View style={{ flexShrink: 1, minWidth: 0 }}>
          <T variant="smallMedium" style={{ color: fg, fontSize: 13 }} numberOfLines={1}>
            {file.name}
          </T>
          <T variant="caption" style={{ color: fg, opacity: 0.8, fontSize: 11 }}>
            {ext.slice(0, 4).toUpperCase()} ·{' '}
            {failed ? 'Not uploaded' : `Uploading${percent ? ` ${percent}%` : '…'}`}
          </T>
        </View>
        {!failed && track}
      </View>
    );
  }

  return (
    <View
      accessibilityLabel={label}
      testID="attachment-uploading"
      style={[
        single ? { width: 224, maxWidth: '100%' } : { width: STRIP_W },
        { borderRadius: radius.lg, overflow: 'hidden', backgroundColor: surface.card },
      ]}
    >
      <Image
        source={{ uri: file.uri }}
        recyclingKey={file.key}
        contentFit="cover"
        style={single ? { width: '100%', height: 224 } : { width: STRIP_W, height: STRIP_H }}
        accessibilityIgnoresInvertColors
      />
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: 'rgba(0, 0, 0, 0.35)', alignItems: 'center', justifyContent: 'center', gap: 4 },
        ]}
      >
        {failed ? (
          <ImageOff size={24} color={WHITE} strokeWidth={1.8} />
        ) : (
          <>
            <ActivityIndicator size="small" color={WHITE} />
            {percent > 0 && (
              <T variant="captionMedium" style={{ color: WHITE, fontSize: 11 }}>
                {percent}%
              </T>
            )}
          </>
        )}
      </View>
      {!failed && track}
    </View>
  );
}

/** The photos/PDFs of a message, above its text (and those still uploading from this phone). */
export function SentAttachments({
  files,
  uploading = [],
  color,
  outside = false,
}: {
  files: AttachmentRef[];
  uploading?: UploadingFile[];
  color?: string;
  /** Drawn above the bubble (not inside it): the strip runs edge to edge, from the right. */
  outside?: boolean;
}) {
  const { c } = useTheme();
  const [viewing, setViewing] = useState<number | null>(null);
  const count = files.length + uploading.length;
  const fg = color ?? c.bubbleOutForeground;
  const surface = useMemo(
    () =>
      outside
        ? { card: c.chatCard, deep: alpha(c.foreground, 0.1) }
        : { card: ON_BUBBLE, deep: ON_BUBBLE_DEEP },
    [outside, c],
  );
  if (!count) return null;
  const isPicture = (f: AttachmentRef) => isPreviewable(f.mime) && !isPdf(f);
  const pictures = files.filter(isPicture);
  const others = files.filter((f) => !isPicture(f));
  const single = count === 1;
  const tiles = [
    ...pictures.map((f, i) => (
      <SentFile key={f.id} file={f} single={single} fg={fg} onView={() => setViewing(i)} />
    )),
    ...others
      .filter((f) => isPreviewable(f.mime))
      .map((f) => <SentFile key={f.id} file={f} single={single} fg={fg} />),
    ...uploading
      .filter((u) => isPreviewable(u.mime))
      .map((u) => <UploadingTile key={u.key} file={u} single={single} fg={fg} />),
  ];
  const cards = [
    ...others
      .filter((f) => !isPreviewable(f.mime))
      .map((f) => <SentFile key={f.id} file={f} single={single} fg={fg} />),
    ...uploading
      .filter((u) => !isPreviewable(u.mime))
      .map((u) => <UploadingTile key={u.key} file={u} single={single} fg={fg} />),
  ];
  return (
    <Surface.Provider value={surface}>
      <View
        testID="attachments"
        style={
          outside ? { gap: 6, alignSelf: 'stretch', alignItems: 'flex-end' } : { gap: 6, marginBottom: 6 }
        }
      >
        {single || tiles.length < 2 ? (
          tiles
        ) : (
          // Several pictures: one line that scrolls sideways (they keep their shape, none is cut to a square).
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={
              outside
                ? { gap: 6, flexGrow: 1, justifyContent: 'flex-end', paddingHorizontal: 16 }
                : { gap: 6 }
            }
            style={outside ? { flexGrow: 0, alignSelf: 'stretch', marginHorizontal: -16 } : { flexGrow: 0 }}
            testID="attachment-strip"
          >
            {tiles}
          </ScrollView>
        )}
        {cards}
        {pictures.length > 0 && (
          <ImageViewer
            files={pictures}
            start={viewing ?? 0}
            open={viewing !== null}
            onClose={() => setViewing(null)}
            thumb={thumbSource}
            original={originalSource}
            link={attachmentLink}
          />
        )}
      </View>
    </Surface.Provider>
  );
}
