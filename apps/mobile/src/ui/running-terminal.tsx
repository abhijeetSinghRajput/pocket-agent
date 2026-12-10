import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { Path, Rect, Svg } from 'react-native-svg';

const ICON_UNITS = 25;
const LOOP_MS = 1667;
const STROKE_WIDTH = 2.3;

export function RunningTerminal({
  size,
  color,
  running = true,
}: {
  size: number;
  color: string;
  running?: boolean;
}) {
  const reduceMotion = useReducedMotion();
  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      {running && !reduceMotion && <TerminalAnimation size={size} color={color} />}
      <Svg width={size} height={size} viewBox="0 0 25 25">
        <Rect
          x={1.2}
          y={1.2}
          width={22.6}
          height={22.6}
          rx={4.6}
          stroke={color}
          strokeWidth={STROKE_WIDTH}
          fill="none"
        />
        {(!running || reduceMotion) && (
          <Path
            d="M6.6 9.4L9.6 12.3L6.6 15.2M13.8 15.6H18.2"
            fill="none"
            stroke={color}
            strokeWidth={STROKE_WIDTH}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </Svg>
    </View>
  );
}

function TerminalAnimation({ size, color }: { size: number; color: string }) {
  const progress = useSharedValue(0);
  const unit = size / ICON_UNITS;

  useEffect(() => {
    progress.set(withRepeat(withTiming(1, { duration: LOOP_MS, easing: Easing.linear }), -1));
    return () => cancelAnimation(progress);
  }, [progress]);

  const prompt = useAnimatedStyle(() => {
    const t = progress.get();
    // Jump back below the frame while the prompt is hidden.
    const y =
      t < 0.94
        ? interpolate(t, [0, 0.64, 0.72, 0.94], [0, 0, -8.5, -8.5])
        : interpolate(t, [0.94, 0.96, 0.98, 1], [9, 5, 2.2, 0]);
    return {
      transform: [{ translateY: y * unit }],
      opacity: interpolate(t, [0, 0.78, 0.8, 0.94, 0.96, 1], [1, 1, 0, 0, 1, 1]),
    };
  });
  const chevron = useAnimatedStyle(() => {
    const t = progress.get();
    return { opacity: t >= 0.94 ? 1 : interpolate(t, [0, 0.64, 0.7, 0.94], [1, 1, 0, 0]) };
  });
  const cursor = useAnimatedStyle(() => {
    const t = progress.get();
    return { opacity: (t >= 0.36 && t < 0.42) || (t >= 0.48 && t < 0.52) ? 0 : 1 };
  });
  const output = useAnimatedStyle(() => {
    const t = progress.get();
    return {
      transform: [
        {
          translateY:
            unit *
            interpolate(
              t,
              [0, 0.64, 0.72, 0.78, 0.82, 0.94, 0.96, 1],
              [0, 0, -8.5, -8.5, -11.5, -11.5, -15, -15],
            ),
        },
      ],
      opacity: interpolate(t, [0, 0.94, 0.96, 1], [1, 1, 0, 0]),
    };
  });
  const firstLine = useAnimatedStyle(() => ({
    transform: [{ scaleX: interpolate(progress.get(), [0, 0.64, 0.66, 0.72, 1], [0, 0, 0.27, 1, 1]) }],
  }));
  const secondLine = useAnimatedStyle(() => ({
    transform: [{ scaleX: interpolate(progress.get(), [0, 0.66, 0.68, 0.74, 1], [0, 0, 0.3, 1, 1]) }],
  }));
  const thirdLine = useAnimatedStyle(() => ({
    opacity: interpolate(progress.get(), [0, 0.78, 0.8, 0.84, 0.87, 1], [0, 0, 1, 1, 0, 0]),
  }));
  const outputLine = {
    position: 'absolute' as const,
    left: 6.6 * unit,
    width: 11 * unit,
    height: 1.6 * unit,
    borderRadius: 0.8 * unit,
    backgroundColor: color,
    transformOrigin: 'left center',
  } as const;

  return (
    <View style={[StyleSheet.absoluteFill, { overflow: 'hidden', borderRadius: 4.6 * unit }]}>
      <Animated.View style={[StyleSheet.absoluteFill, prompt]}>
        <Animated.View style={[StyleSheet.absoluteFill, chevron]}>
          <Svg width={size} height={size} viewBox="0 0 25 25">
            <Path
              d="M6.6 9.4L9.6 12.3L6.6 15.2"
              fill="none"
              stroke={color}
              strokeWidth={STROKE_WIDTH}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </Animated.View>
        <Animated.View style={[StyleSheet.absoluteFill, cursor]}>
          <Svg width={size} height={size} viewBox="0 0 25 25">
            <Path d="M13.8 15.6H18.2" stroke={color} strokeWidth={STROKE_WIDTH} strokeLinecap="round" />
          </Svg>
        </Animated.View>
      </Animated.View>
      <Animated.View style={[StyleSheet.absoluteFill, output]}>
        <Animated.View style={[outputLine, { top: 19.8 * unit }, firstLine]} />
        <Animated.View style={[outputLine, { top: 25.2 * unit }, secondLine]} />
        <Animated.View style={[outputLine, { top: 30.8 * unit, width: 3 * unit }, thirdLine]} />
      </Animated.View>
    </View>
  );
}
