import Animated, { interpolateColor, useAnimatedStyle, type DerivedValue } from 'react-native-reanimated';
import { fonts } from '@/lib/theme';

export const SHIMMER_WIDTH = 2.5;

export function ShimmerLetter({
  char,
  index,
  position,
  base,
  light,
}: {
  char: string;
  index: number;
  position: DerivedValue<number>;
  base: string;
  light: string;
}) {
  const style = useAnimatedStyle(() => {
    const strength = Math.max(0, 1 - Math.abs(index - position.get()) / SHIMMER_WIDTH);
    return { color: interpolateColor(strength, [0, 1], [base, light]) };
  });
  return (
    <Animated.Text style={[{ fontFamily: fonts.medium, fontSize: 14, lineHeight: 20 }, style]}>
      {char}
    </Animated.Text>
  );
}
