import {
  versionBelow,
  type AuthSummary,
  type CatalogEntry,
  type CatalogEntryV2,
} from '@pocket-agent/protocol';
import { capabilitiesFor, REMOTE_PROVIDER } from './integration-accounts.js';
import {
  ACTIVE_CONNECTORS,
  CATALOG_V1_TEMPLATES,
  CUSTOM_REMOTE_LISTING,
  type AuthStrategy,
  type ConnectorDefinition,
} from './mcp-registry.js';

/**
 * The app's "Add integration" catalog, built from the registry (M8.1.4): one source for the server's catalog and the
 * PC's templates. Catalog v1 is exactly what every installed app has always received (fixed template list); catalog
 * v2 is only for apps that ask for it, and lists switched-on connectors the PC can add.
 */

const listed = (defs: readonly ConnectorDefinition[]) =>
  defs
    .filter(
      (d): d is ConnectorDefinition & { catalog: NonNullable<ConnectorDefinition['catalog']> } => !!d.catalog,
    )
    .sort((a, b) => a.catalog.order - b.catalog.order);

/** Catalog v1: the fixed list (Gmail, GitHub, Filesystem, the custom remote server), unchanged for every app. */
export function catalogV1(defs: readonly ConnectorDefinition[] = ACTIVE_CONNECTORS): CatalogEntry[] {
  const entries: CatalogEntry[] = listed(defs)
    .filter((d) => d.catalog.since === 1)
    .map((d) => ({
      template: d.catalog.template as CatalogEntry['template'],
      title: d.catalog.title,
      description: d.catalog.description,
      fromPhone: d.catalog.fromPhone,
      capabilities: capabilitiesFor(d.id),
    }));
  entries.push({ ...CUSTOM_REMOTE_LISTING, capabilities: REMOTE_PROVIDER });
  return entries.filter((e) => (CATALOG_V1_TEMPLATES as readonly string[]).includes(e.template));
}

/** How an entry signs in, for the app (kinds and provider only: no secrets, endpoints or scopes). */
export function authSummary(auth: readonly AuthStrategy[]): AuthSummary[] {
  return auth.map((s) => {
    if (s.kind === 'managed') return { kind: 'managed', provider: s.provider };
    if (s.kind === 'manual' && s.unsupported !== undefined) return { kind: 'manual', unsupported: true };
    return { kind: s.kind };
  });
}

export interface CatalogV2Options {
  /** Server switches that are on (e.g. `CATALOG_GOOGLE_CALENDAR`). */
  flags: Readonly<Record<string, boolean>>;
  /**
   * Bound completion is required by the server (`OAUTH_BOUND_COMPLETION_REQUIRED`). Release gate (M8.1 addendum
   * v3): no switched connector is listed while it isn't, whatever its switch says.
   */
  boundCompletionRequired: boolean;
  /** The PC's agent version (entries newer than it are not offered). */
  agentVersion: string;
  defs?: readonly ConnectorDefinition[];
}

/** Catalog v2: every listed active connector whose switch (if any) is on and that this PC can add, then custom. */
export function catalogV2(opts: CatalogV2Options): CatalogEntryV2[] {
  const entries: CatalogEntryV2[] = listed(opts.defs ?? ACTIVE_CONNECTORS)
    .filter((d) => {
      const c = d.catalog;
      if (c.flag !== undefined && !(opts.flags[c.flag] === true && opts.boundCompletionRequired))
        return false;
      if (c.agentVersion !== undefined && versionBelow(opts.agentVersion, c.agentVersion)) return false;
      return true;
    })
    .map((d) => ({
      template: d.catalog.template,
      connector: d.id,
      title: d.catalog.title,
      description: d.catalog.description,
      fromPhone: d.catalog.fromPhone,
      capabilities: capabilitiesFor(d.id),
      auth: authSummary(d.auth),
    }));
  entries.push({
    ...CUSTOM_REMOTE_LISTING,
    connector: null,
    capabilities: REMOTE_PROVIDER,
    auth: [{ kind: 'discover' }, { kind: 'manual' }],
  });
  return entries;
}
