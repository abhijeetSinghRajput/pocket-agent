import { readdirSync, readFileSync } from 'node:fs';
import { integrationPackage, mcpHost, normalizeConnectorName } from '@pocket-agent/core';

interface Identity {
  id: string;
  sourceId: string;
  name: string;
  kind: string;
  aliases: string[];
  urls: string[];
  officialHosts?: string[];
  packages: string[];
  providers: string[];
  icon?: string;
}

const ASSETS = new URL('../../assets/', import.meta.url);
const SLUG = /^[\p{L}\p{N}-]{1,100}$/u;
const key = (value: string) => value.trim().toLowerCase();
function endpoint(value: string) {
  if (!mcpHost(value)) return undefined;
  const { origin, pathname } = new URL(value);
  return origin + pathname.replace(/\/+$/, '');
}

function index(
  rows: Identity[],
  keys: (identity: Identity) => Iterable<string | undefined>,
  canonical = key,
) {
  const map = new Map<string, Identity | null>();
  for (const row of rows) {
    for (const raw of keys(row)) {
      if (!raw) continue;
      const k = canonical(raw);
      const previous = map.get(k);
      if (previous === undefined) map.set(k, row);
      else if (previous !== row) map.set(k, null);
    }
  }
  return map;
}

function load() {
  const rows = JSON.parse(readFileSync(new URL('connector-identities.json', ASSETS), 'utf8')) as Identity[];
  const icons = new Map<string, URL>();
  for (const file of readdirSync(new URL('connector-icons/', ASSETS), { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.png')) continue;
    const icon = file.name.slice(0, -4);
    if (SLUG.test(icon)) icons.set(icon, new URL(`connector-icons/${encodeURIComponent(file.name)}`, ASSETS));
  }
  const urls = index(
    rows.filter((row) => row.kind === 'Connector'),
    (row) => row.urls.map(endpoint),
    (value) => value,
  );
  const otherUrls = index(
    rows.filter((row) => row.kind !== 'Connector'),
    (row) => row.urls.map(endpoint),
    (value) => value,
  );
  for (const [url, row] of otherUrls) if (!urls.has(url)) urls.set(url, row);
  const hosts = new Map<string, Identity | null>();
  for (const [url, row] of urls) {
    const host = mcpHost(url)!;
    if (!hosts.has(host)) hosts.set(host, row);
    else if (hosts.get(host) !== row) hosts.set(host, null);
  }
  return {
    icons,
    ids: index(rows, (row) => [row.id, row.sourceId]),
    urls,
    hosts,
    packages: index(rows, (row) => row.packages),
    providers: index(rows, (row) => row.providers),
    directNames: index(
      rows.filter((row) => row.kind === 'Connector'),
      (row) => [normalizeConnectorName(row.name)],
    ),
    names: index(rows, (row) => [normalizeConnectorName(row.name)]),
    aliases: index(rows, (row) => row.aliases.map(normalizeConnectorName)),
    officialHosts: index(rows, (row) => row.officialHosts ?? []),
  };
}

let registry: ReturnType<typeof load> | undefined;
const get = () => (registry ??= load());

export interface ConnectorIdentityHints {
  connectorId?: string | null;
  url?: string | null;
  host?: string | null;
  packageId?: string | null;
  provider?: string | null;
  name?: string | null;
}

export function registryIcon(hints: ConnectorIdentityHints): string | undefined {
  const r = get();
  const id = hints.connectorId?.replace(/^(?:mcp|pa):/, '');
  const url = hints.url ? endpoint(hints.url) : undefined;
  const provider = hints.provider;
  const providerHost = provider?.startsWith('remote:') ? provider.slice('remote:'.length) : undefined;
  const host = hints.url ? mcpHost(hints.url) : (hints.host ?? providerHost);
  const pkg = hints.packageId ? integrationPackage(hints.packageId) : undefined;
  const name = hints.name ? normalizeConnectorName(hints.name) : undefined;
  const row =
    (id ? r.ids.get(key(id)) : undefined) ??
    (url ? r.urls.get(url) : undefined) ??
    (host ? (r.hosts.get(key(host)) ?? r.officialHosts.get(key(host))) : undefined) ??
    (pkg ? r.packages.get(key(pkg)) : undefined) ??
    (provider ? (r.providers.get(key(provider)) ?? r.ids.get(key(provider))) : undefined) ??
    // A custom remote's display name cannot substitute for an unrecognized server address.
    (!hints.url && !host && name
      ? (r.directNames.get(name) ?? r.names.get(name) ?? r.aliases.get(name))
      : undefined);
  return row?.icon && r.icons.has(row.icon) ? row.icon : undefined;
}

export function registryIconPath(id: string): URL | null {
  return SLUG.test(id) ? (get().icons.get(id) ?? null) : null;
}
