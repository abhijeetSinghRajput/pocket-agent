import { authFailureFrom, type IconRef } from '@pocket-agent/core';
import type { ConnectionInfo, IntegrationMirror, IntegrationsSnapshotPayload } from '@pocket-agent/protocol';
import { MAX_FRAME_BYTES } from '@pocket-agent/protocol';
import type { IntegrationConfig } from './config.js';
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
  };
}

export function mirrorOf(
  config: IntegrationConfig,
  status: UpstreamStatus,
  vault: VaultData | null,
  extras: MirrorExtras = {},
): IntegrationMirror {
  const stored = vault?.integrations[config.id];
  const tools = (status.tools ?? []).slice(0, 300).map((t) => ({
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
    agents: config.agents,
    auth: config.auth.kind,
    google:
      config.auth.kind === 'google'
        ? { signedIn: Boolean(stored?.google), email: stored?.google?.email ?? null }
        : null,
    secrets: config.secrets.map((s) => ({ name: s.name, set: stored?.secrets[s.name] !== undefined })),
    status: {
      state: config.enabled ? status.state : 'disabled',
      error: status.error ? clip(status.error, 300)! : null,
      protocolVersion: status.protocolVersion ?? null,
      checkedAt: status.connectedAt ? new Date(status.connectedAt).toISOString() : null,
    },
    tools,
    ...((): Partial<IntegrationMirror> => {
      const connection = connectionOf(config, status, stored, extras);
      const icons = extras.icons?.(config.id);
      return {
        ...(connection ? { connection } : {}),
        ...(icons?.length ? { icons: icons.slice(0, 3) } : {}),
      };
    })(),
  };
}

/** Leaves room in a 256 KB frame for the envelope. */
const BUDGET = MAX_FRAME_BYTES - 16 * 1024;

export async function buildSnapshot(deps: {
  store: IntegrationStore;
  vault: Vault;
  gateway: McpGateway;
  extras?: MirrorExtras;
}): Promise<IntegrationsSnapshotPayload> {
  const file = await deps.store.read();
  const vault = await deps.vault.read().catch(() => null);
  const integrations = deps.gateway
    .parts()
    .map(({ config, status }) => mirrorOf(config, status, vault, deps.extras));
  const snapshot: IntegrationsSnapshotPayload = {
    revision: file.revision,
    integrations,
    key: await pcKeyInfo(deps.vault),
    phoneChanges: file.phoneChanges,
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
