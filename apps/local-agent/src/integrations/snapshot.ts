import {
  authFailureFrom,
  baseName,
  composeName,
  connectorById,
  connectorFor,
  launchedIntegrationPackage,
  providerName,
  type IconRef,
} from '@pocket-agent/core';
import {
  IntegrationMirror,
  MAX_FRAME_BYTES,
  type ConnectionInfo,
  type IntegrationsSnapshotPayload,
} from '@pocket-agent/protocol';
import { identityKindFor, providerFor } from './accounts.js';
import type { IntegrationConfig, IntegrationsFile } from './config.js';
import type { McpGateway } from './gateway.js';
import { pcKeyInfo } from './pc-key.js';
import { effectivePolicy, isSensitive } from './policy.js';
import type { IntegrationStore } from './store.js';
import type { UpstreamStatus } from './upstream.js';
import type { Vault, VaultData } from './vault.js';

/**
 * The non-secret mirror of this PC's integrations that the server keeps for the app
 * (docs/mcp-integrations-ui-plan.md §2). Never secrets, never the command of a program on the PC,
 * never a URL's query or fragment; errors cut short (they are already redacted by the upstream).
 */

const clip = (text: string | undefined, max: number) =>
  text === undefined ? undefined : text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** origin + path only: a query string may carry a token. */
function shownUrl(config: IntegrationConfig): string | null {
  if (config.transport.type === 'stdio') return null;
  const u = new URL(config.transport.url);
  return clip(`${u.origin}${u.pathname}`, 300)!;
}

/** What the mirror needs from outside the config (Milestone 6). */
export interface MirrorExtras {
  /** A device sign-in is waiting for the user. */
  pendingDevice?: (id: string) => boolean;
  /** Validated server icons. */
  icons?: (id: string) => IconRef[] | undefined;
  /** Milestone 7: the verified account of a connection (display only). */
  identity?: (id: string) => IntegrationMirror['identity'];
  /** Milestone 7: per-provider settings (default account for reading, write gate). */
  providers?: IntegrationsFile['providers'];
}

const IDENTITY_KINDS = ['email', 'login', 'workspace', 'folders', 'server', 'none'] as const;

/** The Milestone 7 fields of a connection's mirror (all optional in the protocol). */
function accountFields(config: IntegrationConfig, extras: MirrorExtras): Partial<IntegrationMirror> {
  if (!config.connectionId) return {};
  const provider = providerFor(config);
  const id = extras.identity?.(config.id);
  const kind = (IDENTITY_KINDS as readonly string[]).includes(id?.kind ?? '')
    ? (id!.kind as (typeof IDENTITY_KINDS)[number])
    : identityKindFor(provider);
  const defaultId = extras.providers?.[provider]?.defaultConnectionId ?? null;
  return {
    connectionId: config.connectionId,
    provider,
    label: config.label ?? null,
    // The composed name lets older apps tell accounts apart; it carries the label, never the email.
    name: composeName(providerName(provider, baseName(config.name)), config.label ?? null).slice(0, 80),
    identity: id ?? { display: null, kind, verified: false },
    setup: config.setup
      ? { state: config.setup.state, expiresAt: config.setup.expiresAt }
      : { state: 'complete', expiresAt: null },
    connectionRevision: config.connectionRevision ?? 0,
    lastOkAt: config.lastOkAt ?? null,
    isDefault: defaultId !== null && defaultId === config.connectionId,
    ...(config.accountError !== undefined ? { accountError: config.accountError } : {}),
  };
}

/** The fields the protocol added in Milestone 7, to drop when an entry with them doesn't validate. */
const M7_FIELDS = [
  'connectionId',
  'provider',
  'label',
  'identity',
  'setup',
  'connectionRevision',
  'lastOkAt',
  'isDefault',
  'accountError',
] as const;

/**
 * Every entry is checked against the protocol before it is sent (Milestone 7): one malformed entry must never
 * make the server's schema reject — and the app show nothing of — the whole list. An entry that fails is sent
 * without its Milestone 7 fields; if it still fails, it is left out (and logged).
 */
export function validMirrors(
  mirrors: IntegrationMirror[],
  log?: (level: 'info' | 'warn', msg: string) => void,
): IntegrationMirror[] {
  const out: IntegrationMirror[] = [];
  for (const m of mirrors) {
    const full = IntegrationMirror.safeParse(m);
    if (full.success) {
      out.push(full.data);
      continue;
    }
    const reduced: Record<string, unknown> = { ...m };
    for (const f of M7_FIELDS) delete reduced[f];
    const fallback = IntegrationMirror.safeParse(reduced);
    if (fallback.success) {
      log?.('warn', `integration ${m.id}: account details left out of the mirror (did not validate)`);
      out.push(fallback.data);
    } else {
      log?.('warn', `integration ${String(m.id).slice(0, 40)}: left out of the mirror (did not validate)`);
    }
  }
  return out;
}

const hostOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
};

/** How the integration connects (plan M6 §2.7): no secrets, no codes, no raw server text. */
function connectionOf(
  config: IntegrationConfig,
  status: UpstreamStatus,
  stored: VaultData['integrations'][string] | undefined,
  extras: MirrorExtras,
): ConnectionInfo | undefined {
  if (config.transport.type === 'stdio') return undefined;
  const signal = status.authSignal ? authFailureFrom(status.authSignal) : null;
  const failure = signal ? { kind: signal.failure, scopes: signal.scopes.slice(0, 20) } : null;
  if (config.auth.kind === 'google') {
    return {
      kind: 'oauth',
      signIn: {
        method: 'code',
        host: 'accounts.google.com',
        signedIn: Boolean(stored?.google),
        account: stored?.google?.email ?? null,
        scopes: [],
        pending: false,
      },
      signInUnavailable: null,
      failure,
      serverDocs: null,
      checkedAt: null,
    };
  }
  if (!config.probe && !config.oauth) return undefined;
  const o = config.oauth;
  return {
    kind: config.probe?.kind ?? (o ? 'oauth' : 'unknown'),
    signIn: o
      ? {
          method: o.method,
          host: hostOf(o.issuer),
          signedIn: Boolean(stored?.oauth),
          account: stored?.oauth?.account ?? null,
          scopes: o.scopes.slice(0, 20),
          pending: extras.pendingDevice?.(config.id) ?? false,
        }
      : null,
    signInUnavailable: config.probe?.signInUnavailable ?? null,
    failure,
    serverDocs: config.probe?.serverDocs ?? null,
    checkedAt: config.probe?.checkedAt ?? null,
    ...(suggestedConnectorOf(config) ? { suggestedConnector: suggestedConnectorOf(config) } : {}),
    // M8.3: how sign-in was detected, whether "none" is still unproven, and the sticky first challenge.
    ...(config.probe?.detectedBy ? { detectedBy: config.probe.detectedBy } : {}),
    ...(config.probe?.provisional ? { provisional: true } : {}),
    ...(config.probe?.authRequiredSeenAt ? { authRequiredSeenAt: config.probe.authRequiredSeenAt } : {}),
    ...(o
      ? {
          clientSource:
            o.method === 'device' ? ('shared' as const) : o.registrationEndpoint ? ('dcr' as const) : null,
        }
      : {}),
  };
}

/**
 * The registry connector a custom remote server is (exact host, Pocket Agent's own sign-in), so the app can offer to
 * switch it (M8.2). Only reported: nothing about the stored connection changes until the owner converts it.
 */
export function suggestedConnectorOf(config: IntegrationConfig): string | null {
  if (config.template !== 'remote' || config.transport.type === 'stdio') return null;
  const known = connectorFor({ url: config.transport.url });
  const def = known ? connectorById(known.id) : null;
  return def?.auth.some((x) => x.kind === 'managed') ? def.id : null;
}

export function mirrorOf(
  config: IntegrationConfig,
  status: UpstreamStatus,
  vault: VaultData | null,
  extras: MirrorExtras = {},
): IntegrationMirror {
  const stored = vault?.integrations[config.id];
  const transport = config.transport;
  const packageId =
    transport.type === 'stdio' ? launchedIntegrationPackage(transport.command, transport.args) : undefined;
  // The live list, or the last one known (an earlier connection, or saved by an earlier run).
  const tools = (status.tools ?? status.lastTools ?? []).slice(0, 300).map((t) => ({
    name: t.name.slice(0, 128),
    ...(t.title ? { title: clip(t.title, 200)! } : {}),
    ...(t.description ? { description: clip(t.description, 300)! } : {}),
    policy: effectivePolicy(config, t),
    sensitive: isSensitive(config, t),
    readOnly: t.annotations?.readOnlyHint === true,
    changed: config.changedTools.includes(t.name),
  }));
  return {
    id: config.id,
    name: config.name,
    template: config.template,
    origin: config.origin,
    trust: config.trust,
    enabled: config.enabled,
    transport: config.transport.type,
    url: shownUrl(config),
    ...(packageId ? { packageId } : {}),
    agents: config.agents,
    auth: config.auth.kind,
    google:
      config.auth.kind === 'google'
        ? {
            signedIn: Boolean(stored?.google),
            email: stored?.google?.email ?? null,
            mode: config.auth.mode ?? (stored?.google && !stored.google.managed ? 'custom' : 'managed'),
          }
        : null,
    secrets: config.secrets.map((s) => ({ name: s.name, set: stored?.secrets[s.name] !== undefined })),
    status: {
      state: config.enabled ? status.state : 'disabled',
      error: status.error ? clip(status.error, 300)! : null,
      protocolVersion: status.protocolVersion ?? null,
      checkedAt: status.connectedAt ? new Date(status.connectedAt).toISOString() : null,
    },
    tools,
    ...(config.template === 'gmail' && config.auth.kind === 'google' ? { canSendEmail: true } : {}),
    ...((): Partial<IntegrationMirror> => {
      const connection = connectionOf(config, status, stored, extras);
      const icons = extras.icons?.(config.id);
      return {
        ...(connection ? { connection } : {}),
        ...(icons?.length ? { icons: icons.slice(0, 3) } : {}),
      };
    })(),
    ...accountFields(config, extras),
  };
}

/** Leaves room in a 256 KB frame for the envelope. */
const BUDGET = MAX_FRAME_BYTES - 16 * 1024;

export async function buildSnapshot(deps: {
  store: IntegrationStore;
  vault: Vault;
  gateway: McpGateway;
  extras?: MirrorExtras;
  log?: (level: 'info' | 'warn', msg: string) => void;
}): Promise<IntegrationsSnapshotPayload> {
  const file = await deps.store.read();
  const vault = await deps.vault.read().catch(() => null);
  const extras: MirrorExtras = {
    identity: (id) => deps.gateway.identityInfo(id),
    providers: file.providers,
    ...deps.extras,
  };
  // Each connection as stored now (its revision, label, settings), with the gateway's live status. The gateway's own
  // copy can trail the file after a write (a Test's "last worked", a sign-out's touch, a CLI change); a mirror built
  // from it would hand the app an old revision, and its next guarded change would be refused as stale.
  const stored = new Map(file.integrations.map((c) => [c.id, c]));
  const integrations = validMirrors(
    deps.gateway
      .parts()
      .map(({ config, status }) => mirrorOf(stored.get(config.id) ?? config, status, vault, extras)),
    deps.log,
  ).slice(0, 50);
  const migrated = file.integrations.some((c) => c.connectionId);
  const snapshot: IntegrationsSnapshotPayload = {
    revision: file.revision,
    integrations,
    key: await pcKeyInfo(deps.vault),
    phoneChanges: file.phoneChanges,
    ...(migrated
      ? {
          providers: Object.fromEntries(
            Object.entries(file.providers).map(([k, v]) => [
              k,
              { defaultConnectionId: v.defaultConnectionId, writesAsk: v.writesAsk },
            ]),
          ),
          defaultsRevision: file.defaultsRevision,
        }
      : {}),
  };
  // Too big for one message: drop tool descriptions, then cap the tool lists.
  if (JSON.stringify(snapshot).length > BUDGET) {
    for (const i of snapshot.integrations) for (const t of i.tools) delete t.description;
  }
  if (JSON.stringify(snapshot).length > BUDGET) {
    for (const i of snapshot.integrations) i.tools = i.tools.slice(0, 50);
  }
  return snapshot;
}
