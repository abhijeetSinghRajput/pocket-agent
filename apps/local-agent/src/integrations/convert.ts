import { connectorById, type ConnectorDefinition, type ManagedStrategy } from '@pocket-agent/core';
import type { IntegrationErrorCode } from '@pocket-agent/protocol';
import { providerFor, type Accounts } from './accounts.js';
import { IntegrationConfig, isPending } from './config.js';
import type { IntegrationStore } from './store.js';
import type { Vault } from './vault.js';

/**
 * Converting a custom remote server into its registry connector, in place (Milestone 8.2). Never automatic: only
 * the owner's explicit action (the app, or `pocket-agent mcp convert` on the PC) runs it.
 *
 * Kept: handle (`id`, so agents still see `pa_<id>`), connection id, name, label, agents, enabled state, origin,
 * creation date, tool policies, tool fingerprints, changed-tools list, last success, private-network setting.
 * Changed: template, provider, trust, auth, sensitive tools (the registry's are added), secrets, sign-in settings,
 * probe, account error, and the connection revision (+1). Nothing is created or removed.
 */

export class ConvertRefusal extends Error {
  constructor(
    readonly code: Extract<
      IntegrationErrorCode,
      'invalid' | 'not_supported' | 'not_found' | 'stale' | 'cli_only'
    >,
    message: string,
  ) {
    super(message);
  }
}

/** The fields a conversion may change; every other field of the record is kept exactly. */
export const CONVERSION_CHANGES = [
  'template',
  'provider',
  'trust',
  'auth',
  'sensitive',
  'secrets',
  'oauth',
  'probe',
  'accountError',
  'connectionRevision',
] as const;

/**
 * The connector to convert to, after every check (or `null`: it already is that connector, nothing to do).
 * `from`: who asks. The app may not change a connection added with the CLI.
 */
export function checkConversion(
  config: IntegrationConfig,
  connectorId: string,
  from: 'phone' | 'cli',
): ConnectorDefinition | null {
  const def = connectorById(connectorId);
  if (!def || def.kind !== 'service')
    throw new ConvertRefusal('invalid', 'Pocket Agent has no such connector');
  if (config.template === def.catalog?.template && providerFor(config) === def.id) return null;
  // Only connectors Pocket Agent signs in to itself (managed), with a catalog template the PC builds over HTTP.
  const managed = def.auth.find((x): x is ManagedStrategy => x.kind === 'managed');
  if (!managed || !def.catalog || def.template?.transport.type !== 'http' || !def.template.google) {
    throw new ConvertRefusal('not_supported', `${def.name} has no Pocket Agent sign-in to switch to`);
  }
  if (config.template !== 'remote' || config.transport.type !== 'http') {
    throw new ConvertRefusal(
      'invalid',
      'Only a custom remote server can be switched to a built-in connector',
    );
  }
  if (from === 'phone' && config.origin === 'cli') {
    throw new ConvertRefusal(
      'cli_only',
      'This connection was added on the PC: switch it there (pocket-agent mcp convert)',
    );
  }
  if (isPending(config)) throw new ConvertRefusal('invalid', 'Finish adding this connection first');
  if (config.pendingRestore)
    throw new ConvertRefusal('invalid', 'This connection is waiting to be verified again');
  // The exact official address (scheme, host and path): never a lookalike host or another path.
  const official = def.template.transport;
  if (official.type !== 'http' || config.transport.url !== official.url) {
    throw new ConvertRefusal('invalid', `This isn't ${def.name}'s server address`);
  }
  return def;
}

export interface ConvertDeps {
  store: IntegrationStore;
  vault: Vault;
  accounts?: Accounts;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/**
 * All or nothing (M8.2 review): this connection's own vault entry and verified identity (they belonged to the old
 * provider) are kept in memory and removed first; then the converted record is written together with the
 * Milestone 7 backup (`transactStrict`). If any of these steps fails, exactly what was removed is put back, so the
 * record, the backup, the vault and the identities are as before, and the error is thrown. Only a hard crash between
 * the removal and the write can leave the record unconverted without its old credential (fails safe: nothing leaks,
 * no wrong account is used; the owner pastes the token again). Returns the converted record.
 */
export async function convertToConnector(
  deps: ConvertDeps,
  config: IntegrationConfig,
  def: ConnectorDefinition,
): Promise<IntegrationConfig> {
  const t = def.template!;
  const oldProvider = providerFor(config);
  const identities = deps.accounts?.deps.identities;
  // Refuse a stale request before touching anything (checked again inside the write, against a race).
  const current = await deps.store.get(config.id);
  if (!current || current.connectionId !== config.connectionId) {
    throw new ConvertRefusal('not_found', 'No such integration on this PC');
  }
  if ((current.connectionRevision ?? 0) !== (config.connectionRevision ?? 0)) {
    throw new ConvertRefusal('stale', 'This connection changed meanwhile; reload and try again');
  }
  // What is removed, kept to be put back exactly (same entry, same position).
  const vaultEntries = (await deps.vault.read()).integrations;
  const vaultEntry = vaultEntries[config.id] ? structuredClone(vaultEntries[config.id]) : undefined;
  const vaultIndex = Object.keys(vaultEntries).indexOf(config.id);
  const idEntries = identities ? await identities.entries() : {};
  const idEntry = idEntries[config.id] ? structuredClone(idEntries[config.id]) : undefined;
  const idIndex = Object.keys(idEntries).indexOf(config.id);
  let vaultRemoved = false;
  let idRemoved = false;
  let writing = false;
  try {
    if (vaultEntry) {
      await deps.vault.removeIntegration(config.id);
      vaultRemoved = true;
    }
    if (idEntry && identities) {
      await identities.removeEntry(config.id);
      idRemoved = true;
    }
    writing = true;
    return await deps.store.transactStrict((file) => {
      const at = file.integrations.findIndex((i) => i.id === config.id);
      const prev = file.integrations[at];
      if (!prev || prev.connectionId !== config.connectionId) {
        throw new ConvertRefusal('not_found', 'No such integration on this PC');
      }
      if ((prev.connectionRevision ?? 0) !== (config.connectionRevision ?? 0)) {
        throw new ConvertRefusal('stale', 'This connection changed meanwhile; reload and try again');
      }
      const next = structuredClone(prev);
      next.template = def.catalog!.template;
      next.provider = def.id;
      next.trust = 'trusted';
      next.auth = { kind: 'google', scopes: [...(t.google?.scopes ?? [])] };
      next.sensitive = [...new Set([...prev.sensitive, ...(t.sensitive ?? [])])];
      next.secrets = [];
      delete next.oauth;
      delete next.probe;
      next.accountError = null;
      next.connectionRevision = (prev.connectionRevision ?? 0) + 1;
      const parsed = IntegrationConfig.parse(next);
      file.integrations[at] = parsed;
      // It stops being the old provider's default (the new provider's default follows the usual rules).
      const defaults = file.providers[oldProvider];
      if (defaults && prev.connectionId && defaults.defaultConnectionId === prev.connectionId) {
        defaults.defaultConnectionId = null;
        file.defaultsRevision += 1;
      }
      return parsed;
    });
  } catch (err) {
    if (idRemoved) {
      await identities!
        .restoreEntry(config.id, idEntry, idIndex)
        .catch((e: Error) =>
          deps.log?.('warn', `convert ${config.id}: identity not restored (${e.message})`),
        );
    }
    if (vaultRemoved) {
      await deps.vault
        .restoreIntegration(config.id, vaultEntry, vaultIndex)
        .catch((e: Error) =>
          deps.log?.('warn', `convert ${config.id}: credentials not restored (${e.message})`),
        );
    }
    // The backup describes the restored state again (its credential fingerprint and identity included).
    if (writing && (vaultRemoved || idRemoved)) {
      await deps.accounts
        ?.writeBackup(await deps.store.read())
        .catch((e: Error) => deps.log?.('warn', `convert ${config.id}: backup not re-synced (${e.message})`));
    }
    throw err;
  }
}
