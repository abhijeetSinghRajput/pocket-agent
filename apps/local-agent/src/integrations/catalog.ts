import { ACTIVE_CONNECTORS, connectorById, type ConnectorDefinition } from '@pocket-agent/core';
import type { IntegrationInput } from './config.js';

/**
 * Ready-made integrations: existing official MCP servers, configured. Nothing here implements a service's tools; the
 * gateway only connects to the server. Built from the shared MCP registry (packages/core mcp-registry.ts, M8.1.4):
 * the same templates, URLs, scopes and sensitive tools as before (golden test).
 */

type WithTemplate = ConnectorDefinition & {
  catalog: NonNullable<ConnectorDefinition['catalog']>;
  template: NonNullable<ConnectorDefinition['template']>;
};

const templated = (d: ConnectorDefinition | null): d is WithTemplate => !!d?.catalog && !!d.template;

function definition(id: string): WithTemplate {
  const d = connectorById(id);
  if (!templated(d)) throw new Error(`registry connector "${id}" has no template`);
  return d;
}

const gmail = definition('gmail');
const filesystem = definition('filesystem');

export const GMAIL_MCP_URL = gmail.template.transport.type === 'http' ? gmail.template.transport.url : '';
export const GMAIL_SCOPES: string[] = [...(gmail.template.google?.scopes ?? [])];

/**
 * Gmail tools that are sensitive whatever Google's annotations say. Google does not mark send_message, reply or
 * forward as destructive (verified 2026-12-06), so they are listed here.
 */
export const GMAIL_SENSITIVE: string[] = [...(gmail.template.sensitive ?? [])];

/** The filesystem server, pinned (a template never runs "latest" of a package). */
export const FILESYSTEM_PACKAGE =
  filesystem.template.transport.type === 'stdio' ? filesystem.template.transport.package : '';

export interface TemplateOptions {
  id?: string;
  /** filesystem: folders it may access. */
  folders?: string[];
}

export interface Template {
  id: string;
  title: string;
  description: string;
  /** What the owner has to provide afterwards. */
  needs: 'google-sign-in' | 'secret' | 'nothing';
  build(opts: TemplateOptions): IntegrationInput;
}

function templateOf(d: WithTemplate): Template {
  const t = d.template;
  const id = d.catalog.template;
  return {
    id,
    title: d.catalog.title,
    description: t.cliDescription,
    needs: t.needs,
    build: (o) => {
      if (t.transport.type === 'stdio') {
        if (!o.folders?.length) throw new Error('choose at least one folder (--folder <path>)');
        return {
          id: o.id ?? id,
          name: d.name,
          template: id,
          transport: {
            type: 'stdio',
            command: t.transport.command,
            args: ['-y', t.transport.package, ...o.folders],
            env: {},
          },
        };
      }
      return {
        id: o.id ?? id,
        name: d.name,
        template: id,
        transport: { type: 'http', url: t.transport.url, headers: {} },
        ...(t.secrets ? { secrets: t.secrets.map((s) => ({ ...s })) } : {}),
        ...(t.google ? { auth: { kind: 'google' as const, scopes: [...t.google.scopes] } } : {}),
        ...(t.sensitive ? { sensitive: [...t.sensitive] } : {}),
      };
    },
  };
}

/** By template id, in catalog order (planned connectors are not built until a milestone turns them on). */
export const TEMPLATES: Record<string, Template> = Object.fromEntries(
  ACTIVE_CONNECTORS.filter(templated)
    .sort((a, b) => a.catalog.order - b.catalog.order)
    .map((d) => [d.catalog.template, templateOf(d)]),
);
