import {
  BackendToAgent,
  createEvent,
  SHELLS_MIN_AGENT_VERSION,
  ShellInfo,
  versionBelow,
  type ShellOutput,
  type ShellsResponse,
} from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, type AppContext } from '../context.js';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import type { Bus } from '../realtime/bus.js';
import { PC_NO_ANSWER } from './devices.js';

/**
 * Live shells (long commands on the PC whose output the app watches). Everything is asked of the
 * PC live; nothing is stored here. While a shell is on screen the app asks with `watch`, and the PC
 * then sends its new output, which the gateway relays as `shell.output`.
 */

const DeviceIdParam = z.object({ id: z.uuid() });
const ShellParams = z.object({ id: z.uuid(), shellId: ShellInfo.shape.shellId });
const ShellsQuery = z.object({
  sessionId: z.string().min(1).max(200).optional(),
  shellId: ShellInfo.shape.shellId.optional(),
  from: z.coerce.number().int().min(0).optional(),
  watch: z
    .enum(['1', 'true', '0', 'false'])
    .transform((v) => v === '1' || v === 'true')
    .optional(),
});

export async function shellRoutes(app: FastifyInstance, ctx: AppContext & { bus: Bus }): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);

  /** Finds the user's PC and checks it can answer; replies itself and returns null when not. */
  async function reachable(
    reply: FastifyReply,
    userId: string,
    deviceId: string,
  ): Promise<{ id: string } | null> {
    const device = await ctx.prisma.device.findFirst({ where: { id: deviceId, userId } });
    const fail = (code: number, error: string, message: string) => {
      void reply.code(code).send({ error, message });
      return null;
    };
    if (!device) return fail(404, 'not_found', 'No such PC.');
    if (device.revokedAt) return fail(409, 'device_revoked', 'This device was revoked.');
    if (versionBelow(device.agentVersion, SHELLS_MIN_AGENT_VERSION))
      return fail(
        409,
        'agent_outdated',
        `Live shells need Pocket Agent ${SHELLS_MIN_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
      );
    if (!(await pcOnline(ctx, device))) return fail(409, 'device_offline', 'Your PC is offline.');
    return device;
  }

  app.get('/devices/:id/shells', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const params = DeviceIdParam.safeParse(req.params);
    const query = ShellsQuery.safeParse(req.query);
    if (!params.success) return reply.code(404).send({ error: 'not_found' });
    if (!query.success) return reply.code(400).send({ error: 'invalid_request', message: 'Bad query.' });
    const device = await reachable(reply, req.user!.id, params.data.id);
    if (!device) return reply;
    const requestId = crypto.randomUUID();
    const { sessionId, shellId, from, watch } = query.data;
    const frame = BackendToAgent.parse(
      createEvent(
        'shell.read',
        {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          ...(shellId ? { shellId } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(watch ? { watch } : {}),
        },
        { deviceId: device.id },
      ),
    );
    const answer = await askPc<{ shells: ShellsResponse['shells']; output?: ShellOutput; error?: string }>(
      ctx,
      device.id,
      requestId,
      frame,
    );
    if (!answer) return reply.code(504).send({ error: 'pc_no_answer', message: PC_NO_ANSWER });
    if (answer.error === 'shell_not_found')
      return reply
        .code(404)
        .send({ error: 'shell_not_found', message: 'That shell is no longer on the PC.' });
    const body: ShellsResponse = {
      shells: answer.shells,
      ...(answer.output ? { output: answer.output } : {}),
    };
    return body;
  });

  app.post(
    '/devices/:id/shells/:shellId/stop',
    { preHandler: [trusted, user], config: limit(ctx, 30) },
    async (req, reply) => {
      const params = ShellParams.safeParse(req.params);
      if (!params.success) return reply.code(404).send({ error: 'not_found' });
      const device = await reachable(reply, req.user!.id, params.data.id);
      if (!device) return reply;
      const requestId = crypto.randomUUID();
      const frame = BackendToAgent.parse(
        createEvent('shell.stop', { requestId, shellId: params.data.shellId }, { deviceId: device.id }),
      );
      const answer = await askPc<{ stopped: boolean; error?: string }>(ctx, device.id, requestId, frame);
      if (!answer) return reply.code(504).send({ error: 'pc_no_answer', message: PC_NO_ANSWER });
      if (!answer.stopped)
        return reply
          .code(409)
          .send({ error: 'not_running', message: 'That command isn’t running any more.' });
      return { stopped: true };
    },
  );
}
