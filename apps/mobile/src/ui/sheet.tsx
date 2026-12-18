import { useEffect, useState, type ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { GestureDetector, GestureHandlerRootView, usePanGesture } from 'react-native-gesture-handler';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { dur, ease } from '@/lib/motion';
import { radius, useTheme } from '@/lib/theme';
import { T, tap } from '@/ui/core';

/**
 * A panel that rises from the bottom edge over a dimmed screen. It follows the finger when dragged
 * down and leaves the way it came (drag past a third, flick, tap outside, or the back button).
 * The dimmed screen takes every touch (nothing behind scrolls or reacts) and the panel is solid.
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  children,
  dismissable = true,
  onBack,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children: ReactNode;
  /** False for something that must be answered (a confirmation in progress). */
  dismissable?: boolean;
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
  const dim = useSharedValue(0);

  if (open && !mounted) setMounted(true);

  useEffect(() => {
    if (!mounted) return;
    if (open) {
      y.set(withTiming(0, { duration: dur.sheet, easing: ease.touch }));
      dim.set(withTiming(1, { duration: dur.enter, easing: ease.out }));
    } else {
      dim.set(withTiming(0, { duration: dur.enter, easing: ease.out }));
      y.set(
        withTiming(height, { duration: dur.enter, easing: ease.move }, (done) => {
          if (done) scheduleOnRN(setMounted, false);
        }),
      );
    }
  }, [open, mounted, height, y, dim]);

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
    activeOffsetY: 10,
    failOffsetX: [-24, 24],
    onUpdate: (e) => {
      'worklet';
      y.set(Math.max(0, e.translationY));
    },
    onDeactivate: (e) => {
      'worklet';
      if (e.translationY > height * 0.22 || e.velocityY > 900) scheduleOnRN(dismissed);
      else y.set(withTiming(0, { duration: dur.enter, easing: ease.touch }));
    },
  });

  const panel = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const backdrop = useAnimatedStyle(() => ({ opacity: dim.value }));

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
        {/* Takes every touch outside the panel, even while it fades: a tap closes, a drag does nothing. */}
        <Animated.View
          style={[StyleSheet.absoluteFill, { backgroundColor: c.overlay }, backdrop]}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderTerminationRequest={() => false}
        >
          <Pressable
            style={{ flex: 1 }}
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={dismissable ? onClose : undefined}
          />
        </Animated.View>
        <KeyboardAvoidingView behavior="padding">
          <Animated.View
            accessibilityViewIsModal
            // Touches on the panel's own background stay on the panel.
            onStartShouldSetResponder={() => true}
            style={[
              {
                backgroundColor: c.popover,
                overflow: 'hidden',
                borderTopLeftRadius: radius.xxl,
                borderTopRightRadius: radius.xxl,
                paddingBottom: insets.bottom + 16,
                maxHeight: height - insets.top - 24,
              },
              panel,
            ]}
          >
            {/* Drag down from the handle or the title; the content below scrolls on its own. */}
            <GestureDetector gesture={pan}>
              <View collapsable={false}>
                <View style={{ alignItems: 'center', paddingTop: 10, paddingBottom: 6 }}>
                  <View style={{ width: 40, height: 4.5, borderRadius: 3, backgroundColor: c.border }} />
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
            </GestureDetector>
            <View style={{ paddingHorizontal: 20 }}>{children}</View>
          </Animated.View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}
