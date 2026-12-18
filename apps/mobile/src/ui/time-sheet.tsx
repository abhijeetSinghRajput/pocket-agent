import { useState } from 'react';
import { ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Button, Press, T, tap } from '@/ui/core';
import { Sheet } from '@/ui/sheet';

const ITEM = 44;
const SHOWN = 5;

/** "21:30" → "9:30 PM" (how the field reads). */
export function clockWords(hhmm: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return hhmm || 'Choose a time';
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}

/** One column of a time wheel: the middle row is the choice; it snaps row by row. */
function Wheel({
  values,
  index,
  onChange,
  label,
}: {
  values: string[];
  index: number;
  onChange: (i: number) => void;
  label: string;
}) {
  const { c } = useTheme();
  const settle = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const i = Math.max(0, Math.min(values.length - 1, Math.round(e.nativeEvent.contentOffset.y / ITEM)));
    if (i !== index) {
      tap();
      onChange(i);
    }
  };
  return (
    <View style={{ flex: 1, height: ITEM * SHOWN }} accessibilityLabel={label}>
      {/* The chosen row's band. */}
      <View
        pointerEvents="none"
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: ITEM * 2,
          height: ITEM,
          borderRadius: radius.md,
          backgroundColor: c.muted,
        }}
      />
      <ScrollView
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        snapToInterval={ITEM}
        decelerationRate="fast"
        contentOffset={{ x: 0, y: index * ITEM }}
        contentContainerStyle={{ paddingVertical: ITEM * 2 }}
        onMomentumScrollEnd={settle}
        onScrollEndDrag={(e) => {
          // No fling: the drag's end is where it stops.
          if (!e.nativeEvent.velocity || Math.abs(e.nativeEvent.velocity.y) < 0.05) settle(e);
        }}
      >
        {values.map((v, i) => (
          <Press
            key={v}
            accessibilityRole="button"
            accessibilityLabel={`${label} ${v}`}
            accessibilityState={{ selected: i === index }}
            onPress={() => onChange(i)}
            scale={0.96}
            dim={false}
            style={{ height: ITEM, alignItems: 'center', justifyContent: 'center' }}
          >
            <T
              variant="heading"
              tone={i === index ? 'default' : 'muted'}
              style={{ fontFamily: fonts.mono, fontSize: i === index ? 22 : 18 }}
            >
              {v}
            </T>
          </Press>
        ))}
      </ScrollView>
    </View>
  );
}

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

/**
 * A time of day chosen on two wheels (hours 00–23, minutes 00–59), in a sheet: the field shows the time,
 * tapping it opens this.
 */
export function TimeSheet({
  open,
  value,
  onClose,
  onPick,
}: {
  open: boolean;
  /** "HH:MM", 24-hour. */
  value: string;
  onClose: () => void;
  onPick: (hhmm: string) => void;
}) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  const [h, setH] = useState(m ? Math.min(23, Number(m[1])) : 9);
  const [min, setMin] = useState(m ? Math.min(59, Number(m[2])) : 0);
  const picked = `${HOURS[h]}:${MINUTES[min]}`;
  return (
    <Sheet open={open} onClose={onClose} title="Time" description={clockWords(picked)}>
      <View style={{ gap: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Wheel values={HOURS} index={h} onChange={setH} label="Hour" />
          <T variant="heading" style={{ fontFamily: fonts.mono, fontSize: 22 }}>
            :
          </T>
          <Wheel values={MINUTES} index={min} onChange={setMin} label="Minute" />
        </View>
        <Button
          label="Done"
          onPress={() => {
            onPick(picked);
            onClose();
          }}
        />
      </View>
    </Sheet>
  );
}
