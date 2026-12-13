import { useRouter } from 'expo-router';
import { ArrowLeft } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/lib/theme';
import { IconButton, T } from '@/ui/core';

/** The top row's buttons (40 px, as in every NavBar) and the gap under them. */
const ROW = 40;
const GAP = 8;
/** The room the large title takes under the row; folding it away is how far the content moves up. */
export const FOLD = 40;

/**
 * The iOS large-title pattern, as on Browse connectors: a big title under the back button that folds into the top
 * row as the content scrolls. `onScroll` goes on an Animated scroll view, `contentTop` is the padding its content
 * starts below, and `snap` keeps the title from resting half folded.
 */
export function useFoldingTitle() {
  const insets = useSafeAreaInsets();
  const y = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    y.set(e.contentOffset.y);
  });
  const rowTop = insets.top + 8;
  return {
    y,
    onScroll,
    rowTop,
    contentTop: rowTop + ROW + GAP + FOLD + 12,
    snap: { snapToOffsets: [0, FOLD], snapToEnd: false, scrollEventThrottle: 16 } as const,
  };
}

/**
 * The fixed top row (back, and what goes on the right) with the large title that folds into it beside the back
 * button, and a hairline once the content runs under it. Drawn over the scroll view.
 */
export function FoldingTitleBar({
  title,
  y,
  rowTop,
  right,
}: {
  title: string;
  y: SharedValue<number>;
  rowTop: number;
  right?: ReactNode;
}) {
  const { c } = useTheme();
  const router = useRouter();
  // From its own line (scale 1) to beside the back button, centred on the row (scale 0.7).
  const titleMorph = useAnimatedStyle(() => {
    const t = interpolate(y.get(), [0, FOLD], [0, 1], Extrapolation.CLAMP);
    return {
      transform: [
        { translateX: t * (ROW + 12) },
        // Its centre (half its 30 px line below where it starts) onto the row's centre.
        { translateY: -t * (ROW / 2 + GAP + 15) },
        { scale: 1 - 0.3 * t },
      ],
    };
  });
  // The title's own line scrolls away under the row once folded.
  const lineFade = useAnimatedStyle(() => ({
    height: interpolate(y.get(), [0, FOLD], [FOLD, 0], Extrapolation.CLAMP),
  }));
  const divider = useAnimatedStyle(() => ({
    opacity: interpolate(y.get(), [FOLD, FOLD + 24], [0, 1], Extrapolation.CLAMP),
  }));
  return (
    <>
      <Animated.View
        pointerEvents="box-none"
        style={[
          {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 3,
            paddingTop: rowTop,
            paddingHorizontal: 16,
            backgroundColor: c.background,
          },
        ]}
      >
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', height: ROW + GAP }}>
          <IconButton
            icon={ArrowLeft}
            label="Back"
            tone="default"
            filled
            size={ROW}
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          />
          {right}
        </View>
        <Animated.View style={lineFade} />
        <Animated.View
          pointerEvents="none"
          style={[
            { position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, backgroundColor: c.border },
            divider,
          ]}
        />
      </Animated.View>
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
          {title}
        </T>
      </Animated.View>
    </>
  );
}
