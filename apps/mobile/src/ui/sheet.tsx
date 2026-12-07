import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, useWindowDimensions, View, type ScrollViewProps } from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  useNativeGesture,
  usePanGesture,
  type PanGesture,
} from 'react-native-gesture-handler';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import Animated, {
  Extrapolation,
  interpolate,
  scrollTo,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { radius, useTheme } from '@/lib/theme';
import { T, tap } from '@/ui/core';

/**
 * Springs like Android's own bottom sheet: critically damped (no bounce), carrying the finger's speed.
 * Opening and settling back share one spring; leaving clamps at the edge so it never springs back in.
 */
const SPRING = { stiffness: 320, damping: 36, mass: 1 } as const;
/** A downward flick this fast (px/s) closes the sheet wherever it is. */
const FLICK = 700;
/** Dragged further than this share of its height, it closes on release (unless flicked back up). */
const CLOSE_AT = 0.3;

type Ctx = { pan: PanGesture; y: SharedValue<number>; scrollY: SharedValue<number> };
const SheetContext = createContext<Ctx | null>(null);

/**
 * A panel that rises from the bottom edge over a dimmed screen, and moves like a native one: drag it
 * down from anywhere on it (a list inside scrolls first, then hands over at its top), let go and it
 * follows the flick: closes, or springs back. The dim follows it. Back button and tapping outside close
 * it too. Lists inside must be a `SheetScrollView` so the hand-over works.
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  children,
  dismissable = true,
  dragFromBody = true,
  onBack,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children: ReactNode;
  /** False for something that must be answered (a confirmation in progress). */
  dismissable?: boolean;
  /** False when dragging on the body means something else (selecting text): only the top drags. */
  dragFromBody?: boolean;
  /**
   * The back button, when the sheet has its own way back (a folder browser going up). Return true
   * when handled; otherwise back closes the sheet.
   */
  onBack?: () => boolean;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  // Stays mounted through the exit animation.
  const [mounted, setMounted] = useState(open);
  const y = useSharedValue(height);
  const panelHeight = useSharedValue(height);
  // How far a list inside is scrolled (0 = at its top), and where the finger was when it got there.
  const scrollY = useSharedValue(0);
  const anchor = useSharedValue(0);
  // The speed a flick closed it with: the exit carries on from it.
  const exitVelocity = useSharedValue(0);

  if (open && !mounted) setMounted(true);

  useEffect(() => {
    if (!mounted) return;
    if (open) {
      exitVelocity.set(0);
      y.set(withSpring(0, SPRING));
    } else {
      y.set(
        withSpring(
          Math.max(panelHeight.value, 200) + 40,
          { ...SPRING, velocity: exitVelocity.value, overshootClamping: true },
          (done) => {
            if (done) scheduleOnRN(setMounted, false);
          },
        ),
      );
    }
  }, [open, mounted, y, panelHeight, exitVelocity]);

  // A Modal takes the back button itself (it never reaches BackHandler): handled here.
  const back = () => {
    if (onBack?.()) return;
    if (dismissable) onClose();
  };

  // Swiped away: a light tick, like the system's.
  const dismissed = () => {
    tap();
    onClose();
  };
  const pan = usePanGesture({
    enabled: dismissable,
    activeOffsetY: [-10, 10],
    failOffsetX: [-24, 24],
    onActivate: () => {
      'worklet';
      anchor.set(0);
    },
    onUpdate: (e) => {
      'worklet';
      // The list is scrolled down and the sheet is in place: the list has this drag.
      if (scrollY.value > 0.5 && y.value <= 0) {
        anchor.set(e.translationY);
        return;
      }
      y.set(Math.max(0, e.translationY - anchor.value));
    },
    onDeactivate: (e) => {
      'worklet';
      if (y.value <= 0.5) return;
      const v = e.velocityY;
      if (v > FLICK || (y.value > panelHeight.value * CLOSE_AT && v > -FLICK / 2)) {
        exitVelocity.set(v);
        scheduleOnRN(dismissed);
      } else {
        y.set(withSpring(0, { ...SPRING, velocity: v, overshootClamping: true }));
      }
    },
  });

  const panel = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  // The dim follows the sheet: half-way down, half as dark.
  const backdrop = useAnimatedStyle(() => ({
    opacity: interpolate(y.value, [0, Math.max(panelHeight.value, 1)], [1, 0], Extrapolation.CLAMP),
  }));

  const header = (
    <View collapsable={false}>
      <View style={{ alignItems: 'center', paddingTop: 10, paddingBottom: 6 }}>
        <View
          style={{ width: 32, height: 4, borderRadius: 2, backgroundColor: c.mutedForeground, opacity: 0.4 }}
        />
      </View>
      {(title || description) && (
        <View style={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 12, gap: 4 }}>
          {title && <T variant="heading">{title}</T>}
          {description && (
            <T variant="small" tone="muted">
              {description}
            </T>
          )}
        </View>
      )}
    </View>
  );

  if (!mounted) return null;
  return (
    <Modal
      transparent
      visible
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={back}
    >
      {/* A Modal is its own window on Android: gestures inside it need their own root. */}
      <GestureHandlerRootView style={{ flex: 1, justifyContent: 'flex-end' }}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.overlay }, backdrop]}>
          <Pressable
            style={{ flex: 1 }}
            accessibilityLabel="Close"
            onPress={dismissable ? onClose : undefined}
          />
        </Animated.View>
        <KeyboardAvoidingView behavior="padding">
          <SheetContext.Provider value={{ pan, y, scrollY }}>
            <Animated.View
              accessibilityViewIsModal
              onLayout={(e) => panelHeight.set(e.nativeEvent.layout.height)}
              style={[
                {
                  backgroundColor: c.popover,
                  borderTopLeftRadius: radius.xxl,
                  borderTopRightRadius: radius.xxl,
                  paddingBottom: insets.bottom + 16,
                  maxHeight: height - insets.top - 24,
                },
                panel,
              ]}
            >
              {dragFromBody ? (
                <GestureDetector gesture={pan}>
                  <View collapsable={false}>
                    {header}
                    <View style={{ paddingHorizontal: 20 }}>{children}</View>
                  </View>
                </GestureDetector>
              ) : (
                <>
                  <GestureDetector gesture={pan}>{header}</GestureDetector>
                  <View style={{ paddingHorizontal: 20 }}>{children}</View>
                </>
              )}
              {/* Below the bottom edge, so a fast spring never shows a gap under the sheet. */}
              <View
                pointerEvents="none"
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  top: '100%',
                  height: 120,
                  backgroundColor: c.popover,
                }}
              />
            </Animated.View>
          </SheetContext.Provider>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

/**
 * A scrolling list inside a Sheet. It scrolls together with the sheet's drag: pulled down at its top,
 * the sheet moves instead (and the list holds still); pushed back up, the list scrolls again.
 * Outside a Sheet it is a plain scroll view.
 */
export function SheetScrollView({ onScroll: _ignored, ...props }: ScrollViewProps) {
  const ctx = useContext(SheetContext);
  const ref = useAnimatedRef<Animated.ScrollView>();
  const y = ctx?.y;
  const scrollY = ctx?.scrollY;
  useEffect(() => {
    scrollY?.set(0);
    return () => scrollY?.set(0);
  }, [scrollY]);
  const onScroll = useAnimatedScrollHandler((e) => {
    // While the sheet is pulled down, the list stays at its top.
    if (y && y.value > 0.5) {
      scrollTo(ref, 0, 0, false);
      scrollY?.set(0);
      return;
    }
    scrollY?.set(e.contentOffset.y);
  });
  const native = useNativeGesture({ simultaneousWith: ctx?.pan ?? [] });
  const list = (
    <Animated.ScrollView
      ref={ref}
      onScroll={onScroll}
      scrollEventThrottle={16}
      overScrollMode="never"
      bounces={false}
      {...props}
    />
  );
  return ctx ? <GestureDetector gesture={native}>{list}</GestureDetector> : list;
}
