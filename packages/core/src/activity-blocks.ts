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

/**
 * Input is already in canonical event order. An event the conversation shows on its own row ends a
 * run of tool calls; one it never shows (a status change, token usage, a thinking-time note) does
 * not, so consecutive calls stay one block. Such an event comes back as a `quiet` segment (it may
 * still be needed, as a permission's answer is) and only marks the block as no longer open; the
 * next call opens it again.
 */
export function splitActivityBlocks<T extends { eventType: string; payload: unknown }>(
  events: readonly T[],
  shown: (event: T) => boolean = () => true,
) {
  type Run = { kind: 'activity'; events: T[]; open: boolean };
  const segments: ({ kind: 'event'; event: T } | { kind: 'quiet'; event: T } | Run)[] = [];
  let run: Run | undefined;
  for (const event of events) {
    if (isActivityToolEvent(event)) {
      if (run) {
        run.events.push(event);
        run.open = true;
      } else {
        run = { kind: 'activity', events: [event], open: true };
        segments.push(run);
      }
    } else if (!shown(event)) {
      if (run) run.open = false;
      segments.push({ kind: 'quiet', event });
    } else {
      if (run) run.open = false;
      run = undefined;
      segments.push({ kind: 'event', event });
    }
  }
  return segments;
}

/**
 * A shell command that ran in the foreground, not sent to the background: Claude Code's SDK still
 * reports a task notification for it (its summary is the command's description), which is no news:
 * shown, it repeated the description under the run and split it in two. A background command says
 * so in its result ("Command running in background with ID: …"); its end is still shown.
 */
export function ranInForeground(tool: { toolName: string; output?: string } | undefined): boolean {
  return (
    !!tool &&
    (tool.toolName === 'Bash' || tool.toolName === 'PowerShell') &&
    !/running in (the )?background/i.test(tool.output ?? '')
  );
}

/**
 * A tool's permission request (and its answer) is part of the run of calls it belongs to, not a row of
 * its own: as a row it split one command into two runs and repeated the command's description between
 * them. It is answered where it is asked (the phone's approval sheet, or the PC); a refusal shows as
 * the call failing. Claude's questions still show as question cards.
 */
export function isToolPermissionRequest(event: { eventType: string; payload: unknown }): boolean {
  if (event.eventType !== 'agent.permission.requested') return false;
  const p = (event.payload ?? {}) as { toolName?: unknown };
  return p.toolName !== 'AskUserQuestion';
}

/**
 * "Thought for 2s", "Subagent X started/finished" and a chat approval's progress ("Gmail · organise:
 * 39 done in this chat (approval ends in 12 min).", also on the strip at the top): notes about the
 * work, never a row of their own. An approval ending still shows.
 */
export const QUIET_NOTE =
  /^(Thought for (\d+m )?\d+s|Subagent \S+ (started|finished)|.+ · .+: \d+ done in this chat(, \d+ more allowed)? \(approval ends in \d+ min\)\.)$/;

/**
 * The connection handle of a Claude bridge tool `mcp__pa_<id>__<tool>` (agent server `pa_<id>`),
 * and the tool's own name; null for any other tool.
 */
export function bridgeToolOf(toolName: string): { connection: string; tool: string } | null {
  const m = /^mcp__pa_(.+?)__(.+)$/.exec(toolName);
  return m ? { connection: m[1]!, tool: m[2]! } : null;
}
