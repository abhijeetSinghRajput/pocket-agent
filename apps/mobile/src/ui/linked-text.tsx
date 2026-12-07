import { linkParts } from '@pocket-agent/core';
import { Fragment, type ReactNode } from 'react';
import { Linking, Text } from 'react-native';
import { fonts, useTheme } from '@/lib/theme';
import { tap } from '@/ui/core';

/**
 * Plain text with its web addresses tappable (opened in the browser). Goes inside a `T`, which
 * gives the text its style; links keep it and add the link colour.
 */
export function Linked({ text }: { text: string }): ReactNode {
  const { c } = useTheme();
  return linkParts(text).map((p, i) =>
    p.href ? (
      <Text
        key={i}
        accessibilityRole="link"
        onPress={() => {
          tap();
          void Linking.openURL(p.href!).catch(() => undefined);
        }}
        style={{ fontFamily: fonts.medium, color: c.primary, textDecorationLine: 'underline' }}
      >
        {p.text}
      </Text>
    ) : (
      <Fragment key={i}>{p.text}</Fragment>
    ),
  );
}
