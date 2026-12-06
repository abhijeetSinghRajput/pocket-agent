import type { StatusTone } from '@pocket-agent/core';
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { alpha, radius, useTheme } from '@/lib/theme';
import { Button, Card, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';

/** Pieces shared by the integration screens. */

export function StatusDot({ tone, size = 8 }: { tone: StatusTone; size?: number }) {
  const { c } = useTheme();
  const color =
    tone === 'success'
      ? c.success
      : tone === 'warning'
        ? c.warning
        : tone === 'danger'
          ? c.destructive
          : c.mutedForeground;
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

export function Chip({ label, tone = 'muted' }: { label: string; tone?: 'muted' | 'warning' | 'danger' }) {
  const { c } = useTheme();
  const color = tone === 'warning' ? c.warning : tone === 'danger' ? c.destructive : c.mutedForeground;
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: color,
        alignSelf: 'flex-start',
      }}
    >
      <T variant="captionMedium" style={{ color }}>
        {label}
      </T>
    </View>
  );
}

export function Section({
  title,
  right,
  children,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card style={{ padding: 16 }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 8,
          gap: 8,
        }}
      >
        <T variant="overline" tone="muted" accessibilityRole="header">
          {title}
        </T>
        {right}
      </View>
      {children}
    </Card>
  );
}

/** A command to run on the PC, in a monospace box. */
export function Command({ children }: { children: string }) {
  const { c } = useTheme();
  return (
    <View style={{ backgroundColor: c.muted, borderRadius: radius.md, padding: 10 }}>
      <T variant="mono" selectable>
        {children}
      </T>
    </View>
  );
}

/**
 * A confirmation that runs `onConfirm`; its error stays in the sheet. `subject` is kept while the
 * sheet closes, so the text doesn't change during the animation.
 */
export function ConfirmSheet<S>({
  subject,
  onClose,
  title,
  description,
  confirmLabel,
  destructive = false,
  onConfirm,
  children,
}: {
  subject: S | null;
  onClose: () => void;
  title: (s: S) => string;
  description?: (s: S) => string;
  confirmLabel: (s: S) => string;
  destructive?: boolean;
  /** Throws to keep the sheet open with the error; returns to close it. */
  onConfirm: (s: S) => Promise<void>;
  children?: (s: S) => ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<S | null>(subject);
  if (subject && subject !== shown) setShown(subject);
  const close = () => {
    setError(null);
    onClose();
  };
  return (
    <Sheet
      open={!!subject}
      onClose={close}
      dismissable={!pending}
      {...(shown ? { title: title(shown) } : {})}
      {...(shown && description ? { description: description(shown) } : {})}
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
        {shown && children?.(shown)}
        {error && <Notice>{error}</Notice>}
        <Button
          label={shown ? confirmLabel(shown) : ''}
          variant={destructive ? 'destructive' : 'primary'}
          size="lg"
          full
          loading={pending}
          testID="confirm-sheet-confirm"
          onPress={async () => {
            if (!shown) return;
            setPending(true);
            setError(null);
            try {
              await onConfirm(shown);
              buzz(true);
              close();
            } catch (err) {
              setError((err as Error).message);
              buzz(false);
            } finally {
              setPending(false);
            }
          }}
        />
        <Button label="Cancel" variant="outline" size="lg" full disabled={pending} onPress={close} />
      </View>
    </Sheet>
  );
}

/** Like Notice, but holds anything (text, a command, a button). */
export function Banner({ tone = 'warning', children }: { tone?: 'warning' | 'danger'; children: ReactNode }) {
  const { c } = useTheme();
  const color = tone === 'danger' ? c.destructive : c.warning;
  return (
    <View
      accessibilityRole="alert"
      style={{
        backgroundColor: alpha(color, 0.12),
        borderRadius: radius.md,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}
