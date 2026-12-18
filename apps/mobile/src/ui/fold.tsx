import { LinearGradient } from 'expo-linear-gradient';
import { useState, type ReactNode } from 'react';
import { View, type TextLayoutEvent } from 'react-native';
import Animated from 'react-native-reanimated';
import { enter } from '@/lib/motion';
import { alpha, useTheme } from '@/lib/theme';
import { Press, T } from '@/ui/core';

/**
 * Long text folded to a few lines: it fades out at its foot, with "Show more" under it (like a long
 * message in a chat). Short text shows as it is. `render` draws the text with the props it is given
 * (`numberOfLines`, `onTextLayout`), so rich text keeps its own look.
 */
export function Fold({
  lines = 4,
  background,
  render,
}: {
  lines?: number;
  /** The colour behind the text, which the fade blends into. */
  background?: string;
  render: (props: { numberOfLines?: number; onTextLayout: (e: TextLayoutEvent) => void }) => ReactNode;
}) {
  const { c } = useTheme();
  // Measured once unfolded: how many lines the whole text takes.
  const [total, setTotal] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const long = total !== null && total > lines;
  const onTextLayout = (e: TextLayoutEvent) => {
    if (total === null) setTotal(e.nativeEvent.lines.length);
  };
  const folded = long && !open;
  return (
    <View>
      <View>
        {render({ ...(folded ? { numberOfLines: lines } : {}), onTextLayout })}
        {folded && (
          <LinearGradient
            pointerEvents="none"
            colors={[alpha(background ?? c.card, 0), background ?? c.card]}
            style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 28 }}
          />
        )}
      </View>
      {long && (
        <Animated.View entering={enter.fade}>
          <Press
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={open ? 'Show less' : 'Show more'}
            onPress={() => setOpen(!open)}
            scale={0.98}
            style={{ alignSelf: 'flex-start', paddingVertical: 6 }}
          >
            <T variant="smallMedium" tone="muted">
              {open ? 'Show less' : 'Show more'}
            </T>
          </Press>
        </Animated.View>
      )}
    </View>
  );
}
