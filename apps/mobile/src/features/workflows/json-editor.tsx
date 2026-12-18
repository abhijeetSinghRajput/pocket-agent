import { TextInput } from 'react-native';
import { fonts, radius, useTheme } from '@/lib/theme';
import { useHighlighted } from './use-highlighted';

const SIZE = 13;
const LINE = 19;
const PAD = 12;

/**
 * The workflow's JSON, editable and coloured like code in the chat. The coloured runs are the text
 * field's own children (one layer: no see-through field over a coloured copy, which Android drew as
 * dark, misaligned ghost text). Long lines wrap, so a long prompt reads without scrolling sideways.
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
  const coloured = useHighlighted(value, 'json');
  return (
    <TextInput
      onChangeText={onChangeText}
      multiline
      scrollEnabled={false}
      editable={editable}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      autoComplete="off"
      importantForAutofill="no"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      selectionColor={c.primary}
      cursorColor={c.primary}
      textAlignVertical="top"
      style={{
        minHeight: 320,
        padding: PAD,
        backgroundColor: c.code,
        borderRadius: radius.lg,
        borderWidth: 1.5,
        borderColor: invalid ? c.destructive : c.border,
        color: c.foreground,
        fontFamily: fonts.mono,
        fontSize: SIZE,
        lineHeight: LINE,
        includeFontPadding: false,
      }}
    >
      {coloured}
    </TextInput>
  );
}
