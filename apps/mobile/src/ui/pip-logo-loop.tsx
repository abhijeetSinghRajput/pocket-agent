import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useTheme } from '@/lib/theme';
import { Pip, type PipFace, type PipShape, type PipState } from '@/ui/pip';


type Beat = {
  /** Logo on screen, or Pip. */
  logo?: boolean;
  face?: PipFace;
  gaze?: { nx: number; ny: number } | null;
  shape?: PipShape;
  state?: PipState;
  ms: number;
};

/**
 * The mascot loop video (19.7 s), beat by beat: the logo's play mark spins into Pip, Pip runs
 * through faces and shapes, gets a notification, and spins back into the logo.
 */
const LOOP: Beat[] = [
  { logo: true, ms: 1200 },
  { face: 'neutral', gaze: null, ms: 3300 }, // morphs in (~1 s), then looks around
  { gaze: { nx: -0.5, ny: 0.4 }, ms: 500 },
  { face: 'happy', gaze: null, ms: 1000 },
  { face: 'curious', ms: 1500 },
  { face: 'surprised', ms: 1000 },
  { face: 'confused', ms: 1000 },
  { face: 'neutral', ms: 500 },
  { shape: 'squircle', ms: 1000 },
  { shape: 'hexagon', ms: 1000 },
  { shape: 'pebble', ms: 1000 },
  { shape: 'triangle', ms: 1000 },
  { face: 'proud', ms: 1500 },
  { face: 'surprised', state: 'notify', ms: 1000 },
  { face: 'neutral', gaze: { nx: 0, ny: 0.5 }, ms: 1000 },
  { logo: true, ms: 1200 }, // spins back into the logo; holds with the first beat
];

const SPARKS = Array.from({ length: 8 }, (_, i) => (i / 8) * 2 * Math.PI + 0.3);

function Spark({ angle, p, size, color }: { angle: number; p: SharedValue<number>; size: number; color: string }) {
  const style = useAnimatedStyle(() => {
    const k = p.get();
    const r = size * (0.32 + 0.22 * k);
    return {
      opacity: Math.sin(Math.PI * Math.min(1, Math.max(0, k))) * 0.9,
      transform: [{ translateX: Math.cos(angle) * r }, { translateY: Math.sin(angle) * r }],
    };
  });
  return (
    <Animated.View
      style={[
        {
          position: 'absolute',
          left: size / 2 - 1,
          top: size / 2 - 1,
          width: 2,
          height: 2,
          borderRadius: 1,
          backgroundColor: color,
        },
        style,
      ]}
    />
  );
}

/**
 * The app logo, alive: forever, it turns into Pip, plays through its faces and shapes, and turns back.
 * Just the logo when motion is reduced.
 */
export function LogoLoop({ size = 36 }: { size?: number }) {
  const { c } = useTheme();
  const reduce = useReducedMotion();
  const [i, setI] = useState(0);
  const beat = LOOP[i]!;
  const upTo = LOOP.slice(0, i + 1);
  const face = upTo.findLast((b) => b.face)?.face ?? 'neutral';
  const gaze = upTo.findLast((b) => b.gaze !== undefined)?.gaze ?? null;
  const shape = upTo.findLast((b) => b.shape)?.shape ?? 'triangle';
  const p = useSharedValue(0); // 0: logo, 1: Pip

  useEffect(() => {
    if (reduce) return;
    const next = setTimeout(() => setI((n) => (n + 1) % LOOP.length), LOOP[i]!.ms);
    return () => clearTimeout(next);
  }, [i, reduce]);

  const pip = !beat.logo && !reduce;
  useEffect(() => {
    p.set(withTiming(pip ? 1 : 0, { duration: 1000, easing: Easing.bezier(0.45, 0, 0.1, 1) }));
  }, [pip, p]);

  const logoStyle = useAnimatedStyle(() => {
    const k = p.get();
    return {
      opacity: interpolate(k, [0, 0.55], [1, 0], 'clamp'),
      transform: [{ scale: interpolate(k, [0, 0.6], [1, 0.8], 'clamp') }],
    };
  });
  // The play mark (a triangle pointing right) spins upright and grows into Pip.
  const pipStyle = useAnimatedStyle(() => {
    const k = p.get();
    return {
      opacity: interpolate(k, [0.25, 0.55], [0, 1], 'clamp'),
      transform: [{ rotate: `${interpolate(k, [0.25, 1], [450, 0], 'clamp')}deg` }, { scale: interpolate(k, [0.25, 1], [0.35, 1], 'clamp') }],
    };
  });

  return (
    <View style={{ width: size, height: size }}>
      <Animated.View style={[{ position: 'absolute', inset: 0 }, logoStyle]}>
        <Image
          source={require('@/assets/images/logo.png')}
          style={{ width: size, height: size, borderRadius: size * 0.28 }}
          accessibilityIgnoresInvertColors
        />
      </Animated.View>
      {!reduce && (
        <>
          {SPARKS.map((a) => (
            <Spark key={a} angle={a} p={p} size={size} color={c.mascot} />
          ))}
          <Animated.View style={[{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' }, pipStyle]}>
            <Pip
              size={size * 1.05}
              paper="#ffffff"
              face={face}
              gaze={gaze}
              shape={shape}
              state={beat.state ?? 'idle'}
              playKey={i}
            />
          </Animated.View>
        </>
      )}
    </View>
  );
}
