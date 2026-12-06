import type { IntegrationInput } from './config.js';

/**
 * Ready-made integrations: existing official MCP servers, configured. Nothing here implements a
 * service's tools; the gateway only connects to the server.
 */

export const GMAIL_MCP_URL = 'https://gmailmcp.googleapis.com/mcp/v1';
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.modify',
];

/**
 * Gmail tools that are sensitive whatever Google's annotations say. Google does not mark
 * send_message, reply or forward as destructive (verified 2026-12-06), so they are listed here.
 */
export const GMAIL_SENSITIVE = [
  'send_message',
  'reply',
  'forward',
  'trash_message',
  'trash_thread',
  'mark_message_spam',
  'mark_thread_spam',
  'create_filter',
  'apply_sensitive_message_label',
  'apply_sensitive_thread_label',
  'unlabel_message',
  'unlabel_thread',
  'update_message_labels',
];

/** The filesystem server, pinned (a template never runs "latest" of a package). */
export const FILESYSTEM_PACKAGE = '@modelcontextprotocol/server-filesystem@2.4.2';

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

export const TEMPLATES: Record<string, Template> = {
  gmail: {
    id: 'gmail',
    title: 'Gmail',
    description: "Google's official Gmail MCP server (your own Google client in personal mode).",
    needs: 'google-sign-in',
    build: (o) => ({
      id: o.id ?? 'gmail',
      name: 'Gmail',
      template: 'gmail',
      transport: { type: 'http', url: GMAIL_MCP_URL, headers: {} },
      auth: { kind: 'google', scopes: GMAIL_SCOPES },
      sensitive: GMAIL_SENSITIVE,
    }),
  },
  github: {
    id: 'github',
    title: 'GitHub',
    description: "GitHub's official remote MCP server, with a personal access token.",
    needs: 'secret',
    build: (o) => ({
      id: o.id ?? 'github',
      name: 'GitHub',
      template: 'github',
      transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: {} },
      secrets: [{ name: 'Authorization', target: 'header', prefix: 'Bearer ' }],
      sensitive: ['merge_pull_request', 'push_files', 'delete_file', 'create_or_update_file'],
    }),
  },
  filesystem: {
    id: 'filesystem',
    title: 'Filesystem',
    description: 'The reference filesystem MCP server, limited to the folders you choose.',
    needs: 'nothing',
    build: (o) => {
      if (!o.folders?.length) throw new Error('choose at least one folder (--folder <path>)');
      return {
        id: o.id ?? 'filesystem',
        name: 'Filesystem',
        template: 'filesystem',
        transport: { type: 'stdio', command: 'npx', args: ['-y', FILESYSTEM_PACKAGE, ...o.folders], env: {} },
      };
    },
  },
};
