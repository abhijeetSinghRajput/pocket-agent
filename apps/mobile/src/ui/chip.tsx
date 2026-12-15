import { Press, T } from '@/ui/core';
import { radius, useTheme } from '@/lib/theme';
import { Gloss } from '@/ui/gloss';

/** A filter chip: a pill that is filled while picked (a category, a PC). */
export function FilterChip({
  label,
  selected,
  outlined,
  onPress,
  testID,
}: {
  label: string;
  selected: boolean;
  /** With a border when not selected (wrapped chips in a sheet). */
  outlined?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const { c } = useTheme();
  return (
    <Press
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      onPress={onPress}
      scale={0.96}
      testID={testID}
      style={{
        paddingHorizontal: 14,
        height: 32,
        justifyContent: 'center',
        borderRadius: radius.full,
        backgroundColor: selected ? c.muted : 'transparent',
        borderWidth: outlined || selected ? 1 : 0,
        borderColor: selected ? 'rgba(255,255,255,0.10)' : c.border,
        overflow: 'hidden',
      }}
    >
      {selected && <Gloss strength={1.3} />}
      <T variant="smallMedium" tone={selected ? 'default' : 'muted'} numberOfLines={1}>
        {label}
      </T>
    </Press>
  );
}
