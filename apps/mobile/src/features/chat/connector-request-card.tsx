import type { ChatItem } from '@pocket-agent/core';
import type { DirectoryEntry } from '@pocket-agent/protocol';
import { CircleCheck, CircleSlash, Plug } from 'lucide-react-native';
import { useRef, useState } from 'react';
import { View } from 'react-native';
import { z } from 'zod';
import { useChatPlace } from '@/features/chat/chat-place';
import { ConnectPrompt } from '@/features/integrations/connect-prompt';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { apiRequest } from '@/lib/api';
import { clearConnectIntent, connectIntentKey, type ConnectTarget } from '@/lib/connect-intents';
import { useConnectorDirectory } from '@/lib/connector-directory';
import { useTheme } from '@/lib/theme';
import { Button, Card, T, buzz } from '@/ui/core';
import { Notice, Skeleton } from '@/ui/feedback';

type Item = Extract<ChatItem, { kind: 'connector' }>;
const Accepted = z.object({ ok: z.boolean() });
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * The Browse entry the agent meant: the same name, or one name containing the other ("Google Calendar" /
 * "Calendar"). Never a loose search hit: a wrong service is worse than none.
 */
export function matchEntry(need: string, entries: readonly DirectoryEntry[]): DirectoryEntry | null {
  const n = norm(need);
  if (!n) return null;
  const exact = entries.find((e) => norm(e.title) === n);
  if (exact) return exact;
  const close = entries.filter((e) => {
    const t = norm(e.title);
    return t.length >= 3 && (t.includes(n) || n.includes(t));
  });
  return close.find((e) => e.source === 'verified') ?? close[0] ?? null;
}

/** Words that aren't part of a service's name ("another GitHub account" → "GitHub"). */
const FILLER =
  /\b(?:another|other|second|new|my|the|a|an|account|accounts|connect|connection|connector|mcp|server|service|app|integration|login)\b/gi;

/** The service's name in what the agent asked for; the whole text when nothing is left. */
export function serviceName(need: string): string {
  const s = need.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  return s || need;
}

/** How the phone connects an entry; null when it can't (on the PC only). */
function targetOf(e: DirectoryEntry): ConnectTarget | null {
  if (e.access === 'pc_only') return null;
  if (e.source === 'verified' && e.template) return { kind: 'template', template: e.template };
  if (e.remote) return { kind: 'listing', id: e.id, title: e.title, url: e.remote.url };
  return null;
}

/**
 * The agent asked to connect a service (`suggest_connector`): a Connect card in the chat (connect-in-chat P2). The
 * service is found in Browse by the name the agent gave; connecting is P1's flow (same chat, back at this card).
 * The answer goes to the PC, which tells the agent; the card then shows how it ended.
 */
export function ConnectorRequestRow({ item }: { item: Item }) {
  const place = useChatPlace();
  if (!place) return null;
  return <ConnectorRequestCard item={item} chatId={place.chatId} deviceId={place.deviceId} />;
}

function ConnectorRequestCard({ item, chatId, deviceId }: { item: Item; chatId: string; deviceId: string }) {
  const { c } = useTheme();
  // When the card was drawn: a request past its time is shown as ended (the PC reports it too, a moment later).
  const [now] = useState(() => Date.now());
  const expired = item.outcome === null && Date.parse(item.expiresAt) < now;
  const open = item.outcome === null && !expired;
  // Searched by the service's name: agents sometimes send a phrase ("another GitHub account").
  const name = serviceName(item.need);
  const directory = useConnectorDirectory(deviceId, open ? name : '', null);
  const entries = directory.data?.pages.flatMap((p) => p.items) ?? [];
  // The full name first ("App Store Connect" is a name), then without the filler words.
  const entry = open ? (matchEntry(item.need, entries) ?? matchEntry(name, entries)) : null;
  const target = entry ? targetOf(entry) : null;
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answered = useRef(false);
  const place = `connector:${item.requestId}`;

  const answer = async (body: {
    outcome: 'connected' | 'declined' | 'unavailable';
    integrationId?: string;
    message?: string;
  }) => {
    if (answered.current) return;
    answered.current = true;
    setError(null);
    try {
      await apiRequest(
        `/sessions/${chatId}/connector-requests/${encodeURIComponent(item.requestId)}`,
        Accepted,
        {
          method: 'POST',
          body,
        },
      );
      setSent(body.outcome);
      clearConnectIntent(connectIntentKey(chatId, place));
      buzz(true);
    } catch (err) {
      answered.current = false;
      setError((err as Error).message);
      buzz(false);
    }
  };

  // Answered (or the agent stopped waiting): how it ended.
  if (!open || sent) {
    const outcome = sent ?? item.outcome ?? 'timeout';
    const [Icon, tone, text] =
      outcome === 'connected'
        ? [
            CircleCheck,
            c.success,
            item.outcome !== 'connected'
              ? `${item.need} connected.`
              : item.when === 'next-message'
                ? `${item.need} connected. Its tools come with your next message.`
                : item.when === 'next-chat' || (!item.when && item.live === false)
                  ? `${item.need} connected. Its tools come with the next chat.`
                  : `${item.need} connected.`,
          ]
        : outcome === 'declined'
          ? [CircleSlash, c.mutedForeground, `Not connected: ${item.need}.`]
          : outcome === 'unavailable'
            ? [CircleSlash, c.mutedForeground, `${item.need} can’t be connected from the app.`]
            : [CircleSlash, c.mutedForeground, `The agent stopped waiting for ${item.need}.`];
    return (
      <View
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 }}
        testID="connector-request-done"
      >
        {/* The service's own mark first (the plug when it has none), how it ended last. */}
        <ConnectorIcon
          integration={{}}
          alias={name}
          size={20}
          fallback={<Plug size={16} color={c.mutedForeground} />}
        />
        <T variant="small" tone="muted" style={{ flex: 1 }}>
          {text}
        </T>
        <Icon size={16} color={tone} />
      </View>
    );
  }

  if (directory.isPending) return <Skeleton height={150} />;

  // Not in Browse, or only for the PC: the agent is told so, in one tap.
  if (!entry || !target) {
    const why = entry ? 'It can only be added on the PC.' : 'It isn’t in Browse.';
    return (
      <Card style={{ padding: 16, gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {/* Not in Browse, but most services have a known mark (by name); the plug only when none is found. */}
          <ConnectorIcon
            integration={{}}
            alias={item.need}
            size={32}
            fallback={<Plug size={20} color={c.mutedForeground} />}
          />
          <T variant="smallMedium" style={{ flex: 1 }}>
            The agent asks to connect {item.need}
          </T>
        </View>
        <T variant="small" tone="muted">
          {why}
        </T>
        {error && <Notice>{error}</Notice>}
        <Button
          label="Tell the agent"
          variant="secondary"
          onPress={() => void answer({ outcome: 'unavailable', message: why })}
        />
      </Card>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      <ConnectPrompt
        chatId={chatId}
        deviceId={deviceId}
        place={place}
        focusKey={item.key}
        target={target}
        title={entry.title}
        description={item.reason ?? entry.description}
        onConnected={(connection) => void answer({ outcome: 'connected', integrationId: connection.id })}
        onNotNow={() => void answer({ outcome: 'declined' })}
      />
      {error && <Notice>{error}</Notice>}
    </View>
  );
}
