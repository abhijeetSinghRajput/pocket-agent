import { randomBytes, randomUUID } from 'node:crypto';
import {
  BackendToAgent,
  createEvent,
  IntegrationKeyInfo,
  IntegrationMirror,
  INTEGRATIONS_AGENT_VERSION,
  versionBelow,
  type IntegrationAction,
  type IntegrationResultPayload,
  type IntegrationsResponse,
  type IntegrationsSnapshotPayload,
} from '@pocket-agent/protocol';
import { z } from 'zod';
import { redisKey, type AppContext } from '../context.js';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import { Prisma, type Device } from '../generated/prisma/client.js';
import { audit, type AuditAction } from '../lib/audit.js';
import { notify, type NotifyServices } from '../notifications/service.js';
import { notifyUser } from '../realtime/bus.js';

/**
 * MCP integrations on the server (docs/mcp-integrations-ui-plan.md, Milestone 4). The PC is the
 * source of truth; the server keeps only its non-secret mirror and relays the app's requests to
 * it. Sealed secrets pass through without being stored or logged; Google sign-in `state` lives
 * in Redis for 10 minutes, single use.
 */

type Services = NotifyServices;

/** A request to a PC that may take a while (testing a connection: up to ~30 s on the PC). */
const PC_INTEGRATION_WAIT_MS = 40_000;
const OAUTH_TTL_S = 600;

export const CATALOG: IntegrationsResponse['catalog'] = [
  { template: 'gmail', title: 'Gmail', description: "Google's official Gmail MCP server.", fromPhone: true },
  {
    template: 'github',
    title: 'GitHub',
    description: "GitHub's official remote MCP server, with a token.",
    fromPhone: true,
  },
  {
    template: 'filesystem',
    title: 'Filesystem',
    description:
      'Folders on your PC. Set up on the PC: pocket-agent mcp add-template filesystem --folder <path>',
    fromPhone: false,
  },
  {
    template: 'remote',
    title: 'Custom remote MCP',
    description: 'Any https MCP server. Not checked by Pocket Agent: every tool asks you first.',
    fromPhone: true,
  },
];

const StoredKey = IntegrationKeyInfo.extend({ firstSeenAt: z.string() });

export class IntegrationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The answer key for one PC's answer (namespaced by device: no other PC can answer it). */
const answerId = (deviceId: string, requestId: string) => `${deviceId}:${requestId}`;
export const integrationAnswerId = answerId;

export async function changed(ctx: Services, device: Pick<Device, 'id' | 'userId'>, revision: number) {
  await notifyUser(
    ctx.bus,
    device.userId,
    createEvent('integrations.changed', { deviceId: device.id, revision }, { deviceId: device.id }),
  );
}

async function notice(ctx: Services, userId: string, deviceName: string, body: string, key: string) {
  await notify(ctx, {
    userId,
    category: 'integration_changed',
    title: `Integrations · ${deviceName}`.slice(0, 200),
    body,
    link: '/devices',
    dedupeKey: key,
  }).catch(() => undefined);
}

/**
 * A snapshot from the PC: kept only if it is not older than the one stored (atomically). A new
 * key resets verification; a changed key is never trusted silently (plan §9.1).
 */
export async function storeSnapshot(
  ctx: Services,
  from: Pick<Device, 'id'>,
  snap: IntegrationsSnapshotPayload,
): Promise<void> {
  // The connection's device object is from connect time: compare with what is stored now.
  const device = await ctx.prisma.device.findUnique({ where: { id: from.id } });
  if (!device || device.revokedAt) return;
  const stored = StoredKey.safeParse(device.integrationKey);
  const keyChanged = Boolean(snap.key && (!stored.success || stored.data.keyId !== snap.key.keyId));
  const data: Prisma.DeviceUpdateManyMutationInput = {
    integrations: {
      phoneChanges: snap.phoneChanges,
      integrations: snap.integrations,
    } as Prisma.InputJsonValue,
    integrationsRevision: snap.revision,
    integrationsUpdatedAt: new Date(),
    ...(keyChanged
      ? {
          integrationKey: { ...snap.key!, firstSeenAt: new Date().toISOString() },
          integrationKeyVerifiedAt: null,
          integrationKeyVerifiedBy: null,
        }
      : {}),
  };
  const r = await ctx.prisma.device.updateMany({
    where: { id: device.id, revokedAt: null, integrationsRevision: { lte: snap.revision } },
    data,
  });
  if (!r.count) return; // an older snapshot arriving late: ignored
  if (keyChanged) {
    const had = stored.success;
    await audit(ctx.prisma, {
      userId: device.userId,
      actorType: 'device',
      actorId: device.id,
      action: had ? 'integration.key_changed' : 'integration.key_seen',
      targetType: 'device',
      targetId: device.id,
      metadata: { keyId: snap.key!.keyId, previousKeyId: had ? stored.data.keyId : null },
    });
    await notice(
      ctx,
      device.userId,
      device.name,
      had
        ? "This PC's integration key changed. Verify it again before setting tokens from the phone."
        : 'Verify this PC before setting tokens from the phone.',
      `integration-key:${device.id}:${snap.key!.keyId}`,
    );
  }
  await changed(ctx, device, snap.revision);
}

export function integrationsView(device: Device, online: boolean): IntegrationsResponse {
  const supported = !versionBelow(device.agentVersion, INTEGRATIONS_AGENT_VERSION);
  const mirror = z
    .object({ phoneChanges: z.boolean(), integrations: z.array(IntegrationMirror) })
    .catch({ phoneChanges: true, integrations: [] })
    .parse(device.integrations ?? {});
  const key = StoredKey.safeParse(device.integrationKey);
  return {
    supported,
    online,
    revision: device.integrationsRevision,
    updatedAt: device.integrationsUpdatedAt?.toISOString() ?? null,
    phoneChanges: mirror.phoneChanges,
    integrations: mirror.integrations,
    key: key.success
      ? {
          keyId: key.data.keyId,
          publicKey: key.data.publicKey,
          fingerprint: key.data.fingerprint,
          verified: Boolean(device.integrationKeyVerifiedAt),
          verifiedAt: device.integrationKeyVerifiedAt?.toISOString() ?? null,
        }
      : null,
    catalog: CATALOG,
  };
}

export async function ownedDevice(ctx: Services, userId: string, deviceId: string): Promise<Device> {
  const device = await ctx.prisma.device.findFirst({ where: { id: deviceId, userId } });
  if (!device) throw new IntegrationError(404, 'not_found', 'Not found');
  if (device.revokedAt) throw new IntegrationError(409, 'device_revoked', 'This device was revoked.');
  return device;
}

const PC_ERRORS: Record<string, [number, string]> = {
  not_found: [404, 'not_found'],
  exists: [409, 'exists'],
  stale: [409, 'stale'],
  replayed: [409, 'replayed'],
  cli_only: [403, 'cli_only'],
  policy_refused: [422, 'policy_refused'],
  phone_changes_off: [403, 'phone_changes_off'],
  invalid: [400, 'invalid_request'],
  key_mismatch: [409, 'key_changed'],
  seal_failed: [400, 'seal_failed'],
  blocked_address: [422, 'blocked_address'],
  oauth_failed: [400, 'oauth_failed'],
  not_configured: [409, 'not_configured'],
  failed: [502, 'failed'],
};

/** Sends one request to the PC and waits for its answer (the PC checks and applies it). */
export async function askPcIntegration(
  ctx: Services,
  device: Device,
  requestId: string,
  request: IntegrationAction,
  ifRevision?: number,
): Promise<IntegrationResultPayload & { ok: true }> {
  if (versionBelow(device.agentVersion, INTEGRATIONS_AGENT_VERSION)) {
    throw new IntegrationError(
      409,
      'agent_outdated',
      `Managing integrations needs Pocket Agent ${INTEGRATIONS_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
    );
  }
  if (!(await pcOnline(ctx, device)))
    throw new IntegrationError(409, 'device_offline', 'Your PC is offline. Start Pocket Agent on it.');
  const frame = BackendToAgent.parse(
    createEvent(
      'integration.request',
      { requestId, deviceId: device.id, ...(ifRevision !== undefined ? { ifRevision } : {}), request },
      { deviceId: device.id },
    ),
  );
  const waitMs = (ctx as { integrationWaitMs?: number }).integrationWaitMs ?? PC_INTEGRATION_WAIT_MS;
  const answer = await askPc<IntegrationResultPayload>(
    ctx,
    device.id,
    answerId(device.id, requestId),
    frame,
    waitMs,
  );
  if (!answer) {
    throw new IntegrationError(
      504,
      'pc_timeout',
      'Your PC did not answer in time. Reload to see what changed.',
    );
  }
  if (!answer.ok) {
    const [status, code] = PC_ERRORS[answer.error?.code ?? 'failed'] ?? [502, 'failed'];
    throw new IntegrationError(status, code, answer.error?.message ?? 'The PC refused this change.');
  }
  return answer as IntegrationResultPayload & { ok: true };
}

/** What an audit entry may record of a request: names and switches, never values. */
function auditMetadata(request: IntegrationAction): Prisma.InputJsonValue {
  switch (request.action) {
    case 'add':
      return { template: request.template };
    case 'add_remote':
      return { template: 'remote', origin: new URL(request.url).origin };
    case 'update':
      return {
        integrationId: request.integrationId,
        ...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
        ...(request.agents !== undefined ? { agents: request.agents } : {}),
        ...(request.tools ? { tools: request.tools } : {}),
      };
    case 'secret_set':
      return { integrationId: request.integrationId, secretName: request.secretName };
    default:
      return 'integrationId' in request ? { integrationId: request.integrationId } : {};
  }
}

const AUDIT_ACTION: Record<IntegrationAction['action'], AuditAction> = {
  add: 'integration.added',
  add_remote: 'integration.added',
  update: 'integration.changed',
  remove: 'integration.removed',
  test: 'integration.tested',
  google_start: 'integration.google_started',
  google_code: 'integration.google_completed',
  google_signout: 'integration.signed_out',
  secret_set: 'integration.secret_set',
};

const NOTICE: Partial<Record<IntegrationAction['action'], string>> = {
  add: 'An integration was added from the app.',
  add_remote: 'A remote MCP server was added from the app (untrusted: every tool asks first).',
  update: 'Integration settings were changed from the app.',
  remove: 'An integration was removed from the app.',
  google_code: 'Signed in to Google for an integration.',
  google_signout: 'Signed out of Google for an integration.',
  secret_set: 'A token was set for an integration from the app.',
};

/** Runs a request for the user: PC answer, audit entry, in-app notice. */
export async function runIntegrationRequest(
  ctx: Services,
  user: { id: string },
  device: Device,
  requestId: string,
  request: IntegrationAction,
  ifRevision?: number,
) {
  try {
    const answer = await askPcIntegration(ctx, device, requestId, request, ifRevision);
    await audit(ctx.prisma, {
      userId: user.id,
      actorType: 'user',
      actorId: user.id,
      action: AUDIT_ACTION[request.action],
      targetType: 'device',
      targetId: device.id,
      metadata: auditMetadata(request),
    });
    const text = NOTICE[request.action];
    if (text) await notice(ctx, user.id, device.name, text, `integration:${device.id}:${requestId}`);
    return answer;
  } catch (err) {
    if (err instanceof IntegrationError && request.action !== 'test') {
      await audit(ctx.prisma, {
        userId: user.id,
        actorType: 'user',
        actorId: user.id,
        action: 'integration.refused',
        targetType: 'device',
        targetId: device.id,
        metadata: { request: request.action, code: err.code },
      }).catch(() => undefined);
    }
    throw err;
  }
}

/** Requires a verified key that is the PC's current one (plan §9.1). */
export function requireVerifiedKey(device: Device, keyId: string): void {
  const key = StoredKey.safeParse(device.integrationKey);
  if (!key.success) throw new IntegrationError(409, 'key_unverified', "This PC hasn't reported its key yet.");
  if (key.data.keyId !== keyId)
    throw new IntegrationError(409, 'key_changed', "This PC's key changed: verify it again.");
  if (!device.integrationKeyVerifiedAt)
    throw new IntegrationError(409, 'key_unverified', 'Verify this PC first.');
}

export async function verifyKey(
  ctx: Services,
  user: { id: string },
  device: Device,
  input: { keyId: string; fingerprint: string; matches: boolean },
): Promise<{ verified: boolean }> {
  const key = StoredKey.safeParse(device.integrationKey);
  if (!key.success) throw new IntegrationError(409, 'key_unverified', "This PC hasn't reported its key yet.");
  if (key.data.keyId !== input.keyId || key.data.fingerprint !== input.fingerprint) {
    throw new IntegrationError(409, 'key_changed', "This PC's key changed: compare the new code.");
  }
  if (!input.matches) {
    await ctx.prisma.device.updateMany({
      where: { id: device.id },
      data: { integrationKeyVerifiedAt: null, integrationKeyVerifiedBy: null },
    });
    await audit(ctx.prisma, {
      userId: user.id,
      actorType: 'user',
      actorId: user.id,
      action: 'integration.key_rejected',
      targetType: 'device',
      targetId: device.id,
      metadata: { keyId: input.keyId },
    });
    await notice(
      ctx,
      user.id,
      device.name,
      "The PC's key did not match what the app showed. Tokens can't be set from the phone until it does.",
      `integration-key-rejected:${device.id}:${input.keyId}`,
    );
    await changed(ctx, device, device.integrationsRevision);
    return { verified: false };
  }
  // Only the key that is still current is verified (compare-and-set on the stored key).
  const r = await ctx.prisma.device.updateMany({
    where: { id: device.id, integrationKey: { path: ['keyId'], equals: input.keyId } },
    data: { integrationKeyVerifiedAt: new Date(), integrationKeyVerifiedBy: user.id },
  });
  if (!r.count)
    throw new IntegrationError(409, 'key_changed', "This PC's key changed: compare the new code.");
  await audit(ctx.prisma, {
    userId: user.id,
    actorType: 'user',
    actorId: user.id,
    action: 'integration.key_verified',
    targetType: 'device',
    targetId: device.id,
    metadata: { keyId: input.keyId },
  });
  await changed(ctx, device, device.integrationsRevision);
  return { verified: true };
}

// ---------------------------------------------------------------- Google sign-in (plan §9.3)

interface OAuthState {
  userId: string;
  deviceId: string;
  integrationId: string;
  pendingRequestId: string;
  createdAt: number;
  expiresAt: number;
}

const stateKey = (ctx: Pick<AppContext, 'env'>, state: string) => redisKey(ctx, 'oauth-state', state);
const pendingKey = (ctx: Pick<AppContext, 'env'>, deviceId: string, integrationId: string) =>
  redisKey(ctx, 'oauth-pending', `${deviceId}:${integrationId}`);

export function callbackUrl(ctx: Pick<AppContext, 'env'>): string | null {
  return ctx.env.PUBLIC_API_URL
    ? new URL('/integrations/google/callback', ctx.env.PUBLIC_API_URL).toString()
    : null;
}

export async function startGoogleSignIn(
  ctx: Services,
  user: { id: string },
  device: Device,
  integrationId: string,
  requestId: string,
): Promise<{ authUrl: string; expiresAt: string }> {
  const redirectUri =
    callbackUrl(ctx) ??
    (() => {
      throw new IntegrationError(
        409,
        'not_configured',
        'Signing in from the phone is not set up on this server.',
      );
    })();
  const state = randomBytes(32).toString('base64url');
  const pendingRequestId = randomUUID();
  const now = Date.now();
  const record: OAuthState = {
    userId: user.id,
    deviceId: device.id,
    integrationId,
    pendingRequestId,
    createdAt: now,
    expiresAt: now + OAUTH_TTL_S * 1000,
  };
  // One pending sign-in per integration: a new start invalidates the previous state.
  const previous = await ctx.redis.getset(pendingKey(ctx, device.id, integrationId), state);
  if (previous) await ctx.redis.del(stateKey(ctx, previous));
  await ctx.redis.expire(pendingKey(ctx, device.id, integrationId), OAUTH_TTL_S);
  await ctx.redis.set(stateKey(ctx, state), JSON.stringify(record), 'EX', OAUTH_TTL_S);
  try {
    const answer = await runIntegrationRequest(ctx, user, device, requestId, {
      action: 'google_start',
      integrationId,
      state,
      pendingRequestId,
      redirectUri,
    });
    if (!answer.authUrl) throw new IntegrationError(502, 'failed', 'The PC did not return a sign-in page.');
    return { authUrl: answer.authUrl, expiresAt: new Date(record.expiresAt).toISOString() };
  } catch (err) {
    await ctx.redis.del(stateKey(ctx, state));
    throw err;
  }
}

/**
 * Google's redirect. The state is taken atomically (a second use finds nothing), its expiry and
 * issuer checked, the PC still owned and not revoked; only then is the code relayed to that PC.
 */
export async function completeGoogleSignIn(
  ctx: Services,
  q: { state?: string; code?: string; iss?: string; error?: string },
): Promise<{ ok: boolean; message: string; deviceId?: string; integrationId?: string }> {
  if (!q.state || !/^[A-Za-z0-9_-]{43}$/.test(q.state))
    return { ok: false, message: 'This sign-in link is not valid.' };
  const raw = await ctx.redis.getdel(stateKey(ctx, q.state));
  if (!raw)
    return {
      ok: false,
      message: 'This sign-in link has expired or was already used. Start again from the app.',
    };
  const s = JSON.parse(raw) as OAuthState;
  await ctx.redis.del(pendingKey(ctx, s.deviceId, s.integrationId));
  if (s.expiresAt <= Date.now())
    return { ok: false, message: 'This sign-in link has expired. Start again from the app.' };
  if (q.error)
    return {
      ok: false,
      message: q.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Google refused the sign-in.',
    };
  if (q.iss !== 'https://accounts.google.com')
    return { ok: false, message: 'The answer did not come from Google.' };
  if (!q.code || q.code.length > 2048) return { ok: false, message: 'Google did not return a code.' };
  const device = await ctx.prisma.device.findFirst({
    where: { id: s.deviceId, userId: s.userId, revokedAt: null },
  });
  if (!device) return { ok: false, message: 'This PC is no longer connected to your account.' };
  try {
    await runIntegrationRequest(ctx, { id: s.userId }, device, randomUUID(), {
      action: 'google_code',
      integrationId: s.integrationId,
      state: q.state,
      pendingRequestId: s.pendingRequestId,
      code: q.code,
    });
    return {
      ok: true,
      message: 'Signed in. You can go back to the app.',
      deviceId: device.id,
      integrationId: s.integrationId,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof IntegrationError ? err.message : 'Sign-in failed on the PC.',
    };
  }
}

export function isPrismaConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
