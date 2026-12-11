import { z } from 'zod';
import { AuthSummary, ProviderKey } from './integrations.js';

/**
 * The connector directory (Milestone 9.2): Pocket Agent's verified connectors first, then community servers from the
 * official MCP Registry (discovery only; the server fetches, caches, validates and cleans them, the app never contacts
 * the registry). Every entry says honestly who stands behind it and how it can be connected.
 */

/** Who stands behind an entry: reviewed by Pocket Agent, or listed by anyone in the MCP Registry. */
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
});
export type DirectoryEntry = z.infer<typeof DirectoryEntry>;

export const ConnectorDirectoryQuery = z.object({
  deviceId: z.uuid(),
  search: z.string().trim().max(80).optional(),
  /** Opaque; from a previous page's `nextCursor`. */
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type ConnectorDirectoryQuery = z.infer<typeof ConnectorDirectoryQuery>;

export const ConnectorDirectoryResponse = z.object({
  items: z.array(DirectoryEntry).max(120),
  nextCursor: z.string().max(400).nullable(),
  /** `unavailable`: the MCP Registry couldn't be reached and nothing was cached; only verified entries are listed. */
  community: z.enum(['ok', 'unavailable', 'off']),
});
export type ConnectorDirectoryResponse = z.infer<typeof ConnectorDirectoryResponse>;
