import { useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { fonts, radius, useTheme } from '@/lib/theme';
import { useHighlighted } from './use-highlighted';

const SIZE = 13.5;
const LINE = 20;
const PAD = 12;
/** Width of one character of the mono font at SIZE (close enough to size the no-wrap layer). */
const CHAR = SIZE * 0.62;

/**
 * The workflow's JSON, editable, coloured like code in the chat, with line numbers. The coloured text sits
 * under a transparent text field (same font, size and lines), so typing shows in colour. Lines don't wrap:
 * long ones scroll sideways, which keeps every line next to its number.
 */
export function JsonEditor({
  value,
  onChangeText,
  editable,
  invalid,
  accessibilityLabel,
  testID,
}: {
  value: string;
  onChangeText: (t: string) => void;
  editable: boolean;
  /** The JSON doesn't parse: the border says so. */
  invalid: boolean;
  accessibilityLabel: string;
  testID?: string;
}) {
  const { c } = useTheme();
  const [boxWidth, setBoxWidth] = useState(0);
  const lines = value.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  const gutter = String(lines.length).length * CHAR + 16;
  const width = Math.max(boxWidth - gutter, longest * CHAR + PAD * 2 + 24);
  const coloured = useHighlighted(value, 'json');
  const text = {
    fontFamily: fonts.mono,
    fontSize: SIZE,
    lineHeight: LINE,
    includeFontPadding: false,
  } as const;
  return (
    <View
      onLayout={(e) => setBoxWidth(e.nativeEvent.layout.width)}
      style={{
        minHeight: 320,
        backgroundColor: c.code,
        borderRadius: radius.lg,
        borderWidth: 1.5,
        borderColor: invalid ? c.destructive : c.border,
        overflow: 'hidden',
        flexDirection: 'row',
      }}
    >
      {/* Line numbers. */}
      <View
        style={{
          width: gutter,
          paddingTop: PAD,
          paddingBottom: PAD,
          alignItems: 'flex-end',
          paddingRight: 8,
          borderRightWidth: 1,
          borderRightColor: c.border,
        }}
      >
        {lines.map((_, i) => (
          <Text key={i} style={[text, { color: c.mutedForeground }]}>
            {i + 1}
          </Text>
        ))}
      </View>
      <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
        <View style={{ width, minHeight: 320 }}>
          <Text style={[text, { color: c.foreground, padding: PAD }]}>
            {coloured}
            {/* A last empty line still takes its height. */}
            {value.endsWith('\n') ? ' ' : ''}
          </Text>
          <TextInput
            value={value}
            onChangeText={onChangeText}
            multiline
            scrollEnabled={false}
            editable={editable}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            accessibilityLabel={accessibilityLabel}
            testID={testID}
            selectionColor={c.primary}
            cursorColor={c.primary}
            style={[
              text,
              {
                position: 'absolute',
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
                padding: PAD,
                paddingTop: PAD,
                paddingBottom: PAD,
                color: 'transparent',
                textAlignVertical: 'top',
              },
            ]}
          />
        </View>
      </ScrollView>
    </View>
  );
}
