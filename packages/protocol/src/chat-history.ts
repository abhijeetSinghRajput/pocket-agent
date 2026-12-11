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
}).extend({
  title: z.string(),
  failed: z.number().int(),
  /** Links the run's output printed, shown under its folded row. */
  links: z.array(z.string().max(2048)).max(3).optional(),
  /** The one link the run's output asked the person to open ("Login at: …"). */
  actionLink: z.string().max(2048).optional(),
  /** How the run ended in one line ("Published pkg@1.2.0"), shown under its folded row. */
  result: z.string().max(200).optional(),
  /** Connection handles (`pa_<id>`) whose tools ran in the run: the row shows their icons. */
  connectors: z.array(z.string().max(80)).max(8).optional(),
  /** The agent's words for its latest step ("Run the tests"), shown instead of "Ran 2 commands". */
  description: z.string().max(200).optional(),
});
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
