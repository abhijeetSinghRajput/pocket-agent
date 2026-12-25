import { randomBytes } from 'node:crypto';
import { copyFile, stat } from 'node:fs/promises';
import { capabilitiesFor, providerOf, PROVIDER_CAPABILITIES } from '@pocket-agent/core';
import type { IntegrationErrorCode } from '@pocket-agent/protocol';
import { isPending, type IntegrationConfig, type IntegrationsFile } from './config.js';
import {
  IdentityUnreadableError,
  sameHex,
  type IdentityEntry,
  type IdentityScheme,
  type IdentityVault,
} from './identities.js';
import type { MetaBackup, SlotBody, SlotEntry } from './meta-backup.js';
import type { IntegrationStore } from './store.js';
import type { Vault, VaultData } from './vault.js';

/**
 * Several connections (accounts) per provider on this PC — Milestone 7
 * (docs/mcp-integrations-m7-multi-account-plan.md). Each connection stays one record of integrations.json with
 * its own handle (vault key, agent server name), credentials, policies and status; this module adds:
 *
 * - immutable, never-reused ids (§3.1),
 * - migration of older files and reconciliation after a rollback (§4.1, §9.5),
 * - the 24-hour removal of unfinished setups, run before integrations are loaded (§4.4),
 * - verified-identity duplicate and reconnect checks (§4.3),
 * - the two-slot rollback backup, written after every change.
 */

export const SETUP_TTL_MS = 24 * 60 * 60 * 1000;

/** A request about accounts that must be refused (mapped to the protocol's error codes). */
export class AccountRefusal extends Error {
  constructor(
    readonly code: Extract<
      IntegrationErrorCode,
      'duplicate_account' | 'account_mismatch' | 'setup_incomplete' | 'setup_expired' | 'label_taken'
    >,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- ids (§3.1)

/** UUIDv7: 48-bit milliseconds + 74 random bits (CSPRNG). */
export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const B32 = '0123456789abcdefghjkmnpqrstvwxyz';

/** `<provider slug ≤ 8>_<8 random base32>`: short enough for 64-character agent tool names. */
export function newHandle(provider: string): string {
  const slug = (provider.startsWith('remote:') ? 'remote' : provider).replace(/[^a-z0-9]/g, '').slice(0, 8);
  const base = /^[a-z]/.test(slug) ? slug : `c${slug}`.slice(0, 8);
  const r = randomBytes(8);
  let tail = '';
  for (const byte of r) tail += B32[byte & 31];
  return `${base}_${tail}`;
}

/** Fresh ids that are not live and were never used here. */
export function freshIds(
  provider: string,
  file: Pick<IntegrationsFile, 'integrations' | 'retired'>,
  now = Date.now(),
): { connectionId: string; handle: string } {
  const usedIds = new Set([...file.retired.connectionIds, ...file.integrations.map((i) => i.connectionId)]);
  const usedHandles = new Set([...file.retired.handles, ...file.integrations.map((i) => i.id)]);
  for (;;) {
    const connectionId = uuidv7(now);
    const handle = newHandle(provider);
    if (!usedIds.has(connectionId) && !usedHandles.has(handle)) return { connectionId, handle };
  }
}

/** A template's usual handle (`gmail`) if it is free and was never used; otherwise a fresh random one. */
export function handleFor(
  preferred: string,
  provider: string,
  file: Pick<IntegrationsFile, 'integrations' | 'retired'>,
): string {
  const free =
    !file.integrations.some((i) => i.id === preferred) && !file.retired.handles.includes(preferred);
  return free ? preferred : freshIds(provider, file).handle;
}

export function newConnectionId(file: Pick<IntegrationsFile, 'integrations' | 'retired'>, now = Date.now()) {
  const used = new Set([...file.retired.connectionIds, ...file.integrations.map((i) => i.connectionId)]);
  for (;;) {
    const id = uuidv7(now);
    if (!used.has(id)) return id;
  }
}

/** The provider of a record: stored, else derived the same way the app does (packages/core). */
export function providerFor(
  c: Pick<IntegrationConfig, 'id' | 'template' | 'transport' | 'provider'>,
): string {
  return (
    c.provider ??
    providerOf({ id: c.id, template: c.template, url: c.transport.type === 'stdio' ? null : c.transport.url })
  );
}

/** Finished connections of a provider (what "2+ accounts" counts). */
export function completeOf(
  file: Pick<IntegrationsFile, 'integrations'>,
  provider: string,
): IntegrationConfig[] {
  return file.integrations.filter((c) => !isPending(c) && providerFor(c) === provider);
}

function retire(file: IntegrationsFile, connectionId: string | undefined, handle?: string): void {
  if (connectionId && !file.retired.connectionIds.includes(connectionId))
    file.retired.connectionIds.push(connectionId);
  if (handle && !file.retired.handles.includes(handle)) file.retired.handles.push(handle);
}

/** An unfinished setup past its expiry (or without a readable one: fail closed). */
export function setupExpired(c: Pick<IntegrationConfig, 'setup'>, now = Date.now()): boolean {
  if (!isPending(c)) return false;
  const at = c.setup?.expiresAt ? Date.parse(c.setup.expiresAt) : NaN;
  return !(Number.isFinite(at) && at > now);
}

/** Clears a provider default that points at this connection. */
export function clearDefault(file: IntegrationsFile, connectionId: string | undefined): boolean {
  let changed = false;
  for (const p of Object.values(file.providers)) {
    if (connectionId && p.defaultConnectionId === connectionId) {
      p.defaultConnectionId = null;
      changed = true;
    }
  }
  if (changed) file.defaultsRevision += 1;
  return changed;
}

// ---------------------------------------------------------------- verified identities (§4.3)

/** What a sign-in or a stored credential proved about the account. */
export interface VerifiedAccount {
  scheme: IdentityScheme;
  /** Who vouches for the subject (`https://accounts.google.com`, `https://github.com`, an issuer). */
  issuer: string;
  /** The provider's stable account id; null when nothing could be verified. */
  subject: string | null;
  display: string | null;
  kind: IdentityEntry['kind'];
  profile?: IdentityEntry['profile'];
}

/** The material that identifies a stored credential (for the rollback fast path and the credential scheme). */
export function credentialMaterial(stored: VaultData['integrations'][string] | undefined): string | null {
  if (!stored) return null;
  if (stored.google?.refreshToken) return `google:${stored.google.refreshToken}`;
  if (stored.oauth) return `oauth:${stored.oauth.refreshToken ?? stored.oauth.accessToken}`;
  const names = Object.keys(stored.secrets ?? {}).sort();
  if (names.length) return `secrets:${JSON.stringify(names.map((n) => [n, stored.secrets[n]]))}`;
  return null;
}

export interface AccountsDeps {
  home: string;
  store: IntegrationStore;
  vault: Vault;
  identities: IdentityVault;
  backup: MetaBackup;
  now?: () => number;
  log?: (level: 'info' | 'warn', msg: string) => void;
  /** Re-verifies a connection's account now (network); used after a rollback and for backfill. */
  verifier?: (config: IntegrationConfig) => Promise<VerifiedAccount | null>;
}

export interface PrepareReport {
  migrated: string[];
  restored: string[];
  /** Restored only after the account is verified again (§9.5 "account can't be verified yet"). */
  awaitingVerification: string[];
  renewed: string[];
  removedExpired: string[];
  retiredFromBackup: string[];
}

export class Accounts {
  constructor(readonly deps: AccountsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * Runs before any integration is loaded (gateway reload, CLI): migrates older records, reconciles after a
   * rollback from the integrity-checked backup, removes expired setups, and keeps pending ones disabled.
   * Idempotent; writes only when something changed.
   */
  async prepare(): Promise<PrepareReport> {
    const report: PrepareReport = {
      migrated: [],
      restored: [],
      awaitingVerification: [],
      renewed: [],
      removedExpired: [],
      retiredFromBackup: [],
    };
    const before = await this.deps.store.read();
    const unmigrated = before.integrations.some((c) => !c.connectionId);
    if (unmigrated) await this.backupOriginalOnce();
    const keysOk = await this.identitiesUsable();
    const slot = keysOk ? await this.deps.backup.newest() : null;
    const ids = keysOk ? await this.deps.identities.entries() : {};
    const vault = await this.deps.vault.read().catch(() => null);
    const removedHandles: string[] = [];
    const dropIdentity: string[] = [];

    const changed = await this.deps.store.transact(
      async (file) => {
        let dirty = false;
        const now = this.now();
        // 1. Reconcile records without a connection id (older PC wrote the file, or first upgrade).
        const seen = new Set<string>();
        for (const c of file.integrations) {
          if (
            c.connectionId &&
            !seen.has(c.connectionId) &&
            !file.retired.connectionIds.includes(c.connectionId)
          ) {
            seen.add(c.connectionId);
            continue;
          }
          dirty = true;
          const e = slot?.entries.find((x) => x.handle === c.id);
          const idEntry = ids[c.id];
          const recordSame =
            e !== undefined &&
            e.createdAt === c.createdAt &&
            (idEntry === undefined || idEntry.createdAt === c.createdAt);
          if (!c.connectionId && e && recordSame && !seen.has(e.connectionId)) {
            const material = credentialMaterial(vault?.integrations[c.id]);
            const fp = material && keysOk ? await this.deps.identities.credentialFingerprint(material) : null;
            c.connectionId = e.connectionId;
            c.provider = e.provider;
            if (e.setup) c.setup = e.setup;
            if (!fp || (e.credentialFingerprint && sameHex(fp, e.credentialFingerprint))) {
              // Same record, same credential (or none: the next sign-in is bound to the stored account).
              c.label = e.label;
              report.restored.push(c.id);
            } else {
              // Same record, another credential: the label waits until the account is proven the same.
              c.label = null;
              c.pendingRestore = {
                label: e.label,
                wasDefault: Object.values(slot!.providers).some(
                  (p) => p.defaultConnectionId === e.connectionId,
                ),
              };
              report.awaitingVerification.push(c.id);
            }
          } else {
            // A new record (added under an older version), or a different record reusing a handle.
            if (e) retire(file, e.connectionId);
            if (idEntry && idEntry.createdAt !== c.createdAt) dropIdentity.push(c.id);
            c.connectionId = newConnectionId(file, now);
            c.provider ??= providerFor(c);
            (e ? report.renewed : report.migrated).push(c.id);
          }
          c.connectionRevision ??= 0;
          seen.add(c.connectionId);
        }
        for (const c of file.integrations) {
          if (!c.provider) {
            c.provider = providerFor(c);
            dirty = true;
          }
          // Pending connections are stored disabled (a rolled-back 3.3.x must not use them either).
          if (isPending(c) && c.enabled) {
            c.enabled = false;
            dirty = true;
          }
        }
        // 2. What only the backup still knows: removed records, defaults, retired ids.
        if (slot) {
          for (const e of slot.entries) {
            if (!file.integrations.some((c) => c.id === e.handle)) {
              if (
                !file.retired.connectionIds.includes(e.connectionId) ||
                !file.retired.handles.includes(e.handle)
              ) {
                retire(file, e.connectionId, e.handle);
                report.retiredFromBackup.push(e.handle);
                dirty = true;
              }
            }
          }
          for (const id of slot.retired.connectionIds)
            if (!file.retired.connectionIds.includes(id)) {
              file.retired.connectionIds.push(id);
              dirty = true;
            }
          for (const h of slot.retired.handles)
            if (!file.retired.handles.includes(h) && !file.integrations.some((c) => c.id === h)) {
              file.retired.handles.push(h);
              dirty = true;
            }
          if (slot.defaultsRevision > file.defaultsRevision) {
            file.defaultsRevision = slot.defaultsRevision;
            dirty = true;
          }
          for (const [provider, p] of Object.entries(slot.providers)) {
            const mine = (file.providers[provider] ??= { defaultConnectionId: null, writesAsk: true });
            if (!(provider in before.providers)) {
              mine.writesAsk = p.writesAsk;
              const target = file.integrations.find((c) => c.connectionId === p.defaultConnectionId);
              if (target && !target.pendingRestore && report.restored.includes(target.id))
                mine.defaultConnectionId = p.defaultConnectionId;
              dirty = true;
            }
          }
        }
        // 3. Expired setups go before anything is loaded (§4.4). No readable expiry = expired (fail closed).
        file.integrations = file.integrations.filter((c) => {
          if (!setupExpired(c, now)) return true;
          retire(file, c.connectionId, c.id);
          clearDefault(file, c.connectionId);
          removedHandles.push(c.id);
          report.removedExpired.push(c.id);
          dirty = true;
          return false;
        });
        // 4. A default must be a finished connection of its provider.
        for (const [provider, p] of Object.entries(file.providers)) {
          if (!p.defaultConnectionId) continue;
          const t = file.integrations.find((c) => c.connectionId === p.defaultConnectionId);
          if (!t || isPending(t) || t.pendingRestore || providerFor(t) !== provider) {
            p.defaultConnectionId = null;
            file.defaultsRevision += 1;
            dirty = true;
          }
        }
        return dirty;
      },
      { write: (dirty) => dirty },
    );
    for (const handle of removedHandles) {
      await this.deps.vault.removeIntegration(handle).catch(() => undefined);
      if (keysOk) await this.deps.identities.removeEntry(handle).catch(() => undefined);
    }
    if (keysOk)
      for (const handle of dropIdentity)
        await this.deps.identities.removeEntry(handle).catch(() => undefined);
    if (report.removedExpired.length)
      this.deps.log?.(
        'info',
        `removed ${report.removedExpired.length} unfinished account setup(s) older than 24 hours`,
      );
    // A first backup even when nothing changed (fresh install, or slots lost).
    if (!changed && keysOk && !(await this.deps.backup.newest()))
      await this.writeBackup(await this.deps.store.read());
    return report;
  }

  /** The identities file can be used; an unreadable one is replaced (nothing is restored then, §9.5). */
  private async identitiesUsable(): Promise<boolean> {
    try {
      await this.deps.identities.read();
      return true;
    } catch (err) {
      if (!(err instanceof IdentityUnreadableError)) throw err;
      this.deps.log?.(
        'warn',
        'integration identities unreadable: starting new ones (labels are not restored)',
      );
      await this.deps.identities.reset();
      await this.deps.backup.reset();
      try {
        await this.deps.identities.read();
        return true;
      } catch {
        return false;
      }
    }
  }

  private async backupOriginalOnce(): Promise<void> {
    const original = this.deps.store.file;
    const copy = `${original}.pre-3.4`;
    if (await stat(copy).catch(() => null)) return;
    if (!(await stat(original).catch(() => null))) return;
    await copyFile(original, copy).catch((err: Error) =>
      this.deps.log?.('warn', `could not back up integrations.json: ${err.message}`),
    );
  }

  /**
   * Writes the next backup generation from a fully migrated file (never from one an older version stripped:
   * that would overwrite the very metadata the backup exists for).
   */
  async writeBackup(file: IntegrationsFile): Promise<void> {
    if (file.integrations.some((c) => !c.connectionId)) return;
    const vault = await this.deps.vault.read().catch(() => null);
    const ids = await this.deps.identities.entries();
    const entries: SlotEntry[] = [];
    for (const c of file.integrations) {
      const material = credentialMaterial(vault?.integrations[c.id]);
      entries.push({
        handle: c.id,
        connectionId: c.connectionId!,
        provider: providerFor(c),
        label: c.pendingRestore ? c.pendingRestore.label : (c.label ?? null),
        createdAt: c.createdAt,
        setup: c.setup ?? null,
        credentialFingerprint: material ? await this.deps.identities.credentialFingerprint(material) : null,
        subjectKey: ids[c.id]?.subjectKey ?? null,
      });
    }
    const body: Omit<SlotBody, 'format' | 'generation'> = {
      integrationsRevision: file.revision,
      writtenAt: new Date(this.now()).toISOString(),
      entries,
      providers: Object.fromEntries(
        Object.entries(file.providers).map(([k, v]) => [
          k,
          { defaultConnectionId: v.defaultConnectionId, writesAsk: v.writesAsk },
        ]),
      ),
      defaultsRevision: file.defaultsRevision,
      retired: { connectionIds: [...file.retired.connectionIds], handles: [...file.retired.handles] },
    };
    await this.deps.backup.write(body);
  }

  /**
   * Accepts the account a sign-in (or a pasted credential) proved, before its tokens are stored (§4.3):
   * a reconnect must be the same account; the same account must not be connected twice for one provider.
   * Refused tokens are never stored — and never revoked (revoking could end the other connection's grant).
   */
  async accept(config: IntegrationConfig, account: VerifiedAccount): Promise<void> {
    // A sign-in finishing after its setup's 24 hours is refused (the tokens are dropped).
    if (setupExpired(config, this.now()))
      throw new AccountRefusal('setup_expired', 'This setup took longer than 24 hours and was removed');
    const provider = providerFor(config);
    const existing = await this.deps.identities.entry(config.id);
    const subjectKey = account.subject
      ? await this.deps.identities.subjectKey(provider, account.scheme, account.issuer, account.subject)
      : null;
    // Bound to the verified account: a reconnect must prove the same one. A binding from a weaker check (the
    // credential itself) is replaced by a provider-verified one, never the other way round.
    const strong = (scheme: string) => scheme !== 'credential' && scheme !== 'none';
    if (
      existing?.subjectKey &&
      existing.createdAt === config.createdAt &&
      (existing.scheme === account.scheme || !strong(account.scheme) || strong(existing.scheme))
    ) {
      if (!subjectKey || !sameHex(subjectKey, existing.subjectKey)) {
        await this.markError(config.id, 'account_mismatch');
        throw new AccountRefusal(
          'account_mismatch',
          `This connection belongs to ${existing.display ?? 'another account'}: sign in with that account, or add a new one`,
        );
      }
    }
    if (subjectKey) {
      const file = await this.deps.store.read();
      const others = file.integrations.filter((c) => c.id !== config.id && providerFor(c) === provider);
      // Older connections of this provider may not be verified yet: verify them first (backfill), so a duplicate
      // can't slip through. For providers whose accounts can be verified, adding is refused rather than risked
      // while a signed-in older connection still can't be checked.
      await this.backfill(others);
      const ids = await this.deps.identities.entries();
      const vault = await this.deps.vault.read().catch(() => null);
      const verifiable = ['oidc', 'github'].includes(capabilitiesFor(provider).identity);
      for (const other of others) {
        const e = ids[other.id];
        if (e?.createdAt !== other.createdAt || !e.subjectKey) {
          const signedIn = credentialMaterial(vault?.integrations[other.id]) !== null;
          if (verifiable && signedIn && isPending(config) && !isPending(other))
            throw new AccountRefusal(
              'setup_incomplete',
              `Reconnect ${other.label ?? other.name} first, so duplicate accounts can be checked`,
            );
          continue;
        }
        if (e.subjectKey && sameHex(e.subjectKey, subjectKey)) {
          await this.markError(config.id, 'duplicate_account');
          throw new AccountRefusal(
            'duplicate_account',
            `This account is already connected here${other.label ? ` as ${other.label}` : ''}`,
          );
        }
      }
    }
    await this.deps.identities.setEntry(config.id, {
      connectionId: config.connectionId ?? '',
      provider,
      scheme: account.scheme,
      subjectKey,
      display: account.display?.slice(0, 200) ?? null,
      ...(subjectKey && account.profile ? { profile: account.profile } : {}),
      kind: account.kind,
      createdAt: config.createdAt,
      verifiedAt: new Date(this.now()).toISOString(),
    });
    await this.deps.store.update(config.id, (c) => {
      c.accountError = null;
    });
  }

  private async markError(handle: string, error: 'duplicate_account' | 'account_mismatch'): Promise<void> {
    await this.deps.store
      .update(handle, (c) => {
        c.accountError = error;
      })
      .catch(() => undefined);
  }

  /** Verifies connections that have credentials but no verified account yet (best effort). */
  async backfill(configs: IntegrationConfig[]): Promise<void> {
    if (!this.deps.verifier) return;
    const ids = await this.deps.identities.entries();
    for (const c of configs) {
      if (isPending(c) || (ids[c.id] && ids[c.id]!.createdAt === c.createdAt && ids[c.id]!.subjectKey))
        continue;
      await this.verify(c).catch(() => undefined);
    }
  }

  /**
   * Re-verifies one connection's account now: fills a missing identity (backfill) or, after a rollback, decides
   * whether withheld metadata comes back (§9.5). Returns what happened.
   */
  async verify(config: IntegrationConfig): Promise<'verified' | 'restored' | 'replaced' | 'unavailable'> {
    const account = await this.deps.verifier?.(config).catch(() => null);
    if (!account?.subject) return 'unavailable';
    const provider = providerFor(config);
    const subjectKey = await this.deps.identities.subjectKey(
      provider,
      account.scheme,
      account.issuer,
      account.subject,
    );
    const existing = await this.deps.identities.entry(config.id);
    const sameRecord = existing?.createdAt === config.createdAt;
    if (config.pendingRestore) {
      const same = sameRecord && existing?.subjectKey && sameHex(existing.subjectKey, subjectKey);
      await this.deps.store.transact((file) => {
        const c = file.integrations.find((x) => x.id === config.id);
        if (!c?.pendingRestore) return;
        if (same) {
          c.label = c.pendingRestore.label;
          if (c.pendingRestore.wasDefault) {
            const p = (file.providers[provider] ??= { defaultConnectionId: null, writesAsk: true });
            if (!p.defaultConnectionId) {
              p.defaultConnectionId = c.connectionId ?? null;
              file.defaultsRevision += 1;
            }
          }
        } else {
          // Another account was signed in under the older version: a new connection, no label (§9.5).
          retire(file, c.connectionId);
          clearDefault(file, c.connectionId);
          c.connectionId = newConnectionId(file, this.now());
          c.label = null;
        }
        delete c.pendingRestore;
        c.connectionRevision = (c.connectionRevision ?? 0) + 1;
      });
      if (!same) await this.storeIdentity(config, account, subjectKey);
      return same ? 'restored' : 'replaced';
    }
    if (!sameRecord || !existing?.subjectKey) {
      await this.storeIdentity(config, account, subjectKey);
      return 'verified';
    }
    return sameHex(existing.subjectKey, subjectKey) ? 'verified' : 'replaced';
  }

  private async storeIdentity(config: IntegrationConfig, account: VerifiedAccount, subjectKey: string) {
    const current = (await this.deps.store.get(config.id)) ?? config;
    await this.deps.identities.setEntry(config.id, {
      connectionId: current.connectionId ?? '',
      provider: providerFor(current),
      scheme: account.scheme,
      subjectKey,
      display: account.display?.slice(0, 200) ?? null,
      ...(account.profile ? { profile: account.profile } : {}),
      kind: account.kind,
      createdAt: current.createdAt,
      verifiedAt: new Date(this.now()).toISOString(),
    });
  }

  /** Connections waiting for re-verification after a rollback: try them now (each at most once per call). */
  async verifyWaiting(): Promise<void> {
    for (const c of await this.deps.store.list())
      if (c.pendingRestore) await this.verify(c).catch(() => undefined);
  }

  /**
   * Who the server itself says is signed in (who-am-i.ts): shown in the app, never used to tell
   * accounts apart (no subject). Kept on an existing entry; made as an unverified one otherwise.
   */
  async setDisplay(
    config: IntegrationConfig,
    answer: { display: string; profile?: IdentityEntry['profile'] },
  ): Promise<void> {
    const existing = await this.identityOf(config);
    const provider = providerFor(config);
    await this.deps.identities.setEntry(config.id, {
      connectionId: config.connectionId ?? '',
      provider,
      scheme: existing?.scheme ?? 'none',
      subjectKey: existing?.subjectKey ?? null,
      display: answer.display.slice(0, 200),
      ...(answer.profile
        ? { profile: answer.profile }
        : existing?.profile
          ? { profile: existing.profile }
          : {}),
      kind: existing?.kind ?? identityKindFor(provider),
      createdAt: config.createdAt,
      verifiedAt: existing?.verifiedAt ?? new Date(this.now()).toISOString(),
    });
  }

  /** The verified account of a connection, if this record's (shown in the app and to agents). */
  async identityOf(config: IntegrationConfig): Promise<IdentityEntry | undefined> {
    const e = await this.deps.identities.entry(config.id).catch(() => undefined);
    return e && e.createdAt === config.createdAt ? e : undefined;
  }

  /**
   * Removes a connection: its record, credentials and verified account; its ids are retired (never handed out
   * again) and it stops being anyone's default. Other connections are not touched. False if there is none.
   */
  async remove(handle: string): Promise<boolean> {
    const found = await this.deps.store.transact(
      (f) => {
        const c = f.integrations.find((i) => i.id === handle);
        if (!c) return false;
        f.integrations = f.integrations.filter((i) => i.id !== handle);
        retire(f, c.connectionId, c.id);
        clearDefault(f, c.connectionId);
        return true;
      },
      { write: (found) => found },
    );
    if (!found) return false;
    await this.deps.vault.removeIntegration(handle);
    await this.forget(handle);
    return true;
  }

  /** Forgets everything about a removed connection: ids retired by the caller's change, identity dropped here. */
  async forget(handle: string): Promise<void> {
    await this.deps.identities.removeEntry(handle).catch(() => undefined);
  }
}

/** What kind of account a provider has (for display and scheme). */
export function identityKindFor(provider: string): IdentityEntry['kind'] {
  const caps = capabilitiesFor(provider);
  if (provider === 'filesystem') return 'folders';
  if (provider.startsWith('remote:')) return 'server';
  if (caps.identity === 'oidc') return 'email';
  if (caps.identity === 'github') return 'login';
  if (caps.noun.one === 'workspace') return 'workspace';
  return PROVIDER_CAPABILITIES[provider] ? 'email' : 'none';
}
