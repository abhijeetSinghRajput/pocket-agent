import type { ReactNode } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { radius, useTheme } from '@/lib/theme';

/** The corners between the rows of a group (its two ends use radius.xl). */
const INNER = 5;

/** The gap between the tiles of a group. */
export const GROUP_GAP = 2;

/**
 * One row of a grouped list (as in Claude's tool list): a card-coloured tile, its group's rows a thin gap apart,
 * round only at the group's two ends (`first`, `last`) and barely round between. Used by MCP's settings groups,
 * Browse connectors and the chats list, so they all look the same.
 */
export function GroupTile({
  first,
  last,
  children,
  style,
}: {
  first: boolean;
  last: boolean;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const { c, dark } = useTheme();
  return (
    <View
      style={[
        {
          backgroundColor: c.card,
          borderTopLeftRadius: first ? radius.xl : INNER,
          borderTopRightRadius: first ? radius.xl : INNER,
          borderBottomLeftRadius: last ? radius.xl : INNER,
          borderBottomRightRadius: last ? radius.xl : INNER,
          borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
          borderColor: c.border,
          overflow: 'hidden',
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}
