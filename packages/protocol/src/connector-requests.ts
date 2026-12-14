import { z } from 'zod';
import { defineEvent } from './envelope.js';

/**
 * Connecting a connector from inside a chat, asked by the agent (docs/connect-in-chat-plan.md, P2). The agent calls
 * Pocket Agent's `suggest_connector` tool; the PC shows the request in the chat (`agent.connector.requested`), the
 * phone draws it as a connection card, and the user's answer goes back to the PC (`connector.answer`), which
 * finishes the tool call. It is its own request, not a tool approval: connecting gives the PC a connection, it runs
 * nothing.
 */

/** PC agents from this version ask for connectors in a chat (and accept `connector.answer`). */
export const CONNECT_REQUESTS_AGENT_VERSION = '3.12.0';
/** The server feature a PC checks before asking (an older server would refuse the new events). */
export const CONNECT_REQUESTS_FEATURE = 'connector-requests';

/** How long the agent waits for the user to connect (a sign-in in the browser takes a while). */
export const CONNECT_REQUEST_WAIT_MS = 10 * 60_000;

const requestId = z.string().min(1).max(200);

/** The agent asks the user to connect something (named in its own words; the app finds it in Browse). */
export const AgentConnectorRequested = defineEvent(
  'agent.connector.requested',
  z.object({
    requestId,
    /** What to connect, as the agent named it ("Google Calendar", "Notion"). */
    need: z.string().trim().min(1).max(120),
    /** Why, in a short sentence for the card. */
    reason: z.string().trim().max(300).optional(),
    expiresAt: z.iso.datetime({ offset: true }),
  }),
);

export const ConnectorOutcome = z.enum(['connected', 'declined', 'unavailable', 'timeout', 'cancelled']);
export type ConnectorOutcome = z.infer<typeof ConnectorOutcome>;

/** How a request ended (the card shows it; the agent was told). */
export const AgentConnectorResolved = defineEvent(
  'agent.connector.resolved',
  z.object({
    requestId,
    outcome: ConnectorOutcome,
    /** Connected: the connection's handle on the PC. */
    integrationId: z.string().min(1).max(64).optional(),
    /** Connected: its tools could be added to this chat now (false: from the next chat). */
    live: z.boolean().optional(),
    /**
     * Connected: when this chat gets its tools. `now` (live), `next-message` (the chat is reloaded before the next
     * message: Codex, Cursor, Copilot), `next-chat`. Older PCs send only `live`.
     */
    when: z.enum(['now', 'next-message', 'next-chat']).optional(),
  }),
);

/** The user's answer, from the phone to the PC. */
export const ConnectorAnswer = defineEvent(
  'connector.answer',
  z.object({
    requestId,
    outcome: z.enum(['connected', 'declined', 'unavailable']),
    integrationId: z.string().min(1).max(64).optional(),
    /** Unavailable: why, in the app's words (e.g. "Not in Browse", "Can only be added on the PC"). */
    message: z.string().max(300).optional(),
  }),
);

/** The answer the app sends (the API adds the session and relays it to the PC). */
export const ConnectorAnswerRequest = ConnectorAnswer.shape.payload;
export type ConnectorAnswerRequest = z.infer<typeof ConnectorAnswerRequest>;
