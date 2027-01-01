import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  checkLaunch,
  HANDLE_TTL_MS,
  LAUNCH_TTL_MS,
  catalogV1,
  connectorById,
  connectorFor,
  catalogV2,
  checkIconBytes,
  findConnection,
  isPendingSetup,
  providerOf,
  setupExpired,
} from '@pocket-agent/core';
import {
  BackendToAgent,
  ConnectionId,
  createEvent,
  IntegrationKeyInfo,
  IntegrationMirror,
  INTEGRATIONS_AGENT_VERSION,
  INTEGRATIONS_V2_AGENT_VERSION,
  INTEGRATIONS_V3_AGENT_VERSION,
  INTEGRATIONS_V4_AGENT_VERSION,
  managedGoogleSupported,
  ProviderKey,
  ProviderSettings,
  versionBelow,
  type IntegrationAction,
  type IntegrationResultPayload,
  type IntegrationsResponse,
  type IntegrationsResponseV2,
  type IntegrationsSnapshotPayload,
} from '@pocket-agent/protocol';
import { z } from 'zod';
import { redisKey, type AppContext } from '../context.js';
import { deviceIdsOf } from '../db/lookups.js';
import { rawDate } from '../db/raw.js';
import { askPc, pcOnline } from '../devices/ask-pc.js';
import { Prisma, type Device } from '../generated/prisma/client.js';
import { audit, type AuditAction } from '../lib/audit.js';
import { notify, type NotifyServices } from '../notifications/service.js';
import { notifyUser } from '../realtime/bus.js';
import { registryIcon } from './connector-identities.js';
import { sha256Hex, verifyCallbackBinding, verifyCompletion } from './oauth-binding.js';
import { codeHash, exchangeKey, managedGoogleClient, type GoogleExchangeTicket } from './google-broker.js';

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
const MANAGED_GOOGLE_AGENT_VERSION = '3.5.3';

/** Catalog v1, built from the registry: exactly what every app has always received (golden test). */
export const CATALOG: IntegrationsResponse['catalog'] = catalogV1();

/** What the server keeps of a PC's snapshot (Device.integrations). Never secrets. */
const StoredMirror = z.object({
  phoneChanges: z.boolean(),
  integrations: z.array(IntegrationMirror),
  /** Milestone 7 (PCs from 3.4.0). */
  providers: z.record(ProviderKey, ProviderSettings).optional(),
  defaultsRevision: z.number().int().nonnegative().optional(),
});
type StoredMirror = z.infer<typeof StoredMirror>;

export function storedMirror(device: Pick<Device, 'integrations'>): StoredMirror {
  return StoredMirror.catch({ phoneChanges: true, integrations: [] }).parse(device.integrations ?? {});
}

/** Milestone 7: the PC can hold several connections per provider. */
export const supportsMultiAccount = (device: Pick<Device, 'agentVersion'>) =>
  !versionBelow(device.agentVersion, INTEGRATIONS_V3_AGENT_VERSION);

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
  const device = await ctx.prisma.device.findUnique({
    where: { id: from.id },
    select: { id: true, userId: true, name: true, revokedAt: true, integrationKey: true },
  });
  if (!device || device.revokedAt) return;
  const stored = StoredKey.safeParse(device.integrationKey);
  const keyChanged = Boolean(snap.key && (!stored.success || stored.data.keyId !== snap.key.keyId));
  const data: Prisma.DeviceUpdateManyMutationInput = {
    integrations: {
      phoneChanges: snap.phoneChanges,
      integrations: snap.integrations,
      ...(snap.providers ? { providers: snap.providers } : {}),
      ...(snap.defaultsRevision !== undefined ? { defaultsRevision: snap.defaultsRevision } : {}),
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

/** A security notice in the app (never a push): only for what the owner must act on, e.g. a PC key to verify. */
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
 * The app's view of a PC's integrations. Pending connections ("Add account" not finished, Milestone 7) are
 * listed only for apps that ask for them (`includePending`; older apps would show them as ordinary
 * integrations), and never once their 24 hours are over — even while the PC is offline and hasn't removed
 * them yet.
 */
export function integrationsView(
  device: Device,
  online: boolean,
  opts: {
    includePending?: boolean;
    now?: number;
    managedGoogleConfigured?: boolean;
    /** Apps that ask for catalog v2 (`?catalog=2`); others always get v1. */
    catalog?: { version: 2; flags: Readonly<Record<string, boolean>>; boundCompletionRequired: boolean };
  } = {},
): IntegrationsResponse | IntegrationsResponseV2 {
  const supported = !versionBelow(device.agentVersion, INTEGRATIONS_AGENT_VERSION);
  const mirror = storedMirror(device);
  const now = opts.now ?? Date.now();
  const integrations = mirror.integrations.filter(
    (i) => !setupExpired(i, now) && (opts.includePending === true || !isPendingSetup(i)),
  );
  const multiAccount = supportsMultiAccount(device);
  const key = StoredKey.safeParse(device.integrationKey);
  const managedGoogle = managedGoogleAvailable(device, opts.managedGoogleConfigured === true);
  const view: IntegrationsResponse = {
    supported,
    online,
    revision: device.integrationsRevision,
    updatedAt: device.integrationsUpdatedAt?.toISOString() ?? null,
    phoneChanges: mirror.phoneChanges,
    integrations: integrations.map((i) => {
      const icon = registryIcon({
        // Only known connector templates are identities. The generic remote template is shared.
        connectorId: connectorFor(i)?.id,
        url: i.url,
        provider: i.provider,
        packageId: i.packageId,
        name: i.name,
      });
      return icon ? { ...i, registryIcon: icon } : i;
    }),
    multiAccount,
    managedGoogle,
    managed: { google: managedGoogle },
    ...(multiAccount && mirror.providers ? { providers: mirror.providers } : {}),
    ...(multiAccount && mirror.defaultsRevision !== undefined
      ? { defaultsRevision: mirror.defaultsRevision }
      : {}),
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
  if (opts.catalog?.version !== 2) return view;
  return {
    ...view,
    catalogVersion: 2,
    catalog: catalogV2({
      flags: opts.catalog.flags,
      boundCompletionRequired: opts.catalog.boundCompletionRequired,
      agentVersion: device.agentVersion,
    }),
  };
}

/** The server switches of catalog connectors (Milestone 8), by switch name. */
export const catalogFlags = (env: Services['env']): Readonly<Record<string, boolean>> => ({
  CATALOG_GOOGLE_CALENDAR: env.CATALOG_GOOGLE_CALENDAR,
  CATALOG_GOOGLE_SEARCH_CONSOLE: env.CATALOG_GOOGLE_SEARCH_CONSOLE,
  CATALOG_FIREBASE_FIRESTORE: env.CATALOG_FIREBASE_FIRESTORE,
});

/**
 * May this PC be asked to add, or convert to, a switched registry connector (Milestone 8.2)? Only while its server
 * switch is on and bound completion is required (the v3 release gate), and only on 3.6.0+ PCs.
 */
export function connectorGate(
  ctx: Pick<Services, 'env'>,
  device: Pick<Device, 'agentVersion'>,
  connectorId: string,
) {
  const def = connectorById(connectorId);
  const flag = def?.catalog?.flag;
  const on = flag !== undefined && catalogFlags(ctx.env)[flag] === true;
  if (!def || !on || !ctx.env.OAUTH_BOUND_COMPLETION_REQUIRED) {
    throw new IntegrationError(409, 'not_available', 'This isn’t available yet.');
  }
  // The connector's own minimum (a built-in server needs the PC version that has it), never below v4's.
  const own = def.catalog?.agentVersion;
  const needs =
    own && !versionBelow(own, INTEGRATIONS_V4_AGENT_VERSION) ? own : INTEGRATIONS_V4_AGENT_VERSION;
  if (versionBelow(device.agentVersion, needs)) {
    throw new IntegrationError(
      409,
      'agent_outdated',
      `${def.name} needs Pocket Agent ${needs} or newer on the PC. Run pocket-agent update there.`,
    );
  }
  return def;
}

/** Managed Google sign-in can be used with this PC (the server's configuration is passed in). */
export function managedGoogleAvailable(
  device: Pick<Device, 'platform' | 'agentVersion'>,
  serverConfigured: boolean,
): boolean {
  return (
    serverConfigured &&
    managedGoogleSupported(device.platform) &&
    !versionBelow(device.agentVersion, MANAGED_GOOGLE_AGENT_VERSION)
  );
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
  unexpected_host: [422, 'unexpected_host'],
  not_supported: [409, 'not_supported'],
  failed: [502, 'failed'],
  delivery_unknown: [502, 'delivery_unknown'],
  duplicate_account: [409, 'duplicate_account'],
  account_mismatch: [409, 'account_mismatch'],
  label_taken: [409, 'label_taken'],
  setup_expired: [410, 'setup_expired'],
  setup_incomplete: [409, 'setup_incomplete'],
  use_connector: [409, 'use_connector'],
};

/** Milestone 7 actions need PC agent 3.4.0+. */
export function requireV3(device: Device): void {
  if (!supportsMultiAccount(device)) {
    throw new IntegrationError(
      409,
      'not_supported',
      `Several accounts per integration need Pocket Agent ${INTEGRATIONS_V3_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
    );
  }
}

/** One connection a request is about: its handle (every PC) and, for 3.4.0+ PCs, its connection id. */
export interface ConnectionTarget {
  integrationId: string;
  connectionId?: string;
  /** The server's mirror of it, when known. */
  mirror?: IntegrationMirror;
}

/**
 * Resolves the `:iid` of a route: a connection id (UUID, Milestone 7 apps) or a handle (every app). A UUID must
 * be in the mirror; a handle not in it is passed on so the PC answers as before. A pending connection past its
 * 24 hours is refused here too (the PC removes it when it is back online).
 */
export function connectionTarget(device: Device, ref: string, now = Date.now()): ConnectionTarget {
  const mirror = storedMirror(device);
  const found = findConnection(mirror.integrations, ref);
  if (!found) {
    if (ConnectionId.safeParse(ref).success) throw new IntegrationError(404, 'not_found', 'Not found');
    return { integrationId: ref };
  }
  if (setupExpired(found, now))
    throw new IntegrationError(410, 'setup_expired', 'This setup took longer than 24 hours and was removed.');
  return {
    integrationId: found.id,
    ...(supportsMultiAccount(device) && found.connectionId ? { connectionId: found.connectionId } : {}),
    mirror: found,
  };
}

/** The `integrationId` (+ `connectionId` for 3.4.0+ PCs) fields of an action for a target. */
export const targetFields = (t: ConnectionTarget) => ({
  integrationId: t.integrationId,
  ...(t.connectionId ? { connectionId: t.connectionId } : {}),
});

/** The provider of a known connection (Milestone 7 pre-checks; the PC decides). */
export const providerOfTarget = (t: ConnectionTarget) => (t.mirror ? providerOf(t.mirror) : null);

export interface Revisions {
  /** PC-wide revision (every PC). */
  ifRevision?: number;
  /** One connection's revision (3.4.0+ PCs; ignored by older ones, which then need `ifRevision`). */
  ifConnectionRevision?: number;
}

/** Sends one request to the PC and waits for its answer (the PC checks and applies it). */
export async function askPcIntegration(
  ctx: Services,
  device: Device,
  requestId: string,
  request: IntegrationAction,
  revisions: Revisions = {},
): Promise<IntegrationResultPayload & { ok: true }> {
  const { ifRevision } = revisions;
  // Only 3.4.0+ PCs compare a connection's own revision; an older PC must not get a request it can't check.
  const ifConnectionRevision = supportsMultiAccount(device) ? revisions.ifConnectionRevision : undefined;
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
      {
        requestId,
        deviceId: device.id,
        ...(ifRevision !== undefined ? { ifRevision } : {}),
        ...(ifConnectionRevision !== undefined ? { ifConnectionRevision } : {}),
        request,
      },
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

/**
 * What an audit entry may record of a request: names, switches, connection ids and labels — never values,
 * and never an account's email or login (plan M7 §5.2).
 */
export function auditMetadata(request: IntegrationAction): Prisma.InputJsonValue {
  const conn =
    'connectionId' in request && request.connectionId ? { connectionId: request.connectionId } : {};
  switch (request.action) {
    case 'add':
      return {
        template: request.template,
        ...(request.connection ? { newConnection: true, label: request.connection.label ?? null } : {}),
      };
    case 'add_remote':
      return {
        template: 'remote',
        origin: new URL(request.url).origin,
        ...(request.connection ? { newConnection: true, label: request.connection.label ?? null } : {}),
      };
    case 'update':
      return {
        integrationId: request.integrationId,
        ...conn,
        ...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
        ...(request.agents !== undefined ? { agents: request.agents } : {}),
        ...(request.tools ? { tools: request.tools } : {}),
        ...(request.label !== undefined ? { label: request.label } : {}),
      };
    case 'secret_set':
      return { integrationId: request.integrationId, ...conn, secretName: request.secretName };
    case 'copy_policies':
      return {
        integrationId: request.integrationId,
        ...conn,
        fromIntegrationId: request.fromIntegrationId,
        fromConnectionId: request.fromConnectionId,
      };
    case 'complete_setup':
      return { integrationId: request.integrationId, ...conn, label: request.label };
    case 'set_default':
      return { provider: request.provider, connectionId: request.connectionId };
    case 'convert_to_connector':
      return { integrationId: request.integrationId, ...conn, connector: request.connector };
    default:
      return 'integrationId' in request ? { integrationId: request.integrationId, ...conn } : {};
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
  probe: 'integration.tested',
  oauth_device_start: 'integration.signin_started',
  oauth_start: 'integration.signin_started',
  oauth_code: 'integration.signin_completed',
  oauth_cancel: 'integration.signin_cancelled',
  oauth_signout: 'integration.signed_out',
  copy_policies: 'integration.changed',
  complete_setup: 'integration.setup_completed',
  set_default: 'integration.default_changed',
  gmail_send: 'integration.email_sent',
  convert_to_connector: 'integration.changed',
};

/**
 * Runs a request for the user: PC answer and audit entry. No notification: the owner made this change in the app
 * themselves (every one is in the audit log).
 */
export async function runIntegrationRequest(
  ctx: Services,
  user: { id: string },
  device: Device,
  requestId: string,
  request: IntegrationAction,
  revisions: Revisions = {},
) {
  try {
    const answer = await askPcIntegration(ctx, device, requestId, request, revisions);
    await audit(ctx.prisma, {
      userId: user.id,
      actorType: 'user',
      actorId: user.id,
      action: AUDIT_ACTION[request.action],
      targetType: 'device',
      targetId: device.id,
      metadata: auditMetadata(request),
    });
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
  // Only the key that is still current is verified (compare-and-set on the stored key; a raw update,
  // because it matches a field inside the JSON).
  const now = rawDate(new Date());
  const r = (await ctx.prisma.$runCommandRaw({
    update: 'devices',
    updates: [
      {
        q: { _id: device.id, 'integrationKey.keyId': input.keyId },
        u: { $set: { integrationKeyVerifiedAt: now, integrationKeyVerifiedBy: user.id, updatedAt: now } },
      },
    ],
  })) as { n?: number };
  if (!r.n) throw new IntegrationError(409, 'key_changed', "This PC's key changed: compare the new code.");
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
  managed?: { clientId: string; nonce: string };
  /** Google (M3/M4 callback) or any provider (M6 callback); records from before M6 have none = google. */
  kind?: 'google' | 'oauth';
  userId: string;
  deviceId: string;
  integrationId: string;
  /** Milestone 7 (3.4.0+ PCs): the connection the sign-in is for. */
  connectionId?: string;
  pendingRequestId: string;
  createdAt: number;
  expiresAt: number;
  /** Bound completion (M8.4): SHA-256 of the starting app's secret, and of the launch's browser cookie. */
  completionHash?: string;
  bindingHash?: string;
}

const stateKey = (ctx: Pick<AppContext, 'env'>, state: string) => redisKey(ctx, 'oauth-state', state);
/** One pending sign-in per connection: by connection id where known (3.4.0+), else by handle. */
const pendingKey = (ctx: Pick<AppContext, 'env'>, deviceId: string, connection: string) =>
  redisKey(ctx, 'oauth-pending', `${deviceId}:${connection}`);
const pendingRef = (t: Pick<ConnectionTarget, 'integrationId' | 'connectionId'>) =>
  t.connectionId ?? t.integrationId;

export function callbackUrl(
  ctx: Pick<AppContext, 'env'>,
  kind: 'google' | 'oauth' = 'google',
): string | null {
  return ctx.env.PUBLIC_API_URL
    ? new URL(`/integrations/${kind}/callback`, ctx.env.PUBLIC_API_URL).toString()
    : null;
}

/** Milestone 6 actions need PC agent 3.2.0+. */
export function requireV2(device: Device): void {
  if (versionBelow(device.agentVersion, INTEGRATIONS_V2_AGENT_VERSION)) {
    throw new IntegrationError(
      409,
      'agent_outdated',
      `This needs Pocket Agent ${INTEGRATIONS_V2_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
    );
  }
}

/** A device sign-in (M6): the PC answers with the code to show; it polls the provider itself. */
export async function startDeviceSignIn(
  ctx: Services,
  user: { id: string },
  device: Device,
  target: ConnectionTarget,
  requestId: string,
) {
  requireV2(device);
  const answer = await runIntegrationRequest(ctx, user, device, requestId, {
    action: 'oauth_device_start',
    ...targetFields(target),
  });
  if (!answer.device) throw new IntegrationError(502, 'failed', 'The PC did not return a sign-in code.');
  return { revision: answer.revision, integration: answer.integration ?? null, device: answer.device };
}

/** A browser sign-in with any provider (M6): same state rules as Google, generic callback. */
export function startOAuthSignIn(
  ctx: Services,
  user: { id: string },
  device: Device,
  target: ConnectionTarget,
  requestId: string,
  completionHash?: string,
): Promise<SignInStart> {
  requireV2(device);
  return startSignIn(ctx, user, device, target, requestId, 'oauth', undefined, completionHash);
}

export function startGoogleSignIn(
  ctx: Services,
  user: { id: string },
  device: Device,
  target: ConnectionTarget,
  requestId: string,
  mode: 'managed' | 'custom' = 'custom',
  completionHash?: string,
): Promise<SignInStart> {
  if (mode === 'managed' && versionBelow(device.agentVersion, MANAGED_GOOGLE_AGENT_VERSION)) {
    throw new IntegrationError(
      409,
      'not_supported',
      `Managed Gmail sign-in needs Pocket Agent ${MANAGED_GOOGLE_AGENT_VERSION} or newer on the PC. Run \`pocket-agent update\` there.`,
    );
  }
  if (mode === 'managed' && !managedGoogleSupported(device.platform)) {
    throw new IntegrationError(
      409,
      'not_supported',
      'Pocket Agent sign-in with Google needs a Windows PC for now, where Google tokens are kept in Windows secure storage.',
    );
  }
  // PCs before 3.6.0 always ask Gmail's scope for managed sign-in, whatever the connection is (found with the real
  // 3.5.7 agent, M8.2 review): only Gmail connections get managed sign-in there, so no consent screen ever asks for
  // Gmail access on behalf of another service (e.g. a converted Google Calendar after a rollback).
  if (
    mode === 'managed' &&
    versionBelow(device.agentVersion, INTEGRATIONS_V4_AGENT_VERSION) &&
    providerOfTarget(target) !== 'gmail'
  ) {
    throw new IntegrationError(
      409,
      'agent_outdated',
      `Signing in to this service with Pocket Agent needs Pocket Agent ${INTEGRATIONS_V4_AGENT_VERSION} or newer on the PC. Run pocket-agent update there.`,
    );
  }
  const managed =
    mode === 'managed'
      ? { clientId: managedGoogleClient(ctx).clientId, nonce: randomBytes(32).toString('base64url') }
      : undefined;
  return startSignIn(ctx, user, device, target, requestId, 'google', managed, completionHash);
}

async function startSignIn(
  ctx: Services,
  user: { id: string },
  device: Device,
  target: ConnectionTarget,
  requestId: string,
  kind: 'google' | 'oauth',
  managed?: { clientId: string; nonce: string },
  completionHash?: string,
): Promise<SignInStart> {
  // Bound completion (M8.4): once required, only apps that complete their sign-ins themselves may start one.
  if (ctx.env.OAUTH_BOUND_COMPLETION_REQUIRED && !completionHash) {
    throw new IntegrationError(409, 'app_outdated', 'Update the Pocket Agent app to sign in.');
  }
  const redirectUri =
    callbackUrl(ctx, kind) ??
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
    ...(managed ? { managed } : {}),
    kind,
    userId: user.id,
    deviceId: device.id,
    integrationId: target.integrationId,
    ...(target.connectionId ? { connectionId: target.connectionId } : {}),
    pendingRequestId,
    createdAt: now,
    expiresAt: now + OAUTH_TTL_S * 1000,
    ...(completionHash ? { completionHash } : {}),
  };
  // One pending sign-in per connection: a new start invalidates the previous state (of that connection only).
  const previous = await ctx.redis.getset(pendingKey(ctx, device.id, pendingRef(target)), state);
  if (previous) await ctx.redis.del(stateKey(ctx, previous));
  await ctx.redis.expire(pendingKey(ctx, device.id, pendingRef(target)), OAUTH_TTL_S);
  await ctx.redis.set(stateKey(ctx, state), JSON.stringify(record), 'EX', OAUTH_TTL_S);
  try {
    const answer = await runIntegrationRequest(ctx, user, device, requestId, {
      action: kind === 'google' ? 'google_start' : 'oauth_start',
      ...targetFields(target),
      state,
      pendingRequestId,
      redirectUri,
      ...(managed ? { managed } : {}),
    });
    if (!answer.authUrl) throw new IntegrationError(502, 'failed', 'The PC did not return a sign-in page.');
    const expiresAt = new Date(record.expiresAt).toISOString();
    if (!completionHash) return { authUrl: answer.authUrl, expiresAt };
    // Bound: the app never sees the provider's URL, only a one-time launch link (Layer 1).
    const token = random256();
    await ctx.redis.set(
      launchKey(ctx, token),
      JSON.stringify({ state, authUrl: answer.authUrl, expiresAt: Date.now() + LAUNCH_TTL_MS }),
      'PX',
      LAUNCH_TTL_MS,
    );
    const launchUrl = new URL('/integrations/oauth/launch', redirectUri);
    launchUrl.searchParams.set('t', token);
    return { launchUrl: launchUrl.toString(), expiresAt };
  } catch (err) {
    await ctx.redis.del(stateKey(ctx, state));
    throw err;
  }
}

/**
 * Google's redirect. The state is taken atomically (a second use finds nothing), its expiry and
 * issuer checked, the PC still owned and not revoked; only then is the code relayed to that PC.
 */
export function completeGoogleSignIn(
  ctx: Services,
  q: { state?: string; code?: string; iss?: string; error?: string },
  cookie?: string,
): Promise<CallbackResult> {
  return completeSignIn(ctx, q, 'google', cookie);
}

/** Any provider's redirect (M6): same rules; the PC checks `iss` against the issuer it used. */
export function completeOAuthSignIn(
  ctx: Services,
  q: { state?: string; code?: string; iss?: string; error?: string },
  cookie?: string,
): Promise<CallbackResult> {
  return completeSignIn(ctx, q, 'oauth', cookie);
}

/** A start's answer: the provider's page (older apps, while allowed) or a one-time launch link (bound). */
export type SignInStart = { authUrl?: string; launchUrl?: string; expiresAt: string };

/** The callback's outcome: a result page, or (bound flow) the destination disclosure to confirm. */
export type CallbackResult = {
  ok: boolean;
  message: string;
  deviceId?: string;
  integrationId?: string;
  disclosure?: Disclosure;
};

// ---------------------------------------------------------------- bound completion (M8.1 addendum v3, M8.4)

/** Keys of the bound flow: always by SHA-256 of the random value, so a Redis dump reveals no usable link. */
const launchKey = (ctx: Pick<AppContext, 'env'>, token: string) =>
  redisKey(ctx, 'oauth-launch', sha256Hex(token));
const confirmKey = (ctx: Pick<AppContext, 'env'>, id: string) =>
  redisKey(ctx, 'oauth-confirm', sha256Hex(id));
const handleKey = (ctx: Pick<AppContext, 'env'>, handle: string) =>
  redisKey(ctx, 'oauth-handle', sha256Hex(handle));
const random256 = () => randomBytes(32).toString('base64url');
const RANDOM_256 = /^[A-Za-z0-9_-]{43}$/;

interface BoundResult {
  /** The callback's state (single use, already consumed). */
  s: OAuthState;
  state: string;
  code: string;
  iss?: string;
  createdAt: number;
}

/** "m•••@example.com": enough for the owner to recognise their own account, nothing more. */
function maskEmail(email: string | null | undefined): string {
  if (!email) return 'a Pocket Agent account';
  const [name = '', domain = ''] = email.split('@');
  return `${name.slice(0, 1)}•••@${domain}`;
}

/**
 * The one-time launch link (60 s): binds the sign-in to the browser that opens it with a host-only cookie, then
 * goes to the provider. Null: unknown, used or expired link (nothing set).
 */
export async function launchSignIn(
  ctx: Services,
  token: string,
): Promise<{ cookie: string; location: string } | null> {
  if (!RANDOM_256.test(token)) return null;
  const raw = await ctx.redis.getdel(launchKey(ctx, token));
  if (!raw) return null;
  const launch = JSON.parse(raw) as { state: string; authUrl: string; expiresAt: number };
  if (!checkLaunch({ expiresAt: launch.expiresAt, usedAt: null }, Date.now()).ok) return null;
  const stateRaw = await ctx.redis.get(stateKey(ctx, launch.state));
  if (!stateRaw) return null;
  const s = JSON.parse(stateRaw) as OAuthState;
  if (!s.completionHash || s.bindingHash) return null;
  const cookie = random256();
  s.bindingHash = sha256Hex(cookie);
  await ctx.redis.set(stateKey(ctx, launch.state), JSON.stringify(s), 'KEEPTTL');
  return { cookie, location: launch.authUrl };
}

/** What the callback page shows before anything is connected (Layer 3): whose account and which PC. */
export interface Disclosure {
  confirmId: string;
  account: string;
  pc: string;
  service: string;
}

/**
 * The provider's redirect in the bound flow: C2 (the browser that launched it), then the destination disclosure.
 * Nothing is relayed to any PC here; the code waits under a single-use confirmation id (120 s).
 */
async function boundCallback(
  ctx: Services,
  s: OAuthState,
  q: { state: string; code: string; iss?: string },
  cookie: string | undefined,
  device: Device,
): Promise<{ ok: false; message: string } | { ok: true; message: string; disclosure: Disclosure }> {
  if (!verifyCallbackBinding(cookie, s.bindingHash ?? null).ok) {
    return {
      ok: false,
      message:
        'This sign-in was finished in a different browser than the one Pocket Agent opened, so nothing was connected. Start again from the app.',
    };
  }
  const user = await ctx.prisma.user.findUnique({ where: { id: s.userId }, select: { email: true } });
  const confirmId = random256();
  const pending: BoundResult = {
    s,
    state: q.state,
    code: q.code,
    ...(q.iss !== undefined ? { iss: q.iss } : {}),
    createdAt: Date.now(),
  };
  await ctx.redis.set(confirmKey(ctx, confirmId), JSON.stringify(pending), 'PX', HANDLE_TTL_MS);
  const mirror = storedMirror(device).integrations.find((i) => i.id === s.integrationId);
  return {
    ok: true,
    message: '',
    disclosure: {
      confirmId,
      account: maskEmail(user?.email),
      pc: device.name,
      service: mirror?.name ?? (s.kind === 'oauth' ? 'this service' : 'Google'),
    },
  };
}

/**
 * The owner confirmed (or cancelled) on the disclosure page, in the same browser (C2 again). Confirm: a single-use
 * handle (120 s) for the fixed app return address. Cancel, or anything wrong: nothing is kept.
 */
export async function confirmSignIn(
  ctx: Services,
  confirmId: string,
  cookie: string | undefined,
  cancel: boolean,
): Promise<{ ok: true; handle: string } | { ok: false; message: string }> {
  if (!RANDOM_256.test(confirmId)) return { ok: false, message: 'This sign-in link is not valid.' };
  const raw = await ctx.redis.getdel(confirmKey(ctx, confirmId));
  if (!raw)
    return { ok: false, message: 'This sign-in expired or was already used. Start again from the app.' };
  const pending = JSON.parse(raw) as BoundResult;
  if (!verifyCallbackBinding(cookie, pending.s.bindingHash ?? null).ok) {
    return {
      ok: false,
      message: 'This sign-in was started in a different browser, so nothing was connected.',
    };
  }
  if (cancel) return { ok: false, message: 'Cancelled. Nothing was connected.' };
  const handle = random256();
  await ctx.redis.set(
    handleKey(ctx, handle),
    JSON.stringify({ ...pending, createdAt: Date.now() }),
    'PX',
    HANDLE_TTL_MS,
  );
  return { ok: true, handle };
}

/**
 * The starting app completes the sign-in (K1–K4 on the server, never trusted to the app or the PC). The handle is
 * consumed by any attempt. Only now is the code relayed to the PC (and, for managed Google, the exchange ticket
 * created).
 */
export async function completeBoundSignIn(
  ctx: Services,
  user: { id: string },
  body: { handle: string; completionSecret: string },
): Promise<{ revision: number; integration: IntegrationMirror | null }> {
  const raw = await ctx.redis.getdel(handleKey(ctx, body.handle));
  const rec = raw ? (JSON.parse(raw) as BoundResult) : null;
  const device = rec
    ? await ctx.prisma.device.findFirst({
        where: { id: rec.s.deviceId, userId: rec.s.userId, revokedAt: null },
      })
    : null;
  const check = verifyCompletion({
    handle: rec ? { expiresAt: rec.createdAt + HANDLE_TTL_MS, usedAt: null } : null,
    sessionUserId: user.id,
    stateUserId: rec?.s.userId ?? '',
    secret: body.completionSecret,
    completionHash: rec?.s.completionHash ?? null,
    deviceOwned: device !== null,
    now: Date.now(),
  });
  if (!check.ok) {
    // Who tried and why (never the handle, secret or code).
    await audit(ctx.prisma, {
      userId: user.id,
      actorType: 'user',
      actorId: user.id,
      action: 'integration.refused',
      targetType: 'device',
      targetId: rec?.s.deviceId ?? null,
      metadata: { request: 'signin_complete', reason: check.reason },
    }).catch(() => undefined);
    if (check.reason === 'not_found' || check.reason === 'used' || check.reason === 'expired') {
      throw new IntegrationError(410, 'signin_expired', 'This sign-in expired or was already used.');
    }
    throw new IntegrationError(
      403,
      'signin_refused',
      'This sign-in was started from another account, app or PC.',
    );
  }
  const { s, state, code, iss } = rec!;
  try {
    if (s.managed) {
      const ticket: GoogleExchangeTicket = {
        ...s.managed,
        deviceId: s.deviceId,
        userId: s.userId,
        integrationId: s.integrationId,
        codeHash: codeHash(code),
      };
      await ctx.redis.set(exchangeKey(ctx, s.pendingRequestId), JSON.stringify(ticket), 'EX', 60);
    }
    const answer = await runIntegrationRequest(
      ctx,
      user,
      device!,
      randomUUID(),
      (s.kind ?? 'google') === 'google'
        ? { action: 'google_code', ...targetFields(s), state, pendingRequestId: s.pendingRequestId, code }
        : {
            action: 'oauth_code',
            ...targetFields(s),
            state,
            pendingRequestId: s.pendingRequestId,
            code,
            ...(iss !== undefined ? { iss } : {}),
          },
    );
    return { revision: answer.revision, integration: answer.integration ?? null };
  } finally {
    if (s.managed) await ctx.redis.del(exchangeKey(ctx, s.pendingRequestId));
  }
}

async function completeSignIn(
  ctx: Services,
  q: { state?: string; code?: string; iss?: string; error?: string },
  kind: 'google' | 'oauth',
  cookie?: string,
): Promise<CallbackResult> {
  if (!q.state || !/^[A-Za-z0-9_-]{43}$/.test(q.state))
    return { ok: false, message: 'This sign-in link is not valid.' };
  const raw = await ctx.redis.getdel(stateKey(ctx, q.state));
  if (!raw)
    return {
      ok: false,
      message: 'This sign-in link has expired or was already used. Start again from the app.',
    };
  const s = JSON.parse(raw) as OAuthState;
  await ctx.redis.del(pendingKey(ctx, s.deviceId, pendingRef(s)));
  // A state is only valid on the callback of the flow that made it.
  if ((s.kind ?? 'google') !== kind) return { ok: false, message: 'This sign-in link is not valid.' };
  if (s.expiresAt <= Date.now())
    return { ok: false, message: 'This sign-in link has expired. Start again from the app.' };
  if (q.error)
    return {
      ok: false,
      message:
        q.error === 'access_denied'
          ? 'Sign-in was cancelled.'
          : kind === 'google'
            ? 'Google refused the sign-in.'
            : 'The service refused the sign-in.',
    };
  if (kind === 'google' && q.iss !== 'https://accounts.google.com')
    return { ok: false, message: 'The answer did not come from Google.' };
  if (q.iss !== undefined && q.iss.length > 300)
    return { ok: false, message: 'This sign-in link is not valid.' };
  if (!q.code || q.code.length > 2048) return { ok: false, message: 'The service did not return a code.' };
  const device = await ctx.prisma.device.findFirst({
    where: { id: s.deviceId, userId: s.userId, revokedAt: null },
  });
  if (!device) return { ok: false, message: 'This PC is no longer connected to your account.' };
  // Bound completion: C2, then the destination disclosure; the code reaches the PC only when the app completes.
  if (s.completionHash) {
    return boundCallback(
      ctx,
      s,
      { state: q.state, code: q.code, ...(q.iss !== undefined ? { iss: q.iss } : {}) },
      cookie,
      device,
    );
  }
  try {
    if (s.managed) {
      const ticket: GoogleExchangeTicket = {
        ...s.managed,
        deviceId: s.deviceId,
        userId: s.userId,
        integrationId: s.integrationId,
        codeHash: codeHash(q.code),
      };
      await ctx.redis.set(exchangeKey(ctx, s.pendingRequestId), JSON.stringify(ticket), 'EX', 60);
    }
    await runIntegrationRequest(
      ctx,
      { id: s.userId },
      device,
      randomUUID(),
      kind === 'google'
        ? {
            action: 'google_code',
            ...targetFields(s),
            state: q.state,
            pendingRequestId: s.pendingRequestId,
            code: q.code,
          }
        : {
            action: 'oauth_code',
            ...targetFields(s),
            state: q.state,
            pendingRequestId: s.pendingRequestId,
            code: q.code,
            ...(q.iss !== undefined ? { iss: q.iss } : {}),
          },
    );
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
  } finally {
    if (s.managed) await ctx.redis.del(exchangeKey(ctx, s.pendingRequestId));
  }
}

// ---------------------------------------------------------------- server icons (M6 §3.4)

/** At most this many icons kept per PC (a misbehaving PC can't fill the database). */
const ICONS_PER_DEVICE = 200;

/**
 * Stores an icon a 3.2.0+ PC validated: re-checked here (hash, real image type, size), kept per PC and
 * content hash. Anything that doesn't check out is dropped silently (the app shows the generic icon).
 */
export async function storeIcon(
  ctx: Pick<AppContext, 'prisma'>,
  device: Pick<Device, 'id' | 'agentVersion'>,
  p: { sha256: string; mimeType: string; data: string },
): Promise<boolean> {
  if (versionBelow(device.agentVersion, INTEGRATIONS_V2_AGENT_VERSION)) return false;
  const bytes = Buffer.from(p.data, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== p.sha256) return false;
  const check = checkIconBytes(new Uint8Array(bytes), p.mimeType);
  if (!check.ok) return false;
  const exists = await ctx.prisma.integrationIcon.findUnique({
    where: { sha256_deviceId: { sha256: p.sha256, deviceId: device.id } },
    select: { sha256: true },
  });
  if (exists) return true;
  if ((await ctx.prisma.integrationIcon.count({ where: { deviceId: device.id } })) >= ICONS_PER_DEVICE)
    return false;
  await ctx.prisma.integrationIcon
    .create({
      data: {
        sha256: p.sha256,
        deviceId: device.id,
        mimeType: check.mimeType,
        size: bytes.length,
        data: bytes,
      },
    })
    .catch((err) => {
      if (!isPrismaConflict(err)) throw err;
    });
  return true;
}

/** An icon for its owner only: one of this user's PCs must have uploaded it. */
export async function iconFor(
  ctx: Pick<AppContext, 'prisma'>,
  userId: string,
  sha256: string,
): Promise<{ mimeType: string; data: Buffer } | null> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const icon = await ctx.prisma.integrationIcon.findFirst({
    where: { sha256, deviceId: { in: await deviceIdsOf(ctx.prisma, userId, { revokedAt: null }) } },
    select: { mimeType: true, data: true },
  });
  return icon ? { mimeType: icon.mimeType, data: Buffer.from(icon.data) } : null;
}

export function isPrismaConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
