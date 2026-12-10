import { CONNECTOR_DEFINITIONS } from './mcp-registry.js';
import { mcpHost } from './mcp-host.js';
import type { BrandMark, BrandPath } from './connector-brands.js';

/**
 * Connector lookups (docs/mcp-integrations-m6-plan.md §3.3), derived from the MCP registry (mcp-registry.ts): the
 * services Pocket Agent knows, matched only by a catalog template or an exact verified MCP host — never by what a
 * server says its name is. Shared by the app, the web dashboard and the PC.
 *
 * Add a connector in mcp-registry.ts (brand marks in connector-brands.ts), reviewed like code.
 */

export type { BrandMark, BrandPath } from './connector-brands.js';
export { mcpHost } from './mcp-host.js';

export interface ConnectorEntry {
  id: string;
  name: string;
  /** Catalog templates that are this connector. */
  templates: readonly string[];
  /** Exact hosts of the service's official MCP server (lower case, no port). */
  hosts: readonly string[];
  icon: BrandMark | null;
  asset: { source: string; terms: string | null; checked: string } | null;
  /** The service's main site (shown as "Official site"). */
  website: string;
}

/** The registry's services (local programs such as Filesystem are not matched by host or template here). */
export const CONNECTORS: readonly ConnectorEntry[] = CONNECTOR_DEFINITIONS.filter(
  (d) => d.kind === 'service',
).map((d) => ({
  id: d.id,
  name: d.name,
  templates: d.match.templates,
  hosts: d.match.hosts,
  icon: d.brand.icon,
  asset: d.brand.asset,
  website: d.website ?? '',
}));

/**
 * The registry entry for an integration: by its catalog template, else by the exact host of its server.
 * Names, titles, descriptions and icons a server reports are never used (no brand spoofing).
 */
export function connectorFor(i: { template?: string | null; url?: string | null }): ConnectorEntry | null {
  if (i.template) {
    const byTemplate = CONNECTORS.find((c) => c.templates.includes(i.template!));
    if (byTemplate) return byTemplate;
  }
  const host = mcpHost(i.url);
  if (!host) return null;
  return CONNECTORS.find((c) => c.hosts.includes(host)) ?? null;
}

/** Relative luminance (WCAG) of #RRGGBB. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The colour to draw a single-colour mark in: its own, or white/black when it would be unreadable on the theme. */
export function brandColorFor(color: string, theme: 'light' | 'dark'): string {
  const l = luminance(color);
  if (theme === 'dark' && l < 0.08) return '#FFFFFF';
  if (theme === 'light' && l > 0.85) return '#111111';
  return color;
}

/** The paths to draw for a theme: a full-colour logo unchanged; a single-colour mark kept readable. */
export function brandPathsFor(mark: BrandMark, theme: 'light' | 'dark'): BrandPath[] {
  if (mark.paths.length !== 1) return [...mark.paths];
  const [p] = mark.paths as [BrandPath];
  return [{ d: p.d, fill: brandColorFor(p.fill, theme) }];
}
