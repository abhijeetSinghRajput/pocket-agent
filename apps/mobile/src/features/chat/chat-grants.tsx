import { commandError, grantTimeLeft, grantWhat, liveChatGrants } from '@pocket-agent/core';
import { CommandResponse, type AgentEventDto, type AgentSessionDto } from '@pocket-agent/protocol';
import { ShieldCheck } from 'lucide-react-native';
import { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import Animated from 'react-native-reanimated';
import { newId } from '@/features/chat/upload';
import { apiRequest } from '@/lib/api';
import { enter, exit } from '@/lib/motion';
import { alpha, useTheme } from '@/lib/theme';
import { Button, Press, T } from '@/ui/core';
import { Sheet } from '@/ui/sheet';
import { useToast } from '@/ui/toast';

/** Re-renders every 30 s, so "min left" and expired approvals stay right without new events. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

async function revoke(sessionId: string, grantId?: string): Promise<string | null> {
  const { command } = await apiRequest(`/sessions/${sessionId}/grants/revoke`, CommandResponse, {
    method: 'POST',
    body: { idempotencyKey: newId(), ...(grantId ? { grantId } : {}) },
  });
  return command.status === 'Failed' ? commandError(command) : null;
}

/**
 * MCP chat approvals of this chat (docs/mcp-chat-grants-plan.md, G2): a slim strip under the
 * header while any is live; tapping it lists them, each with Revoke. The PC enforces them; this
 * only shows the PC's last report and asks it to end them.
 */
export function ChatGrantsStrip({
  session,
  events,
  onChange,
}: {
  session: AgentSessionDto;
  events: readonly AgentEventDto[];
  onChange: () => void;
}) {
  const { c } = useTheme();
  const toast = useToast();
  const now = useMinuteClock();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** Revoked here, until the PC's next report says so too. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const grants = useMemo(
    () => liveChatGrants(events, now).filter((g) => !gone.has(g.id)),
    [events, now, gone],
  );
  const live = !session.endedAt && grants.length > 0;
  useEffect(() => {
    if (live || !open) return;
    const t = setTimeout(() => setOpen(false), 0);
    return () => clearTimeout(t);
  }, [live, open]);
  if (!live) return null;

  async function run(key: string, ids: string[], grantId?: string) {
    setBusy(key);
    try {
      const error = await revoke(session.id, grantId);
      if (error) toast({ title: 'Couldn’t revoke it', body: error, tone: 'danger' });
      else {
        setGone((g) => new Set([...g, ...ids]));
        onChange();
      }
    } catch (err) {
      toast({ title: 'Couldn’t revoke it', body: (err as Error).message, tone: 'danger' });
    } finally {
      setBusy(null);
    }
  }

  const first = grants[0]!;
  const summary =
    grants.length === 1
      ? `${first.name} · ${grantWhat(first)} · ${grantTimeLeft(first, now)}`
      : `${grants.length} approvals · ${grants
          .map((g) => g.name)
          .filter((n, i, a) => a.indexOf(n) === i)
          .join(', ')}`;

  return (
    <>
      <Animated.View entering={enter.fade} exiting={exit.fade}>
        <Press
          accessibilityRole="button"
          accessibilityLabel={`Approved in this chat: ${summary}. Review or revoke`}
          onPress={() => setOpen(true)}
          testID="chat-grants-strip"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            paddingVertical: 5,
            paddingHorizontal: 12,
            backgroundColor: alpha(c.success, 0.12),
          }}
        >
          <ShieldCheck size={13} color={c.success} strokeWidth={2.4} />
          <T variant="captionMedium" numberOfLines={1} style={{ color: c.success, flexShrink: 1 }}>
            Approved in this chat: {summary}
          </T>
        </Press>
      </Animated.View>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Approved in this chat"
        description="The agent can do these without asking again until they end (at most an hour, or when the chat ends). Sending, replying and forwarding always ask."
      >
        <View style={{ gap: 12 }} testID="chat-grants-list">
          {grants.map((g) => (
            <View
              key={g.id}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
              accessibilityLabel={`${g.name}: ${grantWhat(g)}, ${g.used} done, ${grantTimeLeft(g, now)}`}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <T variant="bodyMedium" numberOfLines={1}>
                  {g.name}
                </T>
                <T variant="small" tone="muted" numberOfLines={2}>
                  {grantWhat(g)} · {g.used} done · {grantTimeLeft(g, now)}
                </T>
              </View>
              <Button
                label="Revoke"
                variant="outline"
                size="sm"
                loading={busy === g.id}
                disabled={!!busy}
                onPress={() => void run(g.id, [g.id], g.id)}
              />
            </View>
          ))}
          {grants.length > 1 && (
            <Button
              label="Revoke all"
              variant="destructive"
              full
              loading={busy === 'all'}
              disabled={!!busy}
              onPress={() =>
                void run(
                  'all',
                  grants.map((g) => g.id),
                )
              }
            />
          )}
        </View>
      </Sheet>
    </>
  );
}
