import type { AttachmentRef } from '@pocket-agent/protocol';
import { Image } from 'expo-image';
import { X, type LucideIcon } from 'lucide-react-native';
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Modal, StyleSheet, useWindowDimensions, View } from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  ScrollView,
  useExclusiveGestures,
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { dur, ease, enter, settleSpring } from '@/lib/motion';
import { Press, T } from '@/ui/core';

const WHITE = '#ffffff';
const MAX_ZOOM = 5;
const DOUBLE_TAP_ZOOM = 2.5;
/** How far a picture is pulled down (or flicked) before letting go closes the viewer. */
const DISMISS_DISTANCE = 120;
const DISMISS_VELOCITY = 900;

type SharedNumber = ReturnType<typeof useSharedValue<number>>;

/** What a page's gestures move, shared by every page (only the page in view uses them). */
interface Motion {
  progress: SharedNumber;
  scale: SharedNumber;
  saved: SharedNumber;
  tx: SharedNumber;
  ty: SharedNumber;
  drag: SharedNumber;
  from: ReturnType<typeof useSharedValue<{ x: number; y: number }>>;
}

/**
 * One picture's page. Every page builds the same gestures and the same moving style whether or not
 * it is the one in view; only `enabled` and what the style reads switch over. Swapping in a different
 * gesture (or none) changed the native detector under the picture, which remounted it: it loaded
 * again and faded back in, a flicker every time the page changed mid-swipe.
 */
function Page({
  active,
  zoomed,
  motion,
  width,
  height,
  setZoomed,
  onClose,
  onTap,
  children,
}: {
  active: boolean;
  zoomed: boolean;
  motion: Motion;
  width: number;
  height: number;
  setZoomed: (z: boolean) => void;
  onClose: () => void;
  onTap: () => void;
  children: ReactNode;
}) {
  const { progress, scale, saved, tx, ty, drag, from } = motion;

  const resetZoom = () => {
    'worklet';
    scale.set(withSpring(1, settleSpring));
    saved.set(1);
    tx.set(withSpring(0, settleSpring));
    ty.set(withSpring(0, settleSpring));
    scheduleOnRN(setZoomed, false);
  };

  /** How far a zoomed picture may move before its edge would leave the screen. */
  const bound = (s: number, size: number) => {
    'worklet';
    return Math.max(0, (size * s - size) / 2);
  };

  const pinch = usePinchGesture({
    enabled: active,
    onUpdate: (e) => {
      'worklet';
      scale.set(Math.min(MAX_ZOOM, Math.max(0.8, saved.get() * e.scale)));
    },
    onDeactivate: () => {
      'worklet';
      const s = scale.get();
      if (s <= 1.01) resetZoom();
      else {
        saved.set(s);
        scheduleOnRN(setZoomed, true);
      }
    },
  });
  // Zoomed: drag to look around, never past the picture's edges.
  const look = usePanGesture({
    enabled: active && zoomed,
    onBegin: () => {
      'worklet';
      from.set({ x: tx.get(), y: ty.get() });
    },
    onUpdate: (e) => {
      'worklet';
      const s = scale.get();
      const bx = bound(s, width);
      const by = bound(s, height);
      tx.set(Math.min(bx, Math.max(-bx, from.get().x + e.translationX)));
      ty.set(Math.min(by, Math.max(-by, from.get().y + e.translationY)));
    },
  });
  // Not zoomed: pull the picture down (or up) to close; a sideways move is left to the pages.
  const dismiss = usePanGesture({
    enabled: active && !zoomed,
    activeOffsetY: [-12, 12],
    failOffsetX: [-12, 12],
    onUpdate: (e) => {
      'worklet';
      drag.set(e.translationY);
    },
    onDeactivate: (e) => {
      'worklet';
      if (Math.abs(e.translationY) > DISMISS_DISTANCE || Math.abs(e.velocityY) > DISMISS_VELOCITY)
        scheduleOnRN(onClose);
      else drag.set(withSpring(0, settleSpring));
    },
  });
  const doubleTap = useTapGesture({
    enabled: active,
    numberOfTaps: 2,
    onDeactivate: (e) => {
      'worklet';
      if (e.canceled) return;
      if (scale.get() > 1.01) resetZoom();
      else {
        scale.set(withSpring(DOUBLE_TAP_ZOOM, settleSpring));
        saved.set(DOUBLE_TAP_ZOOM);
        scheduleOnRN(setZoomed, true);
      }
    },
  });
  const singleTap = useTapGesture({
    enabled: active,
    onDeactivate: (e) => {
      'worklet';
      if (!e.canceled) scheduleOnRN(onTap);
    },
  });
  const zoomAndLook = useSimultaneousGestures(pinch, look);
  const gesture = useExclusiveGestures(zoomAndLook, dismiss, doubleTap, singleTap);

  // The page in view follows the zoom and the pull; the others only fade in with the viewer.
  const style = useAnimatedStyle(() => {
    if (!active)
      return { opacity: progress.get(), transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] };
    return {
      opacity: progress.get(),
      transform: [
        { translateX: tx.get() },
        { translateY: ty.get() + drag.get() },
        {
          scale:
            (0.95 + 0.05 * progress.get()) *
            scale.get() *
            interpolate(Math.abs(drag.get()), [0, 400], [1, 0.85], 'clamp'),
        },
      ],
    };
  });

  return (
    <View style={{ width, height }}>
      <GestureDetector gesture={gesture}>
        <Animated.View style={style} collapsable={false}>
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

/**
 * The pictures of a message, full screen on a dark backdrop. Swipe sideways between them; pinch or
 * double-tap to zoom and drag to look around while zoomed; pull a picture down to close (it follows
 * the finger and the backdrop fades with it). A tap shows or hides the name and the close button; it
 * never closes the viewer by accident. The X and the back button close it too.
 */
export function ImageViewer({
  files,
  start,
  open,
  onClose,
  thumb,
  original,
  link,
  action,
}: {
  files: AttachmentRef[];
  start: number;
  open: boolean;
  onClose: () => void;
  /** The small preview of a file (always there). */
  thumb: (id: string) => { uri: string; headers?: Record<string, string> };
  /** The original from its signed link. */
  original: (id: string, uri: string) => { uri: string; cacheKey?: string };
  /** A signed link to the original. */
  link: (id: string) => Promise<string>;
  /** An extra button in the top bar for the picture in view (e.g. Draw). */
  action?: { label: string; icon: LucideIcon; onPress: (index: number) => void };
}) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const reduce = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  const [index, setIndex] = useState(start);
  const [chrome, setChrome] = useState(true);
  const [originals, setOriginals] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const progress = useSharedValue(0);
  const scale = useSharedValue(1);
  const saved = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const drag = useSharedValue(0); // pulled down while not zoomed
  const from = useSharedValue({ x: 0, y: 0 });
  // Zoomed in: the pages stop swiping, so a drag looks around the picture instead.
  const [zoomed, setZoomed] = useState(false);
  const pages = useRef<ComponentRef<typeof ScrollView>>(null);

  if (open && !mounted) setMounted(true);
  // Opening at a picture: start there, with the name showing.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  if (open && openedAt !== start) {
    setOpenedAt(start);
    setIndex(start);
    setChrome(true);
    setZoomed(false);
  }
  if (!open && openedAt !== null) setOpenedAt(null);

  // …and with nothing zoomed or moved.
  useEffect(() => {
    if (!open) return;
    scale.set(1);
    saved.set(1);
    tx.set(0);
    ty.set(0);
    drag.set(0);
    const t = setTimeout(() => pages.current?.scrollTo({ x: start * width, animated: false }), 0);
    return () => clearTimeout(t);
  }, [open, start, width, scale, saved, tx, ty, drag]);

  useEffect(() => {
    if (!mounted) return;
    if (open) progress.set(withTiming(1, { duration: reduce ? 0 : dur.enter, easing: ease.out }));
    else
      progress.set(
        withTiming(0, { duration: reduce ? 0 : dur.quick, easing: ease.out }, (done) => {
          if (done) scheduleOnRN(setMounted, false);
        }),
      );
  }, [open, mounted, progress, reduce]);

  // The original of the picture in view and its neighbours, fetched behind their previews.
  useEffect(() => {
    if (!open) return;
    let live = true;
    for (const i of [index, index - 1, index + 1]) {
      const f = files[i];
      if (!f || originals[f.id]) continue;
      link(f.id)
        .then((url) => {
          if (!live) return;
          setOriginals((o) => ({ ...o, [f.id]: url }));
          if (i === index) setError(null);
        })
        .catch((err: Error) => live && i === index && setError(err.message));
    }
    return () => {
      live = false;
    };
  }, [open, index, files, originals, link]);

  const toggleChrome = () => setChrome((v) => !v);
  /** The page the swipe settled on (native paging: the system's own swipe between pictures). */
  const onPage = (x: number) => {
    const i = Math.max(0, Math.min(files.length - 1, Math.round(x / width)));
    if (i === index) return;
    setIndex(i);
    setError(null);
    scale.set(1);
    saved.set(1);
    tx.set(0);
    ty.set(0);
  };

  const backdrop = useAnimatedStyle(() => ({
    opacity: progress.get() * interpolate(Math.abs(drag.get()), [0, 400], [1, 0.2], 'clamp'),
  }));
  const motion: Motion = { progress, scale, saved, tx, ty, drag, from };

  if (!mounted) return null;
  const file = files[index] ?? files[0]!;
  return (
    <Modal
      transparent
      visible
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View
          style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0, 0, 0, 0.95)' }, backdrop]}
        />
        <ScrollView
          ref={pages}
          testID="image-viewer"
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed}
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: start * width, y: 0 }}
          scrollEventThrottle={32}
          onScroll={(e) => onPage(e.nativeEvent.contentOffset.x)}
          onMomentumScrollEnd={(e) => onPage(e.nativeEvent.contentOffset.x)}
          style={StyleSheet.absoluteFill}
        >
          {files.map((f, i) => {
            const uri = originals[f.id];
            const picture = (
              <Image
                source={uri ? original(f.id, uri) : thumb(f.id)}
                placeholder={uri ? thumb(f.id) : undefined}
                placeholderContentFit="contain"
                contentFit="contain"
                transition={{ duration: dur.enter, effect: 'cross-dissolve' }}
                style={{ width, height }}
                accessibilityLabel={f.name}
                accessibilityIgnoresInvertColors
              />
            );
            return (
              <Page
                key={f.id}
                active={i === index}
                zoomed={zoomed}
                motion={motion}
                width={width}
                height={height}
                setZoomed={setZoomed}
                onClose={onClose}
                onTap={toggleChrome}
              >
                {picture}
              </Page>
            );
          })}
        </ScrollView>
        {chrome && (
          <Animated.View
            entering={enter.fade}
            pointerEvents="box-none"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              paddingTop: insets.top + 8,
              paddingBottom: 12,
              paddingLeft: 16,
              paddingRight: 8,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              backgroundColor: 'rgba(0, 0, 0, 0.35)',
            }}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="smallMedium" style={{ color: WHITE }} numberOfLines={1}>
                {file.name}
              </T>
              {files.length > 1 && (
                <T variant="caption" style={{ color: WHITE, opacity: 0.7 }}>
                  {index + 1} of {files.length}
                </T>
              )}
            </View>
            {action && (
              <Press
                accessibilityRole="button"
                accessibilityLabel={action.label}
                onPress={() => action.onPress(index)}
                scale={0.9}
                hitSlop={6}
                testID="viewer-action"
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <action.icon size={21} color={WHITE} strokeWidth={2} />
              </Press>
            )}
            <Press
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              scale={0.9}
              hitSlop={6}
              style={{
                width: 44,
                height: 44,
                borderRadius: 22,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <X size={22} color={WHITE} strokeWidth={2} />
            </Press>
          </Animated.View>
        )}
        {error && (
          <Animated.View
            entering={enter.rise()}
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: 24,
              right: 24,
              bottom: insets.bottom + 24,
              alignItems: 'center',
            }}
          >
            <T variant="small" center style={{ color: WHITE, opacity: 0.85 }} accessibilityRole="alert">
              {error}
            </T>
          </Animated.View>
        )}
      </GestureHandlerRootView>
    </Modal>
  );
}
