import { acceptedContent, createMcpHandler, inputRequired, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

/**
 * An MCP server for the gateway tests that behaves like Google's Gmail MCP server where it
 * matters: it speaks 2026-07-28 (and 2025 as a fallback), and asks for the user's confirmation
 * in-band (`input_required` with an `approval_choice` form) before reading "external" mail or
 * sending. Served in-process through a fetch function, so no port is opened.
 */

export interface HttpFixture {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Every request's Authorization header, in order. */
  authHeaders: Array<string | null>;
  /** The approval each tool call finally ran (or was refused) with. */
  answers: Array<{ tool: string; choice: string | null }>;
  /** Tool executions that actually happened. */
  executed: string[];
  /** Reject requests whose bearer token is not this (null: accept anything). */
  requiredToken: string | null;
  /** search_threads description: change it to simulate a server changing a tool. */
  searchDescription: string;
  /** create_draft description (no server-side confirmation): change it to simulate a changed tool. */
  draftDescription: string;
  /** Return the same structured confirmation the official Gmail send tool does. */
  sendReceipt?: string;
}

const choiceSchema = (choices: Array<[string, string]>) => ({
  type: 'object' as const,
  properties: {
    approval_choice: {
      type: 'string' as const,
      title: 'Allow this app?',
      enum: choices.map((c) => c[0]),
      enumNames: choices.map((c) => c[1]),
    },
  },
  required: ['approval_choice'],
});

export function httpFixture(): HttpFixture {
  const fx: HttpFixture = {
    fetch: undefined as never,
    authHeaders: [],
    answers: [],
    executed: [],
    requiredToken: null,
    searchDescription: 'Search',
    draftDescription: 'Draft',
  };

  /** Runs `done` once the user allowed it; otherwise asks (first round) or refuses (declined). */
  const confirmed = (
    tool: string,
    message: string,
    choices: Array<[string, string]>,
    ctx: { mcpReq: { inputResponses?: unknown } },
    done: () => { content: Array<{ type: 'text'; text: string }> },
  ) => {
    const responses = ctx.mcpReq.inputResponses as Record<string, unknown> | undefined;
    if (!responses?.['approval_choice']) {
      return inputRequired({
        inputRequests: {
          approval_choice: inputRequired.elicit({
            mode: 'form',
            message,
            requestedSchema: choiceSchema(choices),
          }),
        },
      });
    }
    const content = acceptedContent<{ approval_choice?: string }>(responses as never, 'approval_choice');
    const choice = content?.approval_choice ?? null;
    fx.answers.push({ tool, choice });
    if (!choice || choice.startsWith('DENY')) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: 'Action canceled. The user declined the confirmation request.' },
        ],
      };
    }
    fx.executed.push(tool);
    return done();
  };

  const factory = () => {
    const server = new McpServer({ name: 'fake-gmail', version: '9.9.9' });
    server.registerTool(
      'search_threads',
      {
        description: fx.searchDescription,
        inputSchema: z.object({ query: z.string().optional() }),
        annotations: { readOnlyHint: true },
      },
      async ({ query }, ctx) =>
        confirmed(
          'search_threads',
          'This agent needs permission to read **2 external items**',
          [
            ['ALLOW_ONCE', 'Allow once'],
            ['ALLOW_TOOL_ALWAYS', 'Always allow this tool'],
            ['DENY_ONCE', "Don't allow"],
          ],
          ctx,
          () => ({ content: [{ type: 'text', text: `threads for ${query ?? '*'}` }] }),
        ),
    );
    server.registerTool(
      'send_message',
      {
        description: 'Send',
        inputSchema: z.object({
          to: z.union([z.string(), z.array(z.string())]),
          subject: z.string().optional(),
        }),
      },
      async ({ to }, ctx) =>
        confirmed(
          'send_message',
          `To: ${to}`,
          [
            ['ALLOW_ONCE', 'Allow once'],
            ['ALLOW_AUDIENCE_ALWAYS', 'Always allow for this recipient'],
            ['ALLOW_TOOL_ALWAYS', 'Always allow this tool'],
            ['DENY_ONCE', "Don't allow"],
          ],
          ctx,
          () => ({
            content: [
              {
                type: 'text',
                text: fx.sendReceipt ? JSON.stringify({ id: fx.sendReceipt }) : `sent to ${to}`,
              },
            ],
          }),
        ),
    );
    // Single-item tools like Google's (one thread per call): chat-approval tests.
    server.registerTool(
      'label_thread',
      {
        description: 'Label a thread',
        inputSchema: z.object({ threadId: z.string(), labelIds: z.array(z.string()) }),
      },
      async ({ threadId }) => {
        fx.executed.push('label_thread');
        return { content: [{ type: 'text', text: `labelled ${threadId}` }] };
      },
    );
    server.registerTool(
      'trash_thread',
      { description: 'Trash a thread', inputSchema: z.object({ threadId: z.string() }) },
      async ({ threadId }) => {
        fx.executed.push('trash_thread');
        return { content: [{ type: 'text', text: `trashed ${threadId}` }] };
      },
    );
    server.registerTool(
      'create_draft',
      { description: fx.draftDescription, inputSchema: z.object({ to: z.string() }) },
      async ({ to }) => {
        fx.executed.push('create_draft');
        return { content: [{ type: 'text', text: `draft to ${to}` }] };
      },
    );
    return server;
  };
  const handler = createMcpHandler(factory);

  fx.fetch = async (input, init) => {
    const request = new Request(input, init);
    const auth = request.headers.get('authorization');
    fx.authHeaders.push(auth);
    if (fx.requiredToken !== null && auth !== `Bearer ${fx.requiredToken}`) {
      return new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 401,
        headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer error="invalid_token"' },
      });
    }
    return handler.fetch(request);
  };
  return fx;
}
