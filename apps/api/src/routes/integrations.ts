import {
  capabilitiesFor,
  connectorById,
  connectorFor,
  gmailSender,
  isPendingSetup,
  labelProblem,
  providerOf,
  REMOTE_PROVIDER,
  setupExpired,
} from '@pocket-agent/core';
import {
  AddIntegrationRequest,
  ConvertRequest,
  CompleteSetupRequest,
  ConnectionId,
  CopyPoliciesRequest,
  IntegrationActionRequest,
  ProviderKey,
  SetDefaultRequest,
  SetSecretRequest,
  UpdateIntegrationRequest,
  VerifyKeyRequest,
  type IntegrationChangeResponse,
  ManagedGoogleRequest,
  EmailReceipt,
  GmailSenders,
  SendEmail,
} from '@pocket-agent/protocol';
import { createHash } from 'node:crypto';
import type { Device } from '../generated/prisma/client.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit, redisKey } from '../context.js';
import { pcOnline } from '../devices/ask-pc.js';
import {
  completeGoogleSignIn,
  completeOAuthSignIn,
  connectionTarget,
  iconFor,
  integrationsView,
  IntegrationError,
  ownedDevice,
  providerOfTarget,
  requireV2,
  requireV3,
  storedMirror,
  supportsMultiAccount,
  targetFields,
  type Revisions,
  requireVerifiedKey,
  runIntegrationRequest,
  startDeviceSignIn,
  startGoogleSignIn,
  startOAuthSignIn,
  verifyKey,
  catalogFlags,
  connectorGate,
} from '../integrations/service.js';
import type { NotifyServices } from '../notifications/service.js';
import { authenticateDevice } from '../auth/device-auth.js';
import { GoogleBrokerError, googleBroker, managedGoogleConfigured } from '../integrations/google-broker.js';

/**
 * MCP integrations of one PC (docs/mcp-integrations-ui-plan.md §4). Reads come from the server's
 * mirror (they work while the PC is offline); every change is answered live by the PC.
 */

const Params = z.object({ id: z.uuid() });
/** A connection: its handle (every app) or, from Milestone 7 apps, its connection id. */
const ItemParams = z.object({
  id: z.uuid(),
  iid: z.union([z.string().regex(/^[a-z][a-z0-9_]{1,31}$/), ConnectionId]),
});
const SecretParams = ItemParams.extend({ name: z.string().min(1).max(128) });
const ListQuery = z.object({
  include: z.literal('pending').optional(),
  /** Apps that understand catalog v2 (Milestone 8); anything else gets catalog v1. */
  catalog: z.literal('2').optional(),
});
const RemoveQuery = z.object({
  idempotencyKey: z.uuid(),
  ifRevision: z.coerce.number().int().nonnegative().optional(),
  ifConnectionRevision: z.coerce.number().int().nonnegative().optional(),
});
const DefaultParams = z.object({ id: z.uuid(), provider: ProviderKey });

/**
 * Changes that must not race (remove, sign-out, setting a token) need the PC-wide `ifRevision` (every PC) or,
 * for a 3.4.0+ PC, the connection's own `ifConnectionRevision`. Null when neither usable one was given.
 */
function requiredRevisions(device: Device, r: Revisions): Revisions | null {
  if (r.ifRevision !== undefined) return r;
  if (r.ifConnectionRevision !== undefined && supportsMultiAccount(device)) return r;
  return null;
}
const REVISION_REQUIRED = 'idempotencyKey and ifRevision are required';
const CallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4096).optional(),
  iss: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof GoogleBrokerError)
    return reply.code(err.status).send({ error: err.code, message: err.message });
  if (err instanceof IntegrationError)
    return reply.code(err.status).send({ error: err.code, message: err.message });
  throw err;
}

const invalid = (reply: FastifyReply, message = 'Invalid request') =>
  reply.code(400).send({ error: 'invalid_request', message });

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function integrationRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  app.post(
    '/integrations/google/token',
    { config: limit(ctx, 60), bodyLimit: 16_384 },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const auth = await authenticateDevice(ctx, req.headers.authorization);
      if (!auth.ok) return reply.code(401).send({ error: 'unauthenticated' });
      const body = ManagedGoogleRequest.safeParse(req.body);
      if (!body.success) return invalid(reply);
      const connection = storedMirror(auth.device).integrations.find((i) => i.id === body.data.integrationId);
      if (!connection || connection.auth !== 'google') return reply.code(404).send({ error: 'not_found' });
      try {
        return await googleBroker(ctx, auth.device, body.data);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);
  const change = { preHandler: [trusted, user], config: limit(ctx, 30) };

  app.get('/integrations/gmail/senders', { preHandler: user, config: limit(ctx, 30) }, async (req) => {
    const devices = await ctx.prisma.device.findMany({ where: { userId: req.user!.id, revokedAt: null } });
    const byDevice = await Promise.all(
      devices.map(async (device) => {
        const online = await pcOnline(ctx, device);
        return storedMirror(device).integrations.flatMap((account) => {
          const sender = gmailSender(account);
          if (!sender) return [];
          const unavailableReason = !account.canSendEmail
            ? 'Update Pocket Agent on this PC to send.'
            : !online
              ? 'This PC is offline.'
              : undefined;
          return [
            {
              ...sender,
              deviceId: device.id,
              deviceName: device.name,
              available: !unavailableReason,
              unavailableReason,
            },
          ];
        });
      }),
    );
    return GmailSenders.parse(byDevice.flat());
  });

  app.post('/devices/:id/integrations/:iid/gmail/send', change, async (req, reply) => {
    const params = ItemParams.safeParse(req.params);
    const body = SendEmail.safeParse(req.body);
    if (!params.success || !body.success || !ConnectionId.safeParse(params.data.iid).success)
      return invalid(reply);
    try {
      const user = req.user!;
      const device = await ownedDevice(ctx, user.id, params.data.id);
      const target = connectionTarget(device, params.data.iid);
      const sender = target.mirror && gmailSender(target.mirror);
      if (
        !sender ||
        !target.connectionId ||
        sender.email.toLowerCase() !== body.data.senderEmail.toLowerCase()
      )
        throw new IntegrationError(409, 'account_mismatch', 'The selected Gmail account changed.');
      if (!target.mirror?.canSendEmail)
        throw new IntegrationError(409, 'not_supported', 'Update Pocket Agent on this PC to send email.');
      const request = {
        action: 'gmail_send' as const,
        integrationId: target.integrationId,
        connectionId: target.connectionId,
        senderEmail: sender.email,
        draft: body.data.draft,
      };
      const key = redisKey(ctx, 'email-send', user.id, body.data.idempotencyKey);
      const binding = createHash('sha256')
        .update(JSON.stringify([device.id, request]))
        .digest('hex');
      const reserved = await ctx.redis.set(key, binding, 'EX', 24 * 60 * 60, 'NX');
      if (!reserved && (await ctx.redis.get(key)) !== binding)
        throw new IntegrationError(
          409,
          'replayed',
          'This send already belongs to a different account or message.',
        );
      const result = await runIntegrationRequest(ctx, user, device, body.data.idempotencyKey, request);
      const receipt = EmailReceipt.safeParse(result.emailReceipt);
      if (!receipt.success || receipt.data.senderEmail !== sender.email)
        throw new IntegrationError(502, 'delivery_unknown', 'Gmail did not confirm delivery.');
      return receipt.data;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/devices/:id/integrations', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    // Pending connections only for apps that know what they are (Milestone 7); older apps never see them.
    const query = ListQuery.safeParse(req.query).data;
    const includePending = query?.include === 'pending';
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      return integrationsView(device, await pcOnline(ctx, device), {
        includePending,
        managedGoogleConfigured: managedGoogleConfigured(ctx),
        ...(query?.catalog === '2'
          ? {
              catalog: {
                version: 2 as const,
                flags: catalogFlags(ctx.env),
                boundCompletionRequired: ctx.env.OAUTH_BOUND_COMPLETION_REQUIRED,
              },
            }
          : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/devices/:id/integrations', change, async (req, reply) => {
    const p = Params.safeParse(req.params);
    const b = AddIntegrationRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      // Catalog v2 connectors (Milestone 8, e.g. Google Calendar): only while switched on, and on 3.6.0+ PCs.
      if (b.data.template !== 'remote') {
        const listing = connectorFor({ template: b.data.template });
        if (!listing || connectorById(listing.id)?.catalog?.since !== 1) {
          connectorGate(ctx, device, listing?.id ?? b.data.template);
        }
      }
      // "Add another account" (Milestone 7): 3.4.0+ PCs only, and only for providers that allow it.
      if (b.data.connection) {
        requireV3(device);
        const caps =
          b.data.template === 'remote'
            ? REMOTE_PROVIDER
            : capabilitiesFor(connectorFor({ template: b.data.template })?.id ?? b.data.template);
        if (!caps.multiple || !caps.addFromPhone)
          throw new IntegrationError(409, 'not_supported', 'This integration has one connection per PC.');
      }
      const connection = b.data.connection ? { connection: b.data.connection } : {};
      const request =
        b.data.template === 'remote'
          ? {
              action: 'add_remote' as const,
              name: b.data.name,
              url: b.data.url,
              ...(b.data.integrationId ? { integrationId: b.data.integrationId } : {}),
              ...(b.data.agents ? { agents: b.data.agents } : {}),
              ...connection,
            }
          : {
              action: 'add' as const,
              template: b.data.template,
              ...(b.data.integrationId ? { integrationId: b.data.integrationId } : {}),
              ...connection,
            };
      const a = await runIntegrationRequest(ctx, req.user!, device, b.data.idempotencyKey, request);
      return reply.code(201).send({
        revision: a.revision,
        integration: a.integration ?? null,
      } satisfies IntegrationChangeResponse);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch('/devices/:id/integrations/:iid', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = UpdateIntegrationRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const t = connectionTarget(device, p.data.iid);
      if (b.data.label !== undefined) {
        requireV3(device);
        // The PC is the source of truth for connections added on it (D7); it refuses too.
        if (t.mirror?.origin === 'cli')
          throw new IntegrationError(403, 'cli_only', 'This name can only be changed on the PC.');
      }
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        {
          action: 'update',
          ...targetFields(t),
          ...(b.data.enabled !== undefined ? { enabled: b.data.enabled } : {}),
          ...(b.data.agents !== undefined ? { agents: b.data.agents } : {}),
          ...(b.data.tools !== undefined ? { tools: b.data.tools } : {}),
          ...(b.data.label !== undefined ? { label: b.data.label } : {}),
        },
        { ifConnectionRevision: b.data.ifConnectionRevision },
      );
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete('/devices/:id/integrations/:iid', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const q = RemoveQuery.safeParse(req.query);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!q.success) return invalid(reply, REVISION_REQUIRED);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const revisions = requiredRevisions(device, q.data);
      if (!revisions) return invalid(reply, REVISION_REQUIRED);
      const t = connectionTarget(device, p.data.iid);
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        q.data.idempotencyKey,
        { action: 'remove', ...targetFields(t) },
        revisions,
      );
      return { revision: a.revision, integration: null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/devices/:id/integrations/:iid/test', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = IntegrationActionRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const t = connectionTarget(device, p.data.iid);
      const a = await runIntegrationRequest(ctx, req.user!, device, b.data.idempotencyKey, {
        action: 'test',
        ...targetFields(t),
      });
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post(
    '/devices/:id/integrations/:iid/google/start',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = ItemParams.safeParse(req.params);
      const b = IntegrationActionRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        return await startGoogleSignIn(
          ctx,
          req.user!,
          device,
          connectionTarget(device, p.data.iid),
          b.data.idempotencyKey,
          b.data.authMode,
        );
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // Milestone 8.2: switch a custom remote server to its registry connector, in place (only on the owner's request;
  // the PC keeps its handle, connection id, name and tool settings). Gated like adding that connector.
  app.post('/devices/:id/integrations/:iid/convert', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = ConvertRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const def = connectorGate(ctx, device, b.data.connector);
      const revisions = requiredRevisions(device, b.data);
      if (!revisions) return invalid(reply, REVISION_REQUIRED);
      const t = connectionTarget(device, p.data.iid);
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        { action: 'convert_to_connector', ...targetFields(t), connector: def.id },
        revisions,
      );
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/devices/:id/integrations/:iid/google/signout', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = IntegrationActionRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, REVISION_REQUIRED);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const revisions = requiredRevisions(device, b.data);
      if (!revisions) return invalid(reply, REVISION_REQUIRED);
      const t = connectionTarget(device, p.data.iid);
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        { action: 'google_signout', ...targetFields(t) },
        revisions,
      );
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put(
    '/devices/:id/integrations/:iid/secrets/:name',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = SecretParams.safeParse(req.params);
      const b = SetSecretRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply, 'A sealed secret, idempotencyKey and ifRevision are required');
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        // Only to the PC key the user verified on the PC's screen (plan §9.1).
        requireVerifiedKey(device, b.data.sealed.keyId);
        const revisions = requiredRevisions(device, b.data);
        if (!revisions) return invalid(reply, 'A sealed secret, idempotencyKey and ifRevision are required');
        const t = connectionTarget(device, p.data.iid);
        const a = await runIntegrationRequest(
          ctx,
          req.user!,
          device,
          b.data.idempotencyKey,
          { action: 'secret_set', ...targetFields(t), secretName: p.data.name, sealed: b.data.sealed },
          revisions,
        );
        return {
          revision: a.revision,
          integration: a.integration ?? null,
        } satisfies IntegrationChangeResponse;
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    '/devices/:id/integration-key/verify',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = Params.safeParse(req.params);
      const b = VerifyKeyRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        return await verifyKey(ctx, req.user!, device, b.data);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // ---------------------------------------------------------------- Milestone 6 (PCs from 3.2.0)

  /** Runs a simple M6 action for the app and answers with the PC's mirror of the integration. */
  const m6 = (path: string, action: 'probe' | 'oauth_cancel' | 'oauth_signout', needsRevision = false) =>
    app.post(path, change, async (req, reply) => {
      const p = ItemParams.safeParse(req.params);
      const b = IntegrationActionRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply, needsRevision ? REVISION_REQUIRED : undefined);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        requireV2(device);
        const revisions = needsRevision ? requiredRevisions(device, b.data) : b.data;
        if (!revisions) return invalid(reply, REVISION_REQUIRED);
        const t = connectionTarget(device, p.data.iid);
        const a = await runIntegrationRequest(
          ctx,
          req.user!,
          device,
          b.data.idempotencyKey,
          { action, ...targetFields(t) },
          revisions,
        );
        return {
          revision: a.revision,
          integration: a.integration ?? null,
        } satisfies IntegrationChangeResponse;
      } catch (err) {
        return sendError(reply, err);
      }
    });
  m6('/devices/:id/integrations/:iid/probe', 'probe');
  m6('/devices/:id/integrations/:iid/oauth/cancel', 'oauth_cancel');
  m6('/devices/:id/integrations/:iid/oauth/signout', 'oauth_signout', true);

  // Device sign-in (GitHub): the PC answers with the code to show; it then polls the provider itself.
  app.post(
    '/devices/:id/integrations/:iid/oauth/device',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = ItemParams.safeParse(req.params);
      const b = IntegrationActionRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        reply.header('cache-control', 'no-store');
        return await startDeviceSignIn(
          ctx,
          req.user!,
          device,
          connectionTarget(device, p.data.iid),
          b.data.idempotencyKey,
        );
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // Browser sign-in with any provider (code flow): same rules as Google, generic callback.
  app.post(
    '/devices/:id/integrations/:iid/oauth/start',
    { preHandler: [trusted, user], config: limit(ctx, 10) },
    async (req, reply) => {
      const p = ItemParams.safeParse(req.params);
      const b = IntegrationActionRequest.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: 'not_found' });
      if (!b.success) return invalid(reply);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        return await startOAuthSignIn(
          ctx,
          req.user!,
          device,
          connectionTarget(device, p.data.iid),
          b.data.idempotencyKey,
        );
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // ---------------------------------------------------------------- Milestone 7 (PCs from 3.4.0)

  // Copy tool settings once from another connection of the same provider, while adding an account (D8).
  // A one-time copy: nothing links the two afterwards. Sensitive tools stay Ask/Off (the PC clamps them).
  app.post('/devices/:id/integrations/:iid/copy-policies', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = CopyPoliciesRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      requireV3(device);
      const t = connectionTarget(device, p.data.iid);
      const from = connectionTarget(device, b.data.from);
      if (!t.mirror || !from.mirror) throw new IntegrationError(404, 'not_found', 'Not found');
      if (t.integrationId === from.integrationId)
        return invalid(reply, 'Choose another account to copy from.');
      if (!isPendingSetup(t.mirror))
        return invalid(reply, 'Settings can be copied only while adding the account.');
      if (isPendingSetup(from.mirror)) return invalid(reply, 'Copy from an account that is set up.');
      if (providerOfTarget(t) !== providerOfTarget(from))
        return invalid(reply, 'Settings can be copied only between accounts of the same integration.');
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        {
          action: 'copy_policies',
          ...targetFields(t),
          fromIntegrationId: from.integrationId,
          fromConnectionId: from.mirror.connectionId!,
        },
        { ifConnectionRevision: b.data.ifConnectionRevision },
      );
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Finish "Add account": the PC checks sign-in, verified identity and the label, then makes it usable.
  app.post('/devices/:id/integrations/:iid/complete', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = CompleteSetupRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      requireV3(device);
      const t = connectionTarget(device, p.data.iid);
      if (t.mirror) {
        const provider = providerOf(t.mirror);
        const taken = storedMirror(device)
          .integrations.filter((m) => m.id !== t.integrationId && providerOf(m) === provider)
          .map((m) => m.label);
        if (labelProblem(b.data.label, taken))
          throw new IntegrationError(409, 'label_taken', 'Another account here already has this name.');
      }
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        { action: 'complete_setup', ...targetFields(t), label: b.data.label },
        { ifConnectionRevision: b.data.ifConnectionRevision },
      );
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // A provider's default account for reading (D10), or none. Writes never use a default.
  app.put('/devices/:id/integration-defaults/:provider', change, async (req, reply) => {
    const p = DefaultParams.safeParse(req.params);
    const b = SetDefaultRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success) return invalid(reply, b.error.issues[0]?.message);
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      requireV3(device);
      if (!capabilitiesFor(p.data.provider).defaultForReading)
        throw new IntegrationError(409, 'not_supported', 'This integration has no default account.');
      if (b.data.connectionId) {
        const m = storedMirror(device).integrations.find((i) => i.connectionId === b.data.connectionId);
        if (!m || providerOf(m) !== p.data.provider)
          throw new IntegrationError(404, 'not_found', 'Not found');
        if (isPendingSetup(m) || setupExpired(m))
          throw new IntegrationError(409, 'setup_incomplete', 'Finish setting this account up first.');
      }
      const a = await runIntegrationRequest(ctx, req.user!, device, b.data.idempotencyKey, {
        action: 'set_default',
        provider: p.data.provider,
        connectionId: b.data.connectionId,
        ifDefaultsRevision: b.data.ifDefaultsRevision,
      });
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // A validated server icon, for the owner of a PC that uploaded it (fixed image headers, no sniffing).
  app.get('/integration-icons/:sha256', { preHandler: user, config: limit(ctx, 300) }, async (req, reply) => {
    const sha256 = (req.params as { sha256?: string }).sha256 ?? '';
    const icon = await iconFor(ctx, req.user!.id, sha256);
    if (!icon) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'")
      .header('content-disposition', 'inline')
      .type(icon.mimeType)
      .send(icon.data);
  });

  const callbackPage = (reply: FastifyReply, result: { ok: boolean; message: string }) => {
    const back = `${ctx.env.GOOGLE_MCP_APP_SCHEME}://integrations`;
    reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
      .header('x-content-type-options', 'nosniff')
      .type('text/html; charset=utf-8')
      .code(result.ok ? 200 : 400);
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pocket Agent</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:22rem;padding:1.5rem;text-align:center}a{display:inline-block;margin-top:1rem;padding:.7rem 1.2rem;border-radius:.7rem;background:#f97316;color:#111;text-decoration:none;font-weight:600}</style></head>
<body><main><h1>${result.ok ? 'Signed in' : 'Not signed in'}</h1><p>${escape(result.message)}</p><a href="${back}">Back to Pocket Agent</a></main></body></html>`;
  };

  // Google's redirect after a sign-in started from the phone: a page in the phone's browser.
  app.get('/integrations/google/callback', { config: limit(ctx, 20) }, async (req, reply) => {
    const q = CallbackQuery.safeParse(req.query);
    const result = q.success
      ? await completeGoogleSignIn(ctx, q.data)
      : { ok: false, message: 'This sign-in link is not valid.' };
    return callbackPage(reply, result);
  });

  // Any provider's redirect (Milestone 6). The PC checks `iss` against the issuer it used.
  app.get('/integrations/oauth/callback', { config: limit(ctx, 20) }, async (req, reply) => {
    const q = CallbackQuery.safeParse(req.query);
    const result = q.success
      ? await completeOAuthSignIn(ctx, q.data)
      : { ok: false, message: 'This sign-in link is not valid.' };
    return callbackPage(reply, result);
  });
}
