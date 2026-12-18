import { ArrowDown } from 'lucide-react-native';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { enter, exit } from '@/lib/motion';
import { alpha, useTheme } from '@/lib/theme';
import { Press, T } from '@/ui/core';

/**
 * A pill floating at the foot of the screen that takes you down to something further on the page
 * (Profile's "Update waiting", a workflow's revision waiting for approval). Show it while that thing is
 * below what is on screen; `onPress` scrolls there.
 */
export function JumpPill({
  label,
  accessibilityLabel,
  onPress,
  /** Room left below it (the tab bar on a tab's page). */
  above = 0,
  testID,
}: {
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  above?: number;
  testID?: string;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Animated.View
      entering={enter.pop}
      exiting={exit.fade}
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: insets.bottom + above + 16,
        alignItems: 'center',
      }}
    >
      <Press
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        onPress={onPress}
        scale={0.92}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          height: 44,
          paddingLeft: 8,
          paddingRight: 16,
          borderRadius: 22,
          backgroundColor: c.primary,
          shadowColor: '#000',
          shadowOpacity: 0.25,
          shadowRadius: 10,
          shadowOffset: { width: 0, height: 4 },
          elevation: 6,
        }}
      >
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: 14,
            backgroundColor: alpha('#ffffff', 0.22),
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <ArrowDown size={16} color="#ffffff" strokeWidth={2.6} />
        </View>
        <T variant="smallMedium" style={{ color: '#ffffff' }}>
          {label}
        </T>
      </Press>
    </Animated.View>
  );
}
