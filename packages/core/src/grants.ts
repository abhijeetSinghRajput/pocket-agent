import { ChatGrantView, type AgentEventDto } from '@pocket-agent/protocol';

/**
 * MCP chat approvals as the phone and web show them (docs/mcp-chat-grants-plan.md, G2): the chat's
 * newest `agent.grants.updated` (always the complete list), minus anything already expired. The PC
 * enforces the approvals; this is display only.
 */
export function liveChatGrants(events: readonly AgentEventDto[], now = Date.now()): ChatGrantView[] {
  let latest: AgentEventDto | undefined;
  let ended: AgentEventDto | undefined;
  for (const e of events) {
    if (e.eventType === 'agent.grants.updated' && (!latest || e.createdAt >= latest.createdAt)) latest = e;
    if (e.eventType === 'agent.session.ended' && (!ended || e.createdAt >= ended.createdAt)) ended = e;
  }
  if (!latest) return [];
  // The chat ended after the list: its approvals ended with it.
  if (ended && ended.createdAt >= latest.createdAt) return [];
  const list = ChatGrantView.array().safeParse(latest.payload['grants']);
  if (!list.success) return [];
  return list.data.filter((g) => Date.parse(g.expiresAt) > now);
}

/** What a chat approval lets the agent do, in a few words ("Organising: labels, archive"). */
export function grantWhat(g: Pick<ChatGrantView, 'group' | 'remaining'>): string {
  switch (g.group) {
    case 'read':
      return 'Reading';
    case 'organise':
      return 'Organising: labels, archive';
    case 'drafts':
      return 'Writing drafts';
    case 'trash':
      return `Trash and spam: ${g.remaining ?? 0} left`;
    default:
      return g.group.replace(/^tool:/, '').replace(/[_-]+/g, ' ');
  }
}

/** "42 min left" (at least 1 while it lasts). */
export function grantTimeLeft(g: Pick<ChatGrantView, 'expiresAt'>, now = Date.now()): string {
  const min = Math.max(1, Math.ceil((Date.parse(g.expiresAt) - now) / 60_000));
  return `${min} min left`;
}
