import {
  AddIntegrationRequest,
  IntegrationActionRequest,
  SetSecretRequest,
  UpdateIntegrationRequest,
  VerifyKeyRequest,
  type IntegrationChangeResponse,
} from '@pocket-agent/protocol';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin, requireUser } from '../auth/session.js';
import { limit } from '../context.js';
import { pcOnline } from '../devices/ask-pc.js';
import {
  completeGoogleSignIn,
  completeOAuthSignIn,
  iconFor,
  integrationsView,
  IntegrationError,
  ownedDevice,
  requireV2,
  requireVerifiedKey,
  runIntegrationRequest,
  startDeviceSignIn,
  startGoogleSignIn,
  startOAuthSignIn,
  verifyKey,
} from '../integrations/service.js';
import type { NotifyServices } from '../notifications/service.js';

/**
 * MCP integrations of one PC (docs/mcp-integrations-ui-plan.md §4). Reads come from the server's
 * mirror (they work while the PC is offline); every change is answered live by the PC.
 */

const Params = z.object({ id: z.uuid() });
const ItemParams = z.object({ id: z.uuid(), iid: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/) });
const SecretParams = ItemParams.extend({ name: z.string().min(1).max(128) });
const RemoveQuery = z.object({ idempotencyKey: z.uuid(), ifRevision: z.coerce.number().int().nonnegative() });
const CallbackQuery = z.object({
  state: z.string().max(200).optional(),
  code: z.string().max(4096).optional(),
  iss: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof IntegrationError)
    return reply.code(err.status).send({ error: err.code, message: err.message });
  throw err;
}

const invalid = (reply: FastifyReply, message = 'Invalid request') =>
  reply.code(400).send({ error: 'invalid_request', message });

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function integrationRoutes(app: FastifyInstance, ctx: NotifyServices): Promise<void> {
  const user = requireUser(ctx);
  const trusted = requireTrustedOrigin(ctx);
  const change = { preHandler: [trusted, user], config: limit(ctx, 30) };

  app.get('/devices/:id/integrations', { preHandler: user, config: limit(ctx, 120) }, async (req, reply) => {
    const p = Params.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      return integrationsView(device, await pcOnline(ctx, device));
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
      const request =
        b.data.template === 'remote'
          ? {
              action: 'add_remote' as const,
              name: b.data.name,
              url: b.data.url,
              ...(b.data.integrationId ? { integrationId: b.data.integrationId } : {}),
              ...(b.data.agents ? { agents: b.data.agents } : {}),
            }
          : {
              action: 'add' as const,
              template: b.data.template,
              ...(b.data.integrationId ? { integrationId: b.data.integrationId } : {}),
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
      const a = await runIntegrationRequest(ctx, req.user!, device, b.data.idempotencyKey, {
        action: 'update',
        integrationId: p.data.iid,
        ...(b.data.enabled !== undefined ? { enabled: b.data.enabled } : {}),
        ...(b.data.agents !== undefined ? { agents: b.data.agents } : {}),
        ...(b.data.tools !== undefined ? { tools: b.data.tools } : {}),
      });
      return { revision: a.revision, integration: a.integration ?? null } satisfies IntegrationChangeResponse;
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete('/devices/:id/integrations/:iid', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const q = RemoveQuery.safeParse(req.query);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!q.success) return invalid(reply, 'idempotencyKey and ifRevision are required');
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        q.data.idempotencyKey,
        { action: 'remove', integrationId: p.data.iid },
        q.data.ifRevision,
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
      const a = await runIntegrationRequest(ctx, req.user!, device, b.data.idempotencyKey, {
        action: 'test',
        integrationId: p.data.iid,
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
        return await startGoogleSignIn(ctx, req.user!, device, p.data.iid, b.data.idempotencyKey);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post('/devices/:id/integrations/:iid/google/signout', change, async (req, reply) => {
    const p = ItemParams.safeParse(req.params);
    const b = IntegrationActionRequest.safeParse(req.body);
    if (!p.success) return reply.code(404).send({ error: 'not_found' });
    if (!b.success || b.data.ifRevision === undefined)
      return invalid(reply, 'idempotencyKey and ifRevision are required');
    try {
      const device = await ownedDevice(ctx, req.user!.id, p.data.id);
      const a = await runIntegrationRequest(
        ctx,
        req.user!,
        device,
        b.data.idempotencyKey,
        { action: 'google_signout', integrationId: p.data.iid },
        b.data.ifRevision,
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
        const a = await runIntegrationRequest(
          ctx,
          req.user!,
          device,
          b.data.idempotencyKey,
          { action: 'secret_set', integrationId: p.data.iid, secretName: p.data.name, sealed: b.data.sealed },
          b.data.ifRevision,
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
      if (!b.success || (needsRevision && b.data.ifRevision === undefined))
        return invalid(reply, needsRevision ? 'idempotencyKey and ifRevision are required' : undefined);
      try {
        const device = await ownedDevice(ctx, req.user!.id, p.data.id);
        requireV2(device);
        const a = await runIntegrationRequest(
          ctx,
          req.user!,
          device,
          b.data.idempotencyKey,
          { action, integrationId: p.data.iid },
          b.data.ifRevision,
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
        return await startDeviceSignIn(ctx, req.user!, device, p.data.iid, b.data.idempotencyKey);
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
        return await startOAuthSignIn(ctx, req.user!, device, p.data.iid, b.data.idempotencyKey);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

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
    const back = 'pocketagent://integrations';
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
