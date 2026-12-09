import type { ChatActivityDetail, ChatHistoryPage, CommandDto } from '@pocket-agent/protocol';
import { buildChat, reconcileChatCommands, type ChatItem, type ExecutionActivity } from './chat.js';

export type ProjectedHistory = Extract<ChatHistoryPage, { status: 'ready' }>;
const isUser = (item: ChatItem): item is Extract<ChatItem, { kind: 'user' }> => item.kind === 'user';
const byTime = (a: ChatItem, b: ChatItem) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key);

export function projectedChatItems(
  sessionId: string,
  page: ProjectedHistory,
  commands: CommandDto[],
): ChatItem[] {
  const messages = page.messages.map(({ role, id, at, text, attachments, tokens }): ChatItem =>
    role === 'user'
      ? { kind: 'user', key: id, at, text, attachments }
      : { kind: 'assistant', key: id, at, text, tokens },
  );
  const commandItems = reconcileChatCommands(messages.filter(isUser).sort(byTime), commands);
  if (page.timeline) {
    const messageById = new Map(page.messages.map((row, index) => [row.id, messages[index]!]));
    const boundaryEvents = page.timeline.flatMap((entry) => (entry.kind === 'event' ? [entry.event] : []));
    const eventById = new Map(buildChat(boundaryEvents).map((row) => [row.key, row]));
    // A request shown on this page already carries its answer ("Allowed" in green): no second pill for it.
    const shownRequests = new Set(
      boundaryEvents
        .filter((e) => e.eventType === 'agent.permission.requested')
        .map((e) => e.payload['requestId'])
        .filter((id): id is string => typeof id === 'string' && !!id),
    );
    const ordered = page.timeline.flatMap((entry): ChatItem[] => {
      if (entry.kind === 'activity')
        return [
          {
            kind: 'activity',
            key: `activity-${entry.id}`,
            at: entry.at,
            ...entry.summary,
            steps: [],
            detail: { sessionId, turnId: entry.id, version: entry.summary.version, block: true },
          },
        ];
      if (entry.kind === 'event' && entry.event.eventType === 'agent.permission.resolved')
        return shownRequests.has(entry.event.payload['requestId'] as string) ? [] : buildChat([entry.event]);
      const item = (entry.kind === 'message' ? messageById : eventById).get(entry.id);
      return item && item.kind !== 'tool' && item.kind !== 'summary' ? [item] : [];
    });
    // Local commands have no canonical position until they are echoed. Insert them without reordering the server rows.
    for (const item of commandItems.sort(byTime)) {
      const before = ordered.findIndex((row) => row.at > item.at);
      if (before === -1) ordered.push(item);
      else ordered.splice(before, 0, item);
    }
    return ordered;
  }
  const turns = page.turns.map((turn): ExecutionActivity => {
    const other = turn.toolCount - turn.readCount - turn.writeCount - turn.commandCount;
    const title =
      [
        turn.readCount ? `Read ${turn.readCount} ${turn.readCount === 1 ? 'file' : 'files'}` : '',
        turn.commandCount
          ? `Ran ${turn.commandCount} ${turn.commandCount === 1 ? 'command' : 'commands'}`
          : '',
        turn.writeCount ? `Edited ${turn.writeCount} ${turn.writeCount === 1 ? 'file' : 'files'}` : '',
        other > 0 ? `${other} ${other === 1 ? 'tool call' : 'tool calls'}` : '',
      ]
        .filter(Boolean)
        .join(' · ') || 'Execution activity';
    return {
      kind: 'activity',
      key: `activity-${turn.id}`,
      at: turn.at,
      title,
      state: turn.state,
      failed: turn.failedCount,
      errorPreview: turn.errorPreview,
      indicator: turn.indicator,
      steps: [],
      detail: { sessionId, turnId: turn.id, version: turn.version },
    };
  });
  return [...messages, ...turns, ...commandItems, ...buildChat(page.notices ?? [])].sort(byTime);
}

export function projectedActivitySteps(detail: ChatActivityDetail): ExecutionActivity['steps'] {
  const progress = new Set(detail.progressIds);
  return buildChat(detail.events).filter(
    (item): item is ExecutionActivity['steps'][number] =>
      item.kind === 'tool' ||
      item.kind === 'permission' ||
      item.kind === 'question' ||
      item.kind === 'thought' ||
      (item.kind === 'notice' && !item.text.startsWith('Session ')) ||
      (item.kind === 'assistant' && progress.has(item.key)),
  );
}

export function activityDetailPath(target: NonNullable<ExecutionActivity['detail']>): string {
  return target.block
    ? `/sessions/${target.sessionId}/activities/${target.turnId}?${new URLSearchParams({ version: target.version })}`
    : `/sessions/${target.sessionId}/turns/${target.turnId}/activity`;
}

const merge = <T extends { id: string }>(current: T[], page: T[]) => [
  ...new Map([...current, ...page].map((row) => [row.id, row])).values(),
];

export function appendProjectedPage(current: ProjectedHistory, older: ProjectedHistory): ProjectedHistory {
  return {
    ...current,
    messages: merge(current.messages, older.messages),
    turns: merge(current.turns, older.turns),
    ...(current.timeline && older.timeline ? { timeline: merge(older.timeline, current.timeline) } : {}),
    notices: merge(current.notices ?? [], older.notices ?? []),
    nextCursor: older.nextCursor,
    oldestCursor: older.oldestCursor ?? current.oldestCursor,
  };
}

/** Re-read only the loaded message range when its projection revision changes. */
export async function refreshProjectedHistory(
  request: (query: URLSearchParams) => Promise<ChatHistoryPage>,
  current?: ChatHistoryPage,
): Promise<ChatHistoryPage> {
  const previous = current?.status === 'ready' ? current : undefined;
  const query = new URLSearchParams();
  if (previous) {
    query.set('since', previous.revision);
    if (previous.nextCursor && previous.oldestCursor) query.set('from', previous.oldestCursor);
  }
  let page = await request(query);
  if (page.status === 'unchanged' && previous) return { ...previous, context: page.context };
  if (page.status !== 'ready' || !previous) return page;
  while (page.nextCursor) {
    query.set('before', page.nextCursor);
    const older = await request(query);
    if (older.status !== 'ready' || older.revision !== page.revision) return previous;
    page = appendProjectedPage(page, older);
  }
  return { ...page, nextCursor: previous.nextCursor ? page.oldestCursor : null };
}
