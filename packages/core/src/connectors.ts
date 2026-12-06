/**
 * Connector registry (docs/mcp-integrations-m6-plan.md §3.3): the services Pocket Agent knows, matched only by
 * a catalog template or an exact verified MCP host — never by what a server says its name is. Shared by the
 * app, the web dashboard and the PC.
 *
 * Icons: single-path 24×24 marks from Simple Icons 16.40.0 (the drawings are CC0-1.0); the marks themselves are
 * trademarks of their owners, used only to identify the service (nominative use). `asset` records where each
 * came from, the brand's terms when published, and the day it was checked. A connector without a verified asset
 * has `icon: null` and shows the generic icon.
 *
 * Add a connector: one entry here (+ its guide in connection-guide.ts), reviewed like code.
 */

export interface BrandMark {
  viewBox: '0 0 24 24';
  /** SVG path data, drawn in `color` (or a readable substitute on dark backgrounds, see brandColorFor). */
  path: string;
  /** Brand colour, #RRGGBB. */
  color: string;
}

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

const CHECKED = '2026-12-07';

export const CONNECTORS: readonly ConnectorEntry[] = [
  {
    id: 'github',
    name: 'GitHub',
    templates: ['github'],
    hosts: ['api.githubcopilot.com'],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
      color: '#181717',
    },
    asset: {
      source: 'https://brand.github.com/foundations/logo',
      terms: 'https://brand.github.com/foundations/logo',
      checked: CHECKED,
    },
    website: 'https://github.com',
  },
  {
    id: 'gmail',
    name: 'Gmail',
    templates: ['gmail'],
    hosts: ['gmailmcp.googleapis.com'],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z',
      color: '#EA4335',
    },
    asset: {
      source: 'https://fonts.gstatic.com/s/i/productlogos/gmail_2020q4/v8/192px.svg',
      terms: 'https://partnermarketinghub.withgoogle.com/brands/google/overview/',
      checked: CHECKED,
    },
    website: 'https://mail.google.com',
  },
  {
    id: 'google-drive',
    name: 'Google Drive',
    templates: [],
    hosts: ['drivemcp.googleapis.com'],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M12.01 1.485c-2.082 0-3.754.02-3.743.047.01.02 1.708 3.001 3.774 6.62l3.76 6.574h3.76c2.081 0 3.753-.02 3.742-.047-.005-.02-1.708-3.001-3.775-6.62l-3.76-6.574zm-4.76 1.73a789.828 789.861 0 0 0-3.63 6.319L0 15.868l1.89 3.298 1.885 3.297 3.62-6.335 3.618-6.33-1.88-3.287C8.1 4.704 7.255 3.22 7.25 3.214zm2.259 12.653-.203.348c-.114.198-.96 1.672-1.88 3.287a423.93 423.948 0 0 1-1.698 2.97c-.01.026 3.24.042 7.222.042h7.244l1.796-3.157c.992-1.734 1.85-3.23 1.906-3.323l.104-.167h-7.249z',
      color: '#4285F4',
    },
    asset: {
      source: 'https://developers.google.com/workspace/drive/api/guides/branding',
      terms: 'https://developers.google.com/workspace/drive/api/guides/branding',
      checked: CHECKED,
    },
    website: 'https://drive.google.com',
  },
  {
    id: 'notion',
    name: 'Notion',
    templates: [],
    hosts: ['mcp.notion.com'],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z',
      color: '#000000',
    },
    asset: { source: 'https://www.notion.so', terms: null, checked: CHECKED },
    website: 'https://www.notion.so',
  },
  {
    id: 'linear',
    name: 'Linear',
    templates: [],
    hosts: ['mcp.linear.app'],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z',
      color: '#5E6AD2',
    },
    asset: { source: 'https://linear.app/brand', terms: 'https://linear.app/brand', checked: CHECKED },
    website: 'https://linear.app',
  },
  {
    id: 'discord',
    name: 'Discord',
    templates: [],
    hosts: [],
    icon: {
      viewBox: '0 0 24 24',
      path: 'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z',
      color: '#5865F2',
    },
    asset: {
      source: 'https://discord.com/branding',
      terms: 'https://discord.com/branding',
      checked: CHECKED,
    },
    website: 'https://discord.com',
  },
  {
    // Slack asked Simple Icons to remove its mark; no verified asset yet → generic icon.
    id: 'slack',
    name: 'Slack',
    templates: [],
    hosts: ['mcp.slack.com'],
    icon: null,
    asset: null,
    website: 'https://slack.com',
  },
  {
    // No published mark found; the server's own serverInfo.icons (validated) or the generic icon is used.
    id: 'deepwiki',
    name: 'DeepWiki',
    templates: [],
    hosts: ['mcp.deepwiki.com'],
    icon: null,
    asset: null,
    website: 'https://deepwiki.com',
  },
];

/** The host of an MCP server address, or null for anything that isn't a plain https URL. */
export function mcpHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    return u.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}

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

/** The colour to draw a mark in: the brand colour, or white/black when it would be unreadable on the theme. */
export function brandColorFor(mark: BrandMark, theme: 'light' | 'dark'): string {
  const l = luminance(mark.color);
  if (theme === 'dark' && l < 0.08) return '#FFFFFF';
  if (theme === 'light' && l > 0.85) return '#111111';
  return mark.color;
}
