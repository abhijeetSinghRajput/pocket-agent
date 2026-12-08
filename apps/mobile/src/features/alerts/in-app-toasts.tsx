import { agentName } from '@pocket-agent/core';
import { NotificationPage, ProviderId } from '@pocket-agent/protocol';
import { usePathname, useRouter } from 'expo-router';
import { useEffect, useEffectEvent } from 'react';
import { AgentLogo, agentBackdrop } from '@/features/sessions/badges';
import { apiRequest } from '@/lib/api';
import { markRead } from '@/lib/data';
import { foreground, useLiveEvents } from '@/lib/live';
import { chatIdOfLink, routeForLink } from '@/lib/links';
import { onForegroundPush, type ForegroundPush } from '@/lib/push';
import { useTheme } from '@/lib/theme';
import { useToast } from '@/ui/toast';

/** The path of this app's screen that a notification link opens (`/chat/<id>`, `/approvals`, …). */
function pathForLink(link: string): string {
  const href = routeForLink(link);
  if (typeof href === 'string') return href;
  const { pathname, params } = href as { pathname: string; params?: Record<string, string> };
  return pathname.replace(/\[(\w+)\]/g, (_, k: string) => params?.[k] ?? '');
}

interface Shown extends Omit<ForegroundPush, 'notificationId'> {
  id: string;
}

/**
 * While the app is open, a notification shows as a toast here, never as the phone's own
 * notification (that is for when the app is in the background or closed). It comes from the live
 * updates or from the push itself, whichever is first (one toast per notification). Nothing is
 * shown for the screen you are on (the chat that finished: it's in front of you), and nothing for a
 * permission request or question (the app shows those in its own sheet).
 */
export function InAppToasts() {
  const toast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const { dark } = useTheme();

  const show = (n: Shown) => {
    if (n.decision || (n.link && pathForLink(n.link) === pathname)) return;
    const chat = chatIdOfLink(n.link);
    // Older servers put the agent's name in the completion title or the failure body.
    const provider =
      n.provider ??
      (chat
        ? ProviderId.options.find(
            (p) =>
              n.title === `${agentName(p)} is done` ||
              n.body.startsWith(`${agentName(p)} stopped with an error`),
          )
        : undefined);
    const project = chat ? n.subtitle : null;
    toast({
      key: n.id,
      title: project ?? n.title,
      body: project && n.title === 'New chat started' ? `${n.title}. ${n.body}` : n.body,
      subtitle: project ? null : n.subtitle,
      icon: provider ? <AgentLogo provider={provider} size={20} /> : undefined,
      iconBackground: provider ? agentBackdrop(provider, dark) : undefined,
      onPress: () => {
        void markRead({ ids: [n.id] }).catch(() => undefined);
        if (n.link) router.push(routeForLink(n.link));
      },
    });
  };

  // The push, while the app is open (it arrives even when live updates are down).
  const onPush = useEffectEvent((p: ForegroundPush) => {
    if (p.notificationId) show({ ...p, id: p.notificationId });
  });
  useEffect(() => onForegroundPush(onPush), []);

  // Live updates: the notification as stored (unread, and what it links to).
  useLiveEvents((e) => {
    if (e.eventType !== 'notification.created' || !foreground()) return;
    const id = e.payload.notificationId;
    void apiRequest('/notifications?limit=10', NotificationPage)
      .then(({ notifications }) => {
        const n = notifications.find((x) => x.id === id);
        if (!n || n.readAt) return;
        show({
          id: n.id,
          title: n.title,
          body: n.body,
          subtitle: n.subtitle,
          provider: n.provider,
          link: n.link ?? null,
          decision: n.category === 'permission_required',
        });
      })
      .catch(() => undefined);
  });

  return null;
}
