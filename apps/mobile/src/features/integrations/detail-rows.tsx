import { ChevronRight, ExternalLink } from 'lucide-react-native';
import { Children, isValidElement, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { alpha, radius, useTheme } from '@/lib/theme';
import { Press, T } from '@/ui/core';

/**
 * Connector details as a settings list: a small label over each group, then rows of one card,
 * every row the same height rhythm, its words on the left and its control on the right.
 */

const PAD = 16;
/** The corners between the rows of a group (its two ends use radius.xl). */
const INNER = 5;

/** A group: its label (and a note on the right), then its rows as tiles with thin gaps, round at the ends. */
export function Group({
  title,
  right,
  footer,
  children,
  testID,
}: {
  title?: string;
  right?: string;
  footer?: string;
  children: ReactNode;
  testID?: string;
}) {
  const { c, dark } = useTheme();
  const rows = Children.toArray(children).filter(isValidElement);
  if (!rows.length) return null;
  return (
    <View style={{ gap: 8 }} testID={testID}>
      {title && (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 4,
          }}
        >
          <T variant="overline" tone="muted" accessibilityRole="header" style={{ fontSize: 11.5 }}>
            {title}
          </T>
          {right && (
            <T variant="caption" tone="muted">
              {right}
            </T>
          )}
        </View>
      )}
      {/* A grouped list: each row its own tile with a thin gap between, round only at the two ends. */}
      <View style={{ gap: 2 }}>
        {rows.map((row, n) => {
          const first = n === 0;
          const last = n === rows.length - 1;
          return (
            <View
              key={row.key ?? n}
              style={{
                backgroundColor: c.card,
                borderTopLeftRadius: first ? radius.xl : INNER,
                borderTopRightRadius: first ? radius.xl : INNER,
                borderBottomLeftRadius: last ? radius.xl : INNER,
                borderBottomRightRadius: last ? radius.xl : INNER,
                borderWidth: dark ? 0 : StyleSheet.hairlineWidth,
                borderColor: c.border,
                overflow: 'hidden',
              }}
            >
              {row}
            </View>
          );
        })}
      </View>
      {footer && (
        <T variant="caption" tone="muted" style={{ paddingHorizontal: 4 }}>
          {footer}
        </T>
      )}
    </View>
  );
}

/**
 * One row: an optional mark, a title with an optional line under it, and what sits on the right
 * (a switch, a button, a value). Pressable rows get a chevron, or an arrow out when they open a page.
 */
export function Row({
  title,
  subtitle,
  subtitleTone = 'muted',
  mono,
  left,
  right,
  onPress,
  link,
  plain,
  danger,
  disabled,
  testID,
}: {
  title: string;
  subtitle?: string | null;
  subtitleTone?: 'muted' | 'warning' | 'danger';
  /** The subtitle is an address or a command. */
  mono?: boolean;
  left?: ReactNode;
  right?: ReactNode;
  onPress?: () => void;
  /** Opens outside the app (an arrow out instead of the chevron). */
  link?: boolean;
  /** An action that needs no chevron (Sign out, Remove). */
  plain?: boolean;
  danger?: boolean;
  disabled?: boolean;
  testID?: string;
}) {
  const { c } = useTheme();
  const subColor =
    subtitleTone === 'warning' ? c.warning : subtitleTone === 'danger' ? c.destructive : c.mutedForeground;
  const body = (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: PAD,
        paddingVertical: subtitle ? 11 : 14,
        minHeight: 52,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {left}
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <T variant="bodyMedium" numberOfLines={1} style={danger ? { color: c.destructive } : undefined}>
          {title}
        </T>
        {!!subtitle && (
          <T
            variant={mono ? 'mono' : 'caption'}
            numberOfLines={mono ? 1 : 2}
            selectable={mono}
            style={[{ color: subColor }, mono ? { fontSize: 12, lineHeight: 17 } : null]}
          >
            {subtitle}
          </T>
        )}
      </View>
      {right}
      {onPress &&
        !plain &&
        (link ? (
          <ExternalLink size={16} color={c.mutedForeground} />
        ) : (
          <ChevronRight size={18} color={c.mutedForeground} />
        ))}
    </View>
  );
  if (!onPress) return <View testID={testID}>{body}</View>;
  return (
    <Press
      accessibilityRole={link ? 'link' : 'button'}
      accessibilityLabel={subtitle ? `${title}, ${subtitle}` : title}
      disabled={disabled}
      scale={0.99}
      onPress={onPress}
      testID={testID}
    >
      {body}
    </Press>
  );
}

/** A small tag on a row ("Untrusted", "Default"): tinted text, no border. */
export function Tag({ label, tone = 'muted' }: { label: string; tone?: 'muted' | 'warning' | 'primary' }) {
  const { c } = useTheme();
  const color = tone === 'warning' ? c.warning : tone === 'primary' ? c.primary : c.mutedForeground;
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 1.5,
        borderRadius: radius.full,
        backgroundColor: alpha(color, 0.14),
      }}
    >
      <T variant="captionMedium" style={{ color, fontSize: 11.5, lineHeight: 16 }} numberOfLines={1}>
        {label}
      </T>
    </View>
  );
}

/**
 * A row for a connection or an account: its mark, its name, a line or two under it (status, address),
 * small tags, and a chevron. Same rhythm as `Row`, for things that are opened rather than set.
 */
export function RichRow({
  left,
  title,
  lines,
  tags,
  right,
  onPress,
  accessibilityLabel,
  testID,
}: {
  left: ReactNode;
  title: string;
  lines: ReactNode[];
  tags?: ReactNode[];
  /** What sits on the right (a count badge, "Set up"); replaces the chevron. */
  right?: ReactNode;
  onPress: () => void;
  accessibilityLabel: string;
  testID?: string;
}) {
  const { c } = useTheme();
  const shownTags = (tags ?? []).filter(Boolean);
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      scale={0.99}
      onPress={onPress}
      testID={testID}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: PAD,
        paddingVertical: 12,
      }}
    >
      {left}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="bodyMedium" numberOfLines={1}>
          {title}
        </T>
        {lines.filter(Boolean)}
        {shownTags.length > 0 && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>{shownTags}</View>
        )}
      </View>
      {right ?? <ChevronRight size={18} color={c.mutedForeground} />}
    </Press>
  );
}

/** A count in a round blue badge (a connector's tools), as in Claude's connector list. */
export function CountBadge({ count, label }: { count: number; label: string }) {
  const { dark } = useTheme();
  const bg = dark ? '#0d2a4d' : '#dce9fd';
  const fg = dark ? '#7db4ff' : '#1a5fc8';
  return (
    <View
      accessibilityLabel={label}
      style={{
        minWidth: 26,
        height: 24,
        paddingHorizontal: 8,
        borderRadius: radius.full,
        backgroundColor: bg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <T variant="captionMedium" style={{ color: fg, fontSize: 12.5, lineHeight: 16 }} numberOfLines={1}>
        {String(count)}
      </T>
    </View>
  );
}
