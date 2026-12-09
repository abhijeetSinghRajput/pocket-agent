import { z } from 'zod';
import { AttachmentRef } from './attachments.js';
import { AgentEventDto } from './sessions.js';

const at = z.iso.datetime({ offset: true });
export const ChatHistoryMessage = z.object({
  id: z.uuid(),
  at,
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  attachments: z.array(AttachmentRef).optional(),
  tokens: z
    .object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() })
    .optional(),
});
export const ChatHistoryTurn = z.object({
  id: z.uuid(),
  at,
  version: z.string(),
  state: z.enum(['running', 'completed', 'failed']),
  toolCount: z.number().int(),
  readCount: z.number().int(),
  writeCount: z.number().int(),
  commandCount: z.number().int(),
  failedCount: z.number().int(),
  errorPreview: z.string().optional(),
  indicator: z
    .object({
      phase: z.enum(['thinking', 'searching', 'writing', 'running', 'asking']),
      label: z.string(),
    })
    .optional(),
});
export const ChatActivitySummary = ChatHistoryTurn.pick({
  state: true,
  version: true,
  errorPreview: true,
  indicator: true,
}).extend({ title: z.string(), failed: z.number().int() });
const ChatTimelineEntry = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), id: z.uuid() }),
  z.object({ kind: z.literal('event'), id: z.uuid(), event: AgentEventDto }),
  z.object({ kind: z.literal('activity'), id: z.uuid(), at, summary: ChatActivitySummary }),
]);
export const ChatHistoryPage = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['disabled', 'preparing']) }),
  z.object({ status: z.literal('unchanged'), context: z.array(AgentEventDto) }),
  z.object({
    status: z.literal('ready'),
    revision: z.string(),
    messages: z.array(ChatHistoryMessage),
    turns: z.array(ChatHistoryTurn),
    timeline: z.array(ChatTimelineEntry).optional(),
    context: z.array(AgentEventDto),
    notices: z.array(AgentEventDto).optional(),
    nextCursor: z.string().nullable(),
    oldestCursor: z.string().nullable(),
  }),
]);
export type ChatHistoryPage = z.infer<typeof ChatHistoryPage>;
export const ChatActivityDetail = z.object({
  events: z.array(AgentEventDto),
  progressIds: z.array(z.uuid()),
});
export type ChatActivityDetail = z.infer<typeof ChatActivityDetail>;
