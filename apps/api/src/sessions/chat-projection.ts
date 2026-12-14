import { createHash } from 'node:crypto';
import {
  cleanPrompt,
  EDIT_TOOLS,
  executionIndicator,
  isToolPermissionRequest,
  ranInForeground,
  parseEmailDraft,
  QUIET_NOTE,
  separateUncorrelatedToolResult,
  SHELL_TOOLS,
  splitActivityBlocks,
  summarizeActivityBlock,
} from '@pocket-agent/core';
import { AttachmentRefs } from '@pocket-agent/protocol';
import type { AgentEvent, Prisma } from '../generated/prisma/client.js';

type SourceEvent = Pick<AgentEvent, 'id' | 'eventType' | 'payload' | 'createdAt'>;
type Message = Prisma.ChatMessageCreateManyInput & { createdAt: Date };
type Turn = Prisma.ChatTurnCreateManyInput;
type TurnEvent = Prisma.ChatTurnEventCreateManyInput;
type ActiveTurn = { row: Turn; replies: Message[]; hasActivity: boolean };
type Tool = { turn: ActiveTurn; failed: boolean };

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const closeStatus = new Map([
  ['WaitingForInput', 'Completed'],
  ['Completed', 'Completed'],
  ['Failed', 'Failed'],
  ['Stopped', 'Stopped'],
  ['Disconnected', 'Disconnected'],
]);

function payloadOf(event: SourceEvent): Prisma.JsonObject {
  const payload = event.payload;
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
}

function canonicalTimeline(
  sessionId: string,
  ordered: SourceEvent[],
  messages: Message[],
  links: TurnEvent[],
) {
  const messageIds = new Set(messages.map((message) => message.id));
  const linked = new Set(links.map((link) => link.eventId));
  const visible = new Set([
    'agent.session.started',
    'agent.session.ended',
    'agent.permission.requested',
    'agent.permission.resolved',
    'agent.tool.started',
    'agent.tool.completed',
    'agent.tool.failed',
    'agent.error',
    // A Connect card, and its answer (the app folds the answer into the card).
    'agent.connector.requested',
    'agent.connector.resolved',
  ]);
  // What the chat draws as a row of its own (mirrors buildChat). Anything else must not split a run
  // of tool calls: a status change between two commands would show them as two "Ran 1 command" rows.
  let started = false;
  let ended = false;
  const asks = new Set<string>();
  const requests = new Set<string>();
  // Each tool call's name and result, for its task notification (a foreground command's is no news).
  const toolsById = new Map<string, { toolName: string; output?: string }>();
  for (const event of ordered) {
    if (!event.eventType.startsWith('agent.tool.')) continue;
    const p = payloadOf(event);
    const id = str(p['toolUseId']);
    if (!id) continue;
    const known = toolsById.get(id);
    toolsById.set(id, {
      toolName: str(p['toolName']) || known?.toolName || '',
      output: str(p['output']) || known?.output || '',
    });
  }
  const shown = (event: SourceEvent): boolean => {
    if (messageIds.has(event.id)) return true;
    const payload = payloadOf(event);
    const text = str(payload['text']);
    switch (event.eventType) {
      case 'agent.session.started': {
        const show = !started || ended;
        started = true;
        ended = false;
        return show;
      }
      case 'agent.session.ended':
        ended = true;
        return true;
      case 'agent.permission.requested': {
        const request = str(payload['requestId']);
        // Claude's question shows as the question card (its tool call), never as a permission; a
        // tool's permission is part of its run (no row, nothing to annotate).
        if (str(payload['toolName']) === 'AskUserQuestion' || isToolPermissionRequest(event)) {
          asks.add(request);
          return false;
        }
        requests.add(request);
        return true;
      }
      case 'agent.permission.resolved': {
        const request = str(payload['requestId']);
        // A request in the chat already shows its answer (this event still goes to the app for it).
        return !asks.has(request) && !requests.has(request);
      }
      case 'agent.output':
        return payload['role'] === 'system' && !!text && !QUIET_NOTE.test(text);
      case 'agent.worker.updated':
        return (
          ['done', 'failed', 'stopped'].includes(str(payload['status'])) &&
          !ranInForeground(toolsById.get(str(payload['toolUseId'])))
        );
      default:
        return visible.has(event.eventType);
    }
  };
  return splitActivityBlocks(ordered, shown).flatMap((segment): Prisma.ChatTimelineEntryCreateManyInput[] => {
    if (segment.kind === 'quiet') {
      // Not a row, but a request's answer: the app reads it to show "Allowed" on the request.
      const { id, createdAt, eventType } = segment.event;
      return eventType === 'agent.permission.resolved' &&
        !asks.has(str(payloadOf(segment.event)['requestId']))
        ? [{ id, sessionId, createdAt, kind: 'event' }]
        : [];
    }
    if (segment.kind === 'event') {
      const { id, createdAt } = segment.event;
      return [{ id, sessionId, createdAt, kind: messageIds.has(id) ? 'message' : 'event' }];
    }
    const first = segment.events[0]!;
    const events = segment.events.map((event) =>
      separateUncorrelatedToolResult(
        {
          id: event.id,
          eventType: event.eventType,
          createdAt: event.createdAt.toISOString(),
          sessionId,
          payload: payloadOf(event),
        },
        linked.has(event.id),
      ),
    );
    const activity = summarizeActivityBlock(events, segment.open);
    const { title, state, failed, errorPreview, links, actionLink, result, connectors, description } =
      activity;
    const indicator = executionIndicator(activity);
    const version = createHash('sha256')
      .update(events.map((event) => `${event.id}:${event.payload['toolUseId'] ?? ''}`).join('\n'))
      .digest('hex');
    return [
      {
        id: first.id,
        sessionId,
        createdAt: first.createdAt,
        kind: 'activity',
        eventIds: events.map((event) => event.id),
        summary: {
          title,
          state,
          failed,
          version,
          connectors: connectors ?? [],
          ...(errorPreview ? { errorPreview } : {}),
          ...(links?.length ? { links } : {}),
          ...(actionLink ? { actionLink } : {}),
          ...(result ? { result } : {}),
          ...(description ? { description } : {}),
          ...(indicator ? { indicator } : {}),
        },
      },
    ];
  });
}

/** Rebuild from stored evidence only. The database event ID breaks timestamp ties and supplies row IDs. */
export function projectChat(sessionId: string, events: readonly SourceEvent[]) {
  const ordered = [...events].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const turns: ActiveTurn[] = [];
  const messages: Message[] = [];
  const links: TurnEvent[] = [];
  const tools = new Map<string, Map<string, Tool>>();
  const permissions = new Map<string, Set<ActiveTurn>>();
  let active: ActiveTurn | undefined;
  let lastPrompt: { message: Message; turn: ActiveTurn } | undefined;

  const start = (event: SourceEvent): ActiveTurn => {
    const turn: ActiveTurn = {
      row: {
        id: event.id,
        sessionId,
        startedAt: event.createdAt,
        endedAt: null,
        status: 'Running',
        toolCount: 0,
        readCount: 0,
        writeCount: 0,
        commandCount: 0,
        failedCount: 0,
      },
      replies: [],
      hasActivity: false,
    };
    turns.push(turn);
    return turn;
  };
  const close = (event: SourceEvent, status: string) => {
    if (!active) return;
    active.row.endedAt = event.createdAt;
    active.row.status = status;
    active = undefined;
  };
  const link = (event: SourceEvent, turn: ActiveTurn | undefined) => {
    if (turn) links.push({ eventId: event.id, turnId: turn.row.id, createdAt: event.createdAt });
  };

  for (const event of ordered) {
    const payload = payloadOf(event);
    switch (event.eventType) {
      case 'agent.output': {
        const text = str(payload['text']);
        if (payload['role'] === 'user') {
          const checked = AttachmentRefs.safeParse(payload['attachments']);
          const attachments = checked.success ? checked.data : [];
          const cleaned = cleanPrompt(text);
          if (cleaned === null || (!cleaned && !attachments.length)) break;
          if (
            !cleaned &&
            lastPrompt &&
            event.createdAt.getTime() - lastPrompt.message.createdAt.getTime() < 600_000
          ) {
            const previous = lastPrompt.message.attachments;
            lastPrompt.message.attachments = [...(Array.isArray(previous) ? previous : []), ...attachments];
            link(event, lastPrompt.turn);
            break;
          }
          close(event, 'Completed');
          active = start(event);
          const message: Message = {
            id: event.id,
            sessionId,
            turnId: active.row.id,
            role: 'user',
            text: cleaned,
            createdAt: event.createdAt,
            ...(attachments.length ? { attachments } : {}),
          };
          messages.push(message);
          lastPrompt = { message, turn: active };
          link(event, active);
        } else if (payload['role'] === 'assistant' && text.trim()) {
          const message: Message = {
            id: event.id,
            sessionId,
            turnId: active?.row.id ?? null,
            role: 'assistant',
            text,
            createdAt: event.createdAt,
            isProgress: false,
          };
          messages.push(message);
          active?.replies.push(message);
          link(event, active);
        } else if (text) {
          if (active && /^Thought for (\d+m )?\d+s$/.test(text)) active.hasActivity = true;
          link(event, active);
        }
        break;
      }
      case 'agent.session.updated': {
        const status = str(payload['status']);
        if (status === 'Running' && !active) active = start(event);
        link(event, active);
        const ended = closeStatus.get(status);
        if (ended) close(event, ended);
        break;
      }
      case 'agent.session.ended':
        link(event, active);
        close(event, 'Stopped');
        break;
      case 'agent.tool.started': {
        if (!active) break;
        const toolId = str(payload['toolUseId']) || event.id;
        const owners = tools.get(toolId) ?? new Map<string, Tool>();
        if (!owners.has(active.row.id)) {
          owners.set(active.row.id, { turn: active, failed: false });
          tools.set(toolId, owners);
          const name = str(payload['toolName']);
          active.hasActivity = true;
          active.row.toolCount++;
          if (/^(read|read[_ ]?file)$/i.test(name)) active.row.readCount++;
          if (EDIT_TOOLS.has(name)) active.row.writeCount++;
          if (SHELL_TOOLS.has(name) || /^(exec_command|run_command)$/i.test(name)) active.row.commandCount++;
        }
        link(event, active);
        break;
      }
      case 'agent.permission.requested': {
        if (!active) break;
        const request = str(payload['requestId']);
        const owners = permissions.get(request) ?? new Set<ActiveTurn>();
        owners.add(active);
        permissions.set(request, owners);
        active.hasActivity = true;
        link(event, active);
        break;
      }
      case 'agent.error':
        if (active) active.row.failedCount++;
        link(event, active);
        break;
      case 'agent.turn.usage':
        link(event, active);
        break;
    }
  }

  // Results can arrive before their start or after another turn begins. Only a unique start is evidence of ownership.
  for (const event of ordered) {
    if (event.eventType === 'agent.tool.completed' || event.eventType === 'agent.tool.failed') {
      const owners = tools.get(str(payloadOf(event)['toolUseId']));
      const tool = owners?.size === 1 ? owners.values().next().value : undefined;
      if (!tool) continue;
      link(event, tool.turn);
      if (event.eventType === 'agent.tool.failed' && !tool.failed) {
        tool.failed = true;
        tool.turn.row.failedCount++;
      }
    } else if (event.eventType === 'agent.permission.resolved') {
      const owners = permissions.get(str(payloadOf(event)['requestId']));
      if (owners?.size === 1) link(event, owners.values().next().value);
    }
  }

  for (const { row, replies, hasActivity } of turns) {
    if (row.status === 'Completed' && row.failedCount) row.status = 'Failed';
    if (hasActivity) {
      for (const reply of replies.slice(0, -1)) reply.isProgress = !parseEmailDraft(reply.text);
    }
  }
  const versions = new Map(turns.map(({ row }) => [row.id, createHash('sha256')]));
  for (const link of links) versions.get(link.turnId)?.update(link.eventId);
  for (const { row } of turns) row.detailVersion = versions.get(row.id)?.digest('hex');
  return {
    messages,
    turns: turns.map(({ row }) => row),
    links,
    timeline: canonicalTimeline(sessionId, ordered, messages, links),
  };
}
