import { z } from 'zod';
import { AuthSummary, ProviderKey } from './integrations.js';

/**
 * The connector directory (Milestone 9.2; Browse, 9.3): Pocket Agent's verified connectors first, then a hand-picked
 * list of popular remote MCP servers that answered a health check, with categories (the server serves the list; the
 * app never contacts the servers' sites for it). Every entry says honestly who stands behind it and how it can be
 * connected.
 */

/** Who stands behind an entry: reviewed by Pocket Agent, or hand-picked but not reviewed (added as untrusted). */
export const DirectorySource = z.enum(['verified', 'community']);
export type DirectorySource = z.infer<typeof DirectorySource>;

/**
 * How it can be connected:
 * - `connect`: from the phone (verified: its registry sign-in; community: a remote server added as untrusted, every
 *   tool asking, the PC finds out how it signs in);
 * - `needs_key`: from the phone, but the service needs a key or token pasted in;
 * - `pc_only`: set up on the PC with the exact command shown (never installed or run from the phone).
 */
export const DirectoryAccess = z.enum(['connect', 'needs_key', 'pc_only']);
export type DirectoryAccess = z.infer<typeof DirectoryAccess>;

const HttpsUrl = z
  .string()
  .max(300)
  .regex(/^https:\/\/[^\s]+$/);

export const DirectoryEntry = z.object({
  /** Stable within the directory: `pa:<connector>` or `mcp:<registry name>`. */
  id: z.string().min(4).max(210),
  source: DirectorySource,
  access: DirectoryAccess,
  title: z.string().min(1).max(100),
  description: z.string().max(300),
  /** Verified only: the registry connector, its catalog template, and how it signs in. */
  connector: ProviderKey.optional(),
  template: z.string().max(32).optional(),
  auth: z.array(AuthSummary).max(8).optional(),
  /** Community remote: the server's address (public https, port 443, no credentials). */
  remote: z.object({ url: HttpsUrl, transport: z.enum(['streamable-http', 'sse']) }).optional(),
  /** Key-needing community remote: the header names it requires (never values). */
  keys: z.array(z.string().max(64)).max(8).optional(),
  /** PC only: the exact command to run on the PC, and the values the owner must fill in first (by name). */
  pc: z
    .object({
      command: z.string().max(1000),
      fillIn: z.array(z.string().max(64)).max(16),
      secrets: z.array(z.string().max(64)).max(16),
    })
    .optional(),
  website: HttpsUrl.optional(),
  repository: HttpsUrl.optional(),
  /** Community (9.3): who publishes the server. */
  publisher: z.string().max(100).optional(),
  /** Community (9.3): has an icon at `GET /connector-icons/<icon>.png` (with the session). */
  icon: z
    .string()
    .regex(/^[a-z0-9-]{1,100}$/)
    .optional(),
  /** Community (9.3): its categories (ids from the response's `groups`). */
  categories: z.array(z.string().max(100)).max(40).optional(),
  /** Community (9.3): how the server signs in, as far as known. */
  signIn: z.enum(['oauth', 'api_key', 'none', 'unknown']).optional(),
  /** Community (9.3): its tools can show their own interface (an MCP app). */
  interactive: z.boolean().optional(),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntry>;

export const ConnectorDirectoryQuery = z.object({
  deviceId: z.uuid(),
  search: z.string().trim().max(80).optional(),
  /** Only entries in this category (9.3). Verified connectors have none, so they are left out. */
  category: z
    .string()
    .max(100)
    .regex(/^[a-z0-9/-]+$/)
    .optional(),
  /** Opaque; from a previous page's `nextCursor`. */
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type ConnectorDirectoryQuery = z.infer<typeof ConnectorDirectoryQuery>;

export const ConnectorDirectoryResponse = z.object({
  items: z.array(DirectoryEntry).max(120),
  nextCursor: z.string().max(400).nullable(),
  /** `off`: only verified entries are listed. (`unavailable` is kept for older servers.) */
  community: z.enum(['ok', 'unavailable', 'off']),
  /** First page only (9.3): the category groups, each category with how many entries it holds. */
  groups: z
    .array(
      z.object({
        id: z.string().max(50),
        name: z.string().max(100),
        categories: z
          .array(z.object({ id: z.string().max(100), name: z.string().max(100), count: z.number().int() }))
          .max(80),
      }),
    )
    .max(10)
    .optional(),
});
export type ConnectorDirectoryResponse = z.infer<typeof ConnectorDirectoryResponse>;
