/** Session events that represent execution. Questions stay in the conversation. */
export function isActivityToolEvent(event: { eventType: string; payload: unknown }): boolean {
  if (
    event.eventType !== 'agent.tool.started' &&
    event.eventType !== 'agent.tool.completed' &&
    event.eventType !== 'agent.tool.failed'
  )
    return false;
  const payload = event.payload;
  return !(
    payload &&
    typeof payload === 'object' &&
    'toolName' in payload &&
    payload.toolName === 'AskUserQuestion'
  );
}

/** An uncorrelated result has a chronological slot of its own, even if a start reused its tool ID. */
export function separateUncorrelatedToolResult<
  T extends { id: string; eventType: string; payload: Record<string, unknown> },
>(event: T, hasOwner: boolean): T {
  return !hasOwner && (event.eventType === 'agent.tool.completed' || event.eventType === 'agent.tool.failed')
    ? { ...event, payload: { ...event.payload, toolUseId: event.id } }
    : event;
}

/** Input is already in canonical event order. Every non-tool event is a boundary. */
export function splitActivityBlocks<T extends { eventType: string; payload: unknown }>(events: readonly T[]) {
  const segments: ({ kind: 'event'; event: T } | { kind: 'activity'; events: T[]; open: boolean })[] = [];
  for (const event of events) {
    const previous = segments.at(-1);
    if (isActivityToolEvent(event)) {
      if (previous?.kind === 'activity') previous.events.push(event);
      else segments.push({ kind: 'activity', events: [event], open: true });
    } else {
      if (previous?.kind === 'activity') previous.open = false;
      segments.push({ kind: 'event', event });
    }
  }
  return segments;
}
