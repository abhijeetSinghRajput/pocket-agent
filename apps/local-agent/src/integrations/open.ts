import { makeVerifier } from './account-verify.js';
import { Accounts } from './accounts.js';
import type { IntegrationConfig } from './config.js';
import type { FetchFn } from './google-oauth.js';
import type { GoogleBroker } from './google-broker.js';
import { IdentityVault } from './identities.js';
import { MetaBackup, type WriteStep, type SlotName } from './meta-backup.js';
import { guardedFetch } from './net-guard.js';
import { IntegrationStore } from './store.js';
import { Vault, type Protector } from './vault.js';

/**
 * The integration files of one agent home, wired together (Milestone 7): config store, credential vault,
 * identities, rollback backup, and the accounts layer that keeps them consistent. Every process that changes
 * integrations (the running agent, the CLI) opens them through here, so the backup is written after every change
 * and setups are cleaned up before anything is loaded.
 */
export interface OpenedIntegrations {
  store: IntegrationStore;
  vault: Vault;
  identities: IdentityVault;
  backup: MetaBackup;
  accounts: Accounts;
}

export function openIntegrations(
  home: string,
  opts: {
    googleBroker?: GoogleBroker;
    vaultProtector?: Protector;
    identityProtector?: Protector;
    fetch?: FetchFn;
    now?: () => number;
    log?: (level: 'info' | 'warn', msg: string) => void;
    /** Tests: crash simulation in the backup writer. */
    backupStep?: (step: WriteStep, slot: SlotName) => void | Promise<void>;
  } = {},
): OpenedIntegrations {
  const store = IntegrationStore.inHome(home);
  const vault = Vault.inHome(home, opts.vaultProtector);
  const identities = IdentityVault.inHome(home, opts.identityProtector);
  const backup = MetaBackup.inHome(home, () => identities.metaKey(), opts.backupStep);
  const fetchFor = (c: IntegrationConfig): FetchFn =>
    opts.fetch ?? (c.allowPrivateNetwork ? fetch : guardedFetch());
  const accounts = new Accounts({
    home,
    store,
    vault,
    identities,
    backup,
    verifier: makeVerifier(vault, fetchFor, opts.googleBroker),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  store.afterWrite = (file) => accounts.writeBackup(file);
  store.onAfterWriteError = (err) => opts.log?.('warn', `integration backup not written: ${err.message}`);
  return { store, vault, identities, backup, accounts };
}
