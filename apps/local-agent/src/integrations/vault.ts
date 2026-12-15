import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { dpapiProtect, dpapiUnprotect } from '../secret-store.js';
import { renameRetrying } from './atomic-rename.js';
import { withVaultLock } from './vault-lock.js';

/**
 * The integration vault: every secret an integration needs (API keys, header values, the Google
 * client secret, refresh and access tokens), in one file encrypted with Windows DPAPI (current
 * user, own entropy). On other platforms a 0600 file, like the device credential.
 *
 * Secrets never leave this module except to the gateway in this process, which hands them to a
 * stdio server as environment variables or to an HTTP server as request headers.
 */

export interface Protector {
  protect(plain: string): Promise<string>;
  unprotect(blob: string): Promise<string>;
}

const ENTROPY = 'Pocket Agent-integrations-v1';

export function platformProtector(platform: NodeJS.Platform = process.platform): Protector {
  if (platform === 'win32') {
    return { protect: (p) => dpapiProtect(p, ENTROPY), unprotect: (b) => dpapiUnprotect(b, ENTROPY) };
  }
  // Same protection as the device credential on these platforms: a file only this user can read.
  return { protect: async (p) => p, unprotect: async (b) => b };
}

const GoogleTokens = z.object({
  /** Changes on every credential replacement, even when Google returns the same refresh token. */
  revision: z.string().optional(),
  managed: z.object({ clientId: z.string(), subject: z.string() }).optional(),
  refreshToken: z.string(),
  /** The signed-in account, from the ID token (openid email). */
  email: z.string().max(200).optional(),
  accessToken: z.string().optional(),
  /** ms since epoch */
  expiresAt: z.number().optional(),
  scope: z.string().optional(),
  obtainedAt: z.string(),
});
export type GoogleTokens = z.infer<typeof GoogleTokens>;

/** Tokens from a generic MCP sign-in (Milestone 6): device flow or authorization code + PKCE. */
const OAuthTokens = z.object({
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  /** ms since epoch */
  expiresAt: z.number().optional(),
  refreshExpiresAt: z.number().optional(),
  scope: z.string().optional(),
  /** The signed-in account (login / email) when the provider exposes it. */
  account: z.string().max(200).optional(),
  /** The client the tokens belong to (needed to refresh). */
  clientId: z.string(),
  obtainedAt: z.string(),
});
export type OAuthTokens = z.infer<typeof OAuthTokens>;

/** A client this PC registered with an authorization server (RFC 7591), per issuer. */
const ClientRegistration = z.object({
  clientId: z.string(),
  redirectUri: z.string().url(),
  registeredAt: z.string(),
  /**
   * The secret the server issued with the registration, when it did (Supabase does even for a public client, and
   * its token endpoint requires it). Sent only to that server's token endpoint.
   */
  clientSecret: z.string().min(1).max(500).optional(),
  /** How the token endpoint takes the secret. */
  tokenAuth: z.enum(['client_secret_post', 'client_secret_basic']).optional(),
});
export type ClientRegistration = z.infer<typeof ClientRegistration>;

const GoogleClient = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  /** Registered on the client for sign-in on this PC (a loopback URL). */
  redirectUri: z.string().url().optional(),
});
export type GoogleClient = z.infer<typeof GoogleClient>;

const VaultData = z.object({
  version: z.literal(1).default(1),
  /** This PC's Google OAuth client (the owner's personal-mode client). */
  googleClient: GoogleClient.optional(),
  /**
   * The PC's integration key (X25519, plan §9.1): the phone seals secrets to it. base64url.
   * `retired`: key ids of earlier keys; sealed secrets for them are refused.
   */
  integrationKey: z
    .object({ privateKey: z.string(), publicKey: z.string(), createdAt: z.string() })
    .optional(),
  retiredKeyIds: z.array(z.string()).default([]),
  integrations: z
    .record(
      z.string(),
      z.object({
        secrets: z.record(z.string(), z.string()).default({}),
        google: GoogleTokens.optional(),
        oauth: OAuthTokens.optional(),
      }),
    )
    .default({}),
  /** Clients registered by this PC (dynamic registration), by authorization-server issuer. */
  registrations: z.record(z.string(), ClientRegistration).default({}),
});
export type VaultData = z.infer<typeof VaultData>;

export class Vault {
  private cache: { data: VaultData; blob: string } | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly file: string,
    private readonly protector: Protector = platformProtector(),
  ) {}

  static inHome(home: string, protector?: Protector): Vault {
    return new Vault(path.join(home, 'integrations.vault'), protector);
  }

  /** Decrypted contents (cached until the file changes, for example after a CLI edit). */
  async read(): Promise<VaultData> {
    const raw = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) {
      this.cache = null;
      return VaultData.parse({});
    }
    const blob = raw.trim();
    if (this.cache && this.cache.blob === blob) return structuredClone(this.cache.data);
    let data: VaultData;
    try {
      const json = Buffer.from(await this.protector.unprotect(blob), 'base64').toString('utf8');
      data = VaultData.parse(JSON.parse(json));
    } catch {
      // Unreadable (another Windows user, another PC, corrupted): never guess, never overwrite silently.
      throw new Error(
        'The integration vault could not be decrypted on this PC/user. Remove it with: pocket-agent mcp reset-vault',
      );
    }
    this.cache = { data, blob };
    return structuredClone(data);
  }

  /** Every read-modify-write holds the same OS lock across agent and CLI processes. */
  update(change: (data: VaultData) => void | false): Promise<void> {
    const run = this.queue.then(() =>
      withVaultLock(this.file, async (assertHeld) => {
        const data = await this.read();
        if (change(data) === false) return;
        assertHeld();
        await this.write(VaultData.parse(data), assertHeld);
      }),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(data: VaultData, assertHeld: () => void): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const blob = await this.protector.protect(Buffer.from(JSON.stringify(data), 'utf8').toString('base64'));
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, blob, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    try {
      assertHeld();
      await renameRetrying(tmp, this.file);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    this.cache = { data: structuredClone(data), blob };
  }

  async getSecrets(id: string): Promise<Record<string, string>> {
    return (await this.read()).integrations[id]?.secrets ?? {};
  }

  setSecret(id: string, name: string, value: string): Promise<void> {
    return this.update((d) => {
      const entry = (d.integrations[id] ??= { secrets: {} });
      entry.secrets[name] = value;
    });
  }

  async getGoogleTokens(id: string): Promise<GoogleTokens | undefined> {
    return (await this.read()).integrations[id]?.google;
  }

  setGoogleTokens(id: string, tokens: GoogleTokens | undefined): Promise<void> {
    return this.update((d) => {
      const entry = (d.integrations[id] ??= { secrets: {} });
      if (tokens) entry.google = { ...tokens, revision: randomUUID() };
      else delete entry.google;
    });
  }

  /** Compare-and-swap under the OS lock. A late response may never recreate or replace a newer grant. */
  async replaceGoogleTokens(id: string, expected: GoogleTokens, next: GoogleTokens): Promise<boolean> {
    let replaced = false;
    await this.update((data) => {
      const entry = data.integrations[id];
      const current = entry?.google;
      if (
        !entry ||
        !current ||
        current.revision !== expected.revision ||
        JSON.stringify(current) !== JSON.stringify(GoogleTokens.parse(expected))
      )
        return false;
      entry.google = { ...next, revision: randomUUID() };
      replaced = true;
    });
    return replaced;
  }

  async getOAuthTokens(id: string): Promise<OAuthTokens | undefined> {
    return (await this.read()).integrations[id]?.oauth;
  }

  /** Replaces (or with undefined, deletes) an integration's sign-in tokens, atomically. */
  setOAuthTokens(id: string, tokens: OAuthTokens | undefined): Promise<void> {
    return this.update((d) => {
      const entry = (d.integrations[id] ??= { secrets: {} });
      if (tokens) entry.oauth = OAuthTokens.parse(tokens);
      else delete entry.oauth;
    });
  }

  async getRegistration(issuer: string): Promise<ClientRegistration | undefined> {
    return (await this.read()).registrations[issuer];
  }

  setRegistration(issuer: string, reg: ClientRegistration): Promise<void> {
    return this.update((d) => {
      d.registrations[issuer] = ClientRegistration.parse(reg);
    });
  }

  async getGoogleClient(): Promise<GoogleClient | undefined> {
    return (await this.read()).googleClient;
  }

  setGoogleClient(client: GoogleClient): Promise<void> {
    return this.update((d) => {
      d.googleClient = GoogleClient.parse(client);
    });
  }

  /**
   * Puts one integration's entry back exactly where it was in the vault (undoing a removal: M8.2 conversion's
   * all-or-nothing rollback). `entry` undefined: it had none, so none is left.
   */
  restoreIntegration(
    id: string,
    entry: VaultData['integrations'][string] | undefined,
    index: number,
  ): Promise<void> {
    return this.update((d) => {
      const rest = Object.entries(d.integrations).filter(([k]) => k !== id);
      if (entry) rest.splice(Math.min(Math.max(index, 0), rest.length), 0, [id, structuredClone(entry)]);
      d.integrations = Object.fromEntries(rest);
    });
  }

  /** Forgets everything stored for an integration (when it is removed). */
  removeIntegration(id: string): Promise<void> {
    return this.update((d) => {
      delete d.integrations[id];
    });
  }

  async reset(): Promise<void> {
    const run = this.queue.then(() =>
      withVaultLock(this.file, async (assertHeld) => {
        assertHeld();
        await rm(this.file, { force: true });
        this.cache = null;
      }),
    );
    this.queue = run.catch(() => undefined);
    await run;
  }
}
