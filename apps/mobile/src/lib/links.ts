import type { Href } from 'expo-router';

/** The chat a notification's link points to, if it is one. */
export function chatIdOfLink(link: string | null | undefined): string | null {
  return (link && /^\/agents\/([^/?#]+)/.exec(link)?.[1]) || null;
}

/**
 * Notifications and approvals carry the web app's paths (`/agents/<id>`, `/approvals`, …). This
 * maps one to the screen of this app that shows the same thing.
 */
export function routeForLink(link: string | null | undefined): Href {
  if (!link) return '/';
  const chat = chatIdOfLink(link);
  if (chat) return { pathname: '/chat/[id]', params: { id: chat } };
  // Requests waiting for a decision are on the Agents tab (under "Needs you").
  if (link.startsWith('/approvals')) return '/agents';
  if (link.startsWith('/notifications')) return '/alerts';
  // Workflows: a run approval, a run, a workflow, or the list.
  const ask = /^\/workflows\/asks\/([0-9a-f-]{36})/.exec(link)?.[1];
  if (ask) return { pathname: '/workflows/asks/[askId]', params: { askId: ask } };
  if (link.startsWith('/workflows/asks')) return '/workflows/asks';
  const run = /^\/workflows\/([0-9a-f-]{36})\/runs\/([0-9a-f-]{36})/.exec(link);
  if (run) return { pathname: '/workflows/[id]/runs/[runId]', params: { id: run[1]!, runId: run[2]! } };
  const workflow = /^\/workflows\/([0-9a-f-]{36})/.exec(link)?.[1];
  if (workflow) return { pathname: '/workflows/[id]', params: { id: workflow } };
  if (link.startsWith('/workflows')) return '/workflows';
  const pc = /^\/devices\/([0-9a-f-]{36})\/integrations\b/.exec(link)?.[1];
  if (pc) return { pathname: '/devices/[id]/integrations', params: { id: pc } };
  if (link.startsWith('/devices')) return '/devices';
  if (link.startsWith('/profile') || link.startsWith('/settings')) return '/profile';
  return '/';
}

/** The web path the server uses for a chat (what notifications of that chat link to). */
export const chatLink = (sessionId: string) => `/agents/${sessionId}`;
