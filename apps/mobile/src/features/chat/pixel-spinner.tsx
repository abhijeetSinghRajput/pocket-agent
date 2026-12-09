import { PIXEL_SPINNERS, rippleStrength, tileOpacity, type ExecutionPhase } from '@pocket-agent/core';
import { useEffect } from 'react';
import { View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useTheme } from '@/lib/theme';

const cells = Array.from({ length: 25 }, (_, index) => ({
  index,
  column: index % 5,
  row: Math.floor(index / 5),
}));

function Pixel({
  index,
  row,
  column,
  cellSize,
  phase,
  color,
  progress,
}: (typeof cells)[number] & {
  cellSize: number;
  phase: ExecutionPhase;
  color: string;
  progress: SharedValue<number>;
}) {
  const { frames, shades } = PIXEL_SPINNERS[phase];
  const distance = Math.hypot(row - 2, column - 2);
  const animated = useAnimatedStyle(() => {
    const time = progress.get();
    if (frames) return { opacity: tileOpacity(frames, shades, time, index), transform: [{ scale: 1 }] };
    const height = rippleStrength(time, distance);
    return { opacity: 0.45 + height * 0.55, transform: [{ scale: 0.38 + 0.62 * height }] };
  });
  const gap = phase === 'thinking' ? 0.5 : 0;
  return (
    <Animated.View
      style={[
        {
          position: 'absolute',
          top: row * cellSize + gap / 2,
          left: column * cellSize + gap / 2,
          width: cellSize - gap,
          height: cellSize - gap,
          borderRadius: phase === 'thinking' ? 0.5 : 0,
          backgroundColor: color,
        },
        animated,
      ]}
    />
  );
}

export function PixelSpinner({ phase, size = 18 }: { phase: ExecutionPhase; size?: number }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.set(0);
    if (!reduce)
      progress.set(
        withRepeat(withTiming(1, { duration: PIXEL_SPINNERS[phase].duration, easing: Easing.linear }), -1),
      );
    return () => cancelAnimation(progress);
  }, [phase, progress, reduce]);
  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      {cells.map((cell) => (
        <Pixel
          key={cell.index}
          {...cell}
          cellSize={size / 5}
          progress={progress}
          phase={phase}
          color={phase === 'thinking' ? c.primary : PIXEL_SPINNERS[phase].color}
        />
      ))}
    </View>
  );
}
