import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  capabilitiesFor,
  classifyChallenge,
  connectorById,
  connectorFor,
  labelProblem,
  managedScopes,
  nextAuthState,
  stickyProbeKind,
  type ConnectorDefinition,
  type RequestKind,
  type ManagedStrategy,
} from '@pocket-agent/core';
import { openSealedSecret, SealError } from '@pocket-agent/core/sealed-secret';
import type {
  IntegrationAction,
  IntegrationErrorCode,
  IntegrationRequestPayload,
  IntegrationResultPayload,
} from '@pocket-agent/protocol';
import { bearerOf, credentialAccount, githubAccount, googleAccount, oidcAccount } from './account-verify.js';
import {
  AccountRefusal,
  credentialMaterial,
  freshIds,
  handleFor,
  providerFor,
  setupExpired,
  SETUP_TTL_MS,
  type Accounts,
  type VerifiedAccount,
} from './accounts.js';
import { TEMPLATES } from './catalog.js';
import { checkConversion, ConvertRefusal, convertToConnector } from './convert.js';
import { isPending, type IntegrationConfig, type IntegrationInput } from './config.js';
import type { McpGateway } from './gateway.js';
import { exchangeCodeWithIdentity, type FetchFn, type PhoneSignIns } from './google-oauth.js';
import { probeServer, type DetectedBy } from './auth-probe.js';
import { BlockedAddressError, guardedFetch, resolveChecked, type Resolver } from './net-guard.js';
import {
  OAuthFlowError,
  revokeTokens,
  type CodeSignIns,
  type DeviceSignIns,
  type DeviceStart,
} from './oauth-flows.js';
import { ensurePcKey } from './pc-key.js';
import { assertPolicyAllowed, isSensitive } from './policy.js';
import { mirrorOf, type MirrorExtras } from './snapshot.js';
import type { IntegrationStore } from './store.js';
import { toolFingerprint } from './tool-fingerprint.js';
import type { OAuthTokens, Vault } from './vault.js';
import type { GoogleBroker } from './google-broker.js';

/**
 * Changes to this PC's integrations asked from the app (docs/mcp-integrations-ui-plan.md §6).
 * The PC decides: it applies only what the phone may do, one request at a time.
 *
 * - Phone may: add catalog integrations (Gmail, GitHub) and https remote servers (untrusted, every
 *   tool asks, public addresses only), turn integrations and agents on/off, set tool policies
 *   (never Allow on a sensitive tool), test, sign in/out with Google, set a declared secret.
 * - Phone may not: add or edit a program (command, path, script) or a folder, change a CLI
 *   integration's connection settings, or let a server reach private addresses.
 * - Every request id is remembered for 24 hours with its answer: a repeat gets the same answer
 *   and does nothing again (plan §9.6). Remove, secret and sign-out need the current revision.
 */

/** The active registry connector Pocket Agent signs in to itself (managed), for an exact registry host. */
function managedConnectorFor(url: string): ConnectorDefinition | null {
  const known = connectorFor({ url });
  const def = known ? connectorById(known.id) : null;
  return def?.auth.some((x) => x.kind === 'managed') ? def : null;
}

const LOG_TTL_MS = 24 * 60 * 60_000;
const LOG_MAX = 2000;

type Answer = IntegrationResultPayload & { sendBinding?: string };

/** requestId → answer, persisted, 24 h, at most 2,000. */
export class RequestLog {
  private entries = new Map<string, { at: number; answer: Answer }>();
  private loaded = false;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const raw = await readFile(this.file, 'utf8').catch(() => null);
    if (!raw) return;
    try {
      const data = JSON.parse(raw) as Record<string, { at: number; answer: Answer }>;
      for (const [id, e] of Object.entries(data)) this.entries.set(id, e);
    } catch {
      // unreadable: start empty (a replay is then refused by revision / sealing checks too)
    }
  }

  async get(id: string): Promise<Answer | undefined> {
    await this.load();
    const e = this.entries.get(id);
    return e && this.now() - e.at < LOG_TTL_MS ? e.answer : undefined;
  }

  async put(id: string, answer: Answer): Promise<void> {
    await this.load();
    this.entries.set(id, { at: this.now(), answer });
    const cutoff = this.now() - LOG_TTL_MS;
    for (const [k, e] of this.entries) if (e.at < cutoff) this.entries.delete(k);
    while (this.entries.size > LOG_MAX) this.entries.delete(this.entries.keys().next().value!);
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.entries)), { mode: 0o600 });
    await rename(tmp, this.file);
  }
}

export interface RemoteDeps {
  googleBroker?: GoogleBroker;
  emailApprovalsEnabled?: () => boolean;
  home: string;
  store: IntegrationStore;
  vault: Vault;
  gateway: McpGateway;
  signIns: PhoneSignIns;
  /** This PC's device id (sealed secrets are bound to it). */
  deviceId: string;
  /** Where Google redirects after a sign-in from the phone: `<api>/integrations/google/callback`. */
  callbackUrl: string;
  /** Changes were made: send a new snapshot. */
  onChanged: () => void;
  /** Milestone 6 sign-ins (device flow / code flow); absent → those actions are not supported. */
  devices?: DeviceSignIns;
  codes?: CodeSignIns;
  /** Where any provider redirects after a code-flow sign-in: `<api>/integrations/oauth/callback`. */
  oauthCallbackUrl?: string;
  /** Pending device sign-ins and server icons, for the mirror in answers. */
  mirrorExtras?: MirrorExtras;
  fetch?: FetchFn;
  resolver?: Resolver;
  log?: (level: 'info' | 'warn', msg: string) => void;
  now?: () => number;
  /** Milestone 7: several accounts per provider (ids, identities, setup, backup). */
  accounts?: Accounts;
}

class Refusal extends Error {
  constructor(
    readonly code: IntegrationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const refuse = (code: IntegrationErrorCode, message: string): never => {
  throw new Refusal(code, message);
};

/** Actions that need the caller's view of the current revision. */
const NEEDS_REVISION = new Set<IntegrationAction['action']>([
  'remove',
  'secret_set',
  'google_signout',
  'oauth_signout',
]);

export class IntegrationRemote {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly requests: RequestLog;

  constructor(private readonly deps: RemoteDeps) {
    this.requests = new RequestLog(path.join(deps.home, 'integration-requests.json'), deps.now);
  }

  /** Handles one request from the app; always answers (never throws). Serialised. */
  handle(payload: IntegrationRequestPayload): Promise<Answer> {
    const run = this.queue.then(() => this.handleNow(payload));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async handleNow(p: IntegrationRequestPayload): Promise<Answer> {
    if (p.request.action === 'gmail_send') return this.sendGmail(p, p.request);
    const earlier = await this.requests.get(p.requestId);
    if (earlier) return earlier; // a repeat: the same answer, nothing done again
    let answer: Answer;
    let changed = false;
    try {
      const result = await this.apply(p);
      changed = result.changed;
      answer = {
        requestId: p.requestId,
        ok: true,
        revision: await this.deps.store.revision(),
        ...(result.integrationId ? await this.mirror(result.integrationId) : {}),
        ...(result.authUrl ? { authUrl: result.authUrl } : {}),
        ...(result.device ? { device: result.device } : {}),
      };
    } catch (err) {
      const r =
        err instanceof Refusal
          ? err
          : err instanceof AccountRefusal
            ? new Refusal(err.code, err.message)
            : new Refusal('failed', err instanceof Error ? err.message.slice(0, 300) : 'failed');
      answer = {
        requestId: p.requestId,
        ok: false,
        error: { code: r.code, message: r.message.slice(0, 300) },
        revision: await this.deps.store.revision().catch(() => 0),
      };
    }
    // The device user code is answered once and never written to disk (a replay asks to start again).
    const { device: _shownOnce, ...kept } = answer as Answer & { device?: unknown };
    await this.requests.put(p.requestId, kept as Answer);
    this.deps.log?.(
      'info',
      `integration request ${p.request.action}${'integrationId' in p.request && p.request.integrationId ? ` ${p.request.integrationId}` : ''}: ${answer.ok ? 'done' : answer.error!.code}`,
    );
    if (changed) this.deps.onChanged();
    return answer;
  }

  private async sendGmail(
    p: IntegrationRequestPayload,
    request: Extract<IntegrationAction, { action: 'gmail_send' }>,
  ): Promise<Answer> {
    const { store, gateway } = this.deps;
    const file = await store.read();
    const result = { requestId: p.requestId, revision: file.revision };
    const fail = (code: IntegrationErrorCode, message: string): Answer => ({
      ...result,
      ok: false,
      error: { code, message },
    });
    if (p.deviceId !== this.deps.deviceId) return fail('invalid', 'This request is for another PC.');
    const key = `email:${p.requestId}`;
    const sendBinding = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous = await this.requests.get(key);
    if (previous) {
      const { sendBinding: recordedBinding, ...recorded } = previous;
      return recordedBinding === sendBinding
        ? recorded
        : fail('replayed', 'This send already belongs to a different account or message.');
    }
    if (!file.phoneChanges || !this.deps.emailApprovalsEnabled?.())
      return fail('policy_refused', 'Email approvals or changes from the app are turned off on this PC.');
    const config = file.integrations.find(
      (item) => item.id === request.integrationId && item.connectionId === request.connectionId,
    );
    if (!config?.enabled || config.template !== 'gmail' || isPending(config))
      return fail('not_found', 'That Gmail account is no longer connected.');
    // Write ahead of the external operation. After an interruption, the same request can recover
    // a receipt, but can never send the message a second time.
    const unknown = fail('delivery_unknown', 'Delivery was not confirmed. Check Sent before sending again.');
    await this.requests.put(key, { ...unknown, sendBinding });
    let answer: Answer;
    try {
      const sent = await gateway.sendEmailFromApp(config.id, request.senderEmail, request.draft);
      answer = sent.receipt
        ? { ...result, ok: true, emailReceipt: sent.receipt }
        : sent.unknown
          ? fail('delivery_unknown', sent.error)
          : fail('policy_refused', sent.error);
    } catch {
      // A throw here means preflight could not open the selected connection. The gateway converts
      // all failures after calling Gmail into an unknown delivery outcome.
      answer = fail(
        'policy_refused',
        'The selected Gmail account could not be opened. Reconnect it and retry.',
      );
    }
    await this.requests.put(key, { ...answer, sendBinding });
    return answer;
  }

  private async mirror(id: string): Promise<{ integration?: Answer['integration'] }> {
    const part = this.deps.gateway.parts().find((x) => x.config.id === id);
    const vault = await this.deps.vault.read().catch(() => null);
    if (!part) return {};
    // The stored record (current revision and settings), as in the snapshot; the gateway only adds live status.
    const stored = (await this.deps.store.read()).integrations.find((c) => c.id === id) ?? part.config;
    return { integration: mirrorOf(stored, part.status, vault, this.deps.mirrorExtras) };
  }

  private async apply(
    p: IntegrationRequestPayload,
  ): Promise<{ changed: boolean; integrationId?: string; authUrl?: string; device?: DeviceStart }> {
    const { store, vault, gateway } = this.deps;
    const r = p.request;
    if (p.deviceId !== this.deps.deviceId) refuse('invalid', 'This request is for another PC');
    const file = await store.read();
    if (!file.phoneChanges && r.action !== 'test') {
      refuse(
        'phone_changes_off',
        'Changes from the app are turned off on this PC (pocket-agent mcp phone-changes enable)',
      );
    }
    const existing =
      'integrationId' in r && r.integrationId
        ? file.integrations.find((i) => i.id === r.integrationId)
        : undefined;
    // Milestone 7: a request may name the connection by its id too; both must name the same one.
    if ('connectionId' in r && r.connectionId && r.action !== 'set_default') {
      if (!existing || existing.connectionId !== r.connectionId)
        refuse(existing ? 'invalid' : 'not_found', 'This request is for another connection');
    }
    // Revisions: one connection's own (3.4.0+ apps) or the PC-wide one (every app).
    if (p.ifConnectionRevision !== undefined && existing) {
      if (p.ifConnectionRevision !== (existing.connectionRevision ?? 0))
        refuse('stale', 'This account changed meanwhile; reload and try again');
    } else if (NEEDS_REVISION.has(r.action)) {
      if (p.ifRevision === undefined) refuse('invalid', 'This change needs the current revision');
      if (p.ifRevision !== file.revision)
        refuse('stale', 'The integrations changed meanwhile; reload and try again');
    }
    // An unfinished setup past its 24 hours can't be used or changed: it is removed now.
    if (existing && setupExpired(existing, this.now())) {
      await this.deps.accounts?.prepare();
      await gateway.reload();
      this.deps.onChanged();
      refuse('setup_expired', 'This setup took longer than 24 hours and was removed');
    }
    const need = (): IntegrationConfig => existing ?? refuse('not_found', 'No such integration on this PC');

    switch (r.action) {
      case 'gmail_send':
        return refuse('invalid', 'Send must use the email request path');
      case 'add': {
        const template = TEMPLATES[r.template] ?? refuse('not_supported', 'This PC has no such template');
        if (
          template.needs === 'google-sign-in' &&
          !this.deps.googleBroker &&
          !(await vault.getGoogleClient())
        ) {
          refuse(
            'not_configured',
            'Set up the Google client on the PC first: pocket-agent mcp google client --file <client.json>',
          );
        }
        // The registry connector of the template (gmail → gmail, google_calendar → google-calendar).
        const provider = connectorFor({ template: r.template })?.id ?? r.template;
        let input: IntegrationInput;
        if (r.connection) {
          // "Add another account" (Milestone 7): fresh ids, pending until finished, never usable before that.
          if (!this.deps.accounts) refuse('not_supported', 'Not supported by this PC');
          this.checkLabel(r.connection.label, provider, file.integrations);
          const ids = freshIds(provider, file, this.now());
          input = {
            ...template.build({ id: ids.handle }),
            connectionId: ids.connectionId,
            provider,
            label: r.connection.label ?? null,
            ...this.pendingSetup(),
            origin: 'phone',
            trust: 'trusted',
          };
        } else {
          input = {
            // Without "add another account" a second one is refused (`exists`), as for older apps; only a usual
            // handle that was used before and removed is replaced by a fresh one (handles are never reused).
            ...template.build({
              id:
                r.integrationId ??
                (file.integrations.some((i) => i.id === template.build({}).id)
                  ? template.build({}).id
                  : handleFor(template.build({}).id, provider, file)),
            }),
            origin: 'phone',
            trust: 'trusted',
          };
        }
        await this.add(input);
        await this.probeAndStore(input.id);
        return { changed: true, integrationId: input.id };
      }
      case 'add_remote': {
        const url = new URL(r.url);
        if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
          refuse('invalid', 'Remote servers from the app must be https:// on port 443');
        }
        // A service Pocket Agent signs in to itself (exact registry host): add the connector, not a custom server.
        const known = managedConnectorFor(url.toString());
        if (known) {
          refuse(
            'use_connector',
            `${known.name} is built in: add it from the catalog to sign in with Google`,
          );
        }
        try {
          await resolveChecked(url.hostname, this.deps.resolver);
        } catch (err) {
          if (err instanceof BlockedAddressError) refuse('blocked_address', err.message);
          refuse('invalid', `Could not find ${url.hostname}`);
        }
        const provider = `remote:${url.hostname.toLowerCase().replace(/\.$/, '')}`;
        if (r.connection) {
          if (!this.deps.accounts) refuse('not_supported', 'Not supported by this PC');
          this.checkLabel(r.connection.label, provider, file.integrations);
        }
        const ids = r.connection ? freshIds(provider, file, this.now()) : null;
        const id =
          ids?.handle ??
          r.integrationId ??
          this.freeId(slug(r.name), file.integrations, file.retired.handles);
        const input: IntegrationInput = {
          id,
          name: r.name,
          template: 'remote',
          transport: { type: 'http', url: url.toString(), headers: {} },
          origin: 'phone',
          // From the Browse list (the server checked the address is the listing's): trusted; typed by hand: not.
          trust: r.listed ? 'trusted' : 'untrusted',
          allowPrivateNetwork: false,
          agents: r.agents ?? 'all',
          ...(ids
            ? {
                connectionId: ids.connectionId,
                provider,
                label: r.connection?.label ?? null,
                ...this.pendingSetup(),
              }
            : {}),
        };
        await this.add(input);
        await this.probeAndStore(id);
        return { changed: true, integrationId: id };
      }
      case 'update': {
        const config = need();
        if (r.label !== undefined) {
          // The PC is the source of truth for connections added on it (D7).
          if (config.origin === 'cli') refuse('cli_only', 'This name can only be changed on the PC');
          this.checkLabel(r.label, providerFor(config), file.integrations, config.id);
        }
        const toolChanges = Object.entries(r.tools ?? {});
        // Validate everything before changing anything.
        const checked = toolChanges.map(([name, policy]) => {
          const tool = gateway.cachedTool(config.id, name);
          if (!tool) refuse('invalid', `Unknown tool "${name}" (test the connection first)`);
          try {
            assertPolicyAllowed(config, tool!, policy);
          } catch (err) {
            refuse('policy_refused', (err as Error).message);
          }
          return { name, policy, fp: toolFingerprint(tool!) };
        });
        // Only a server added by its address (the server checked it is in the Browse list); never back to untrusted.
        if (r.trusted && config.template !== 'remote')
          refuse('invalid', 'Only servers added by their address can be trusted this way');
        // An unfinished setup stays off until it is finished.
        if (r.enabled === true && isPending(config))
          refuse('setup_incomplete', 'Finish setting this account up first');
        await store.update(config.id, (c) => {
          if (r.enabled !== undefined) c.enabled = r.enabled;
          if (r.agents !== undefined) c.agents = r.agents;
          if (r.label !== undefined) c.label = r.label;
          if (r.trusted) c.trust = 'trusted';
          for (const t of checked) {
            c.tools[t.name] = t.policy;
            c.fingerprints[t.name] = t.fp;
            c.changedTools = c.changedTools.filter((x) => x !== t.name);
          }
        });
        await gateway.reload();
        return { changed: true, integrationId: config.id };
      }
      case 'remove': {
        const config = need();
        // Only this connection: its ids are never handed out again, and it stops being anyone's default.
        if (this.deps.accounts) await this.deps.accounts.remove(config.id);
        else {
          await store.remove(config.id);
          await vault.removeIntegration(config.id);
        }
        this.deps.signIns.cancel(config.id);
        this.deps.devices?.cancel(config.id);
        this.deps.codes?.cancel(config.id);
        await gateway.reload();
        return { changed: true };
      }
      case 'test': {
        const config = need();
        const status = await gateway.test(config.id);
        // After a rollback: the account is verified again here, so withheld labels can come back (§9.5).
        if (config.pendingRestore) await this.deps.accounts?.verify(config).catch(() => undefined);
        if (status.state === 'ready') {
          await store.update(config.id, (c) => {
            c.lastOkAt = new Date(this.now()).toISOString();
          });
          // That write moved the connection's revision: the gateway (and so the mirror the app reads revisions from)
          // must see it, or the app's next sign-out, removal or label change is refused as stale.
          await gateway.reload();
        } else if (config.pendingRestore) await gateway.reload();
        return { changed: true, integrationId: config.id };
      }
      case 'google_start': {
        const config = need();
        if (config.auth.kind !== 'google') refuse('invalid', 'This integration does not use Google sign-in');
        if (r.managed && !this.deps.googleBroker)
          refuse(
            'not_configured',
            'Pocket Agent sign-in with Google needs secure token storage, available on Windows PCs for now',
          );
        const client =
          r.managed ??
          (await vault.getGoogleClient()) ??
          refuse('not_configured', 'No custom Google client on this PC');
        if (r.redirectUri !== this.deps.callbackUrl) refuse('invalid', 'Unexpected redirect address');
        const url = this.deps.signIns.start(
          config.id,
          client,
          r.managed ? this.managedScopesOf(config) : config.auth.kind === 'google' ? config.auth.scopes : [],
          {
            state: r.state,
            pendingRequestId: r.pendingRequestId,
            redirectUri: r.redirectUri,
            ...(r.managed ? { managed: r.managed } : {}),
          },
        );
        return { changed: false, authUrl: url };
      }
      case 'google_code': {
        const config = need();
        const pending =
          this.deps.signIns.take(config.id, r.state, r.pendingRequestId) ??
          refuse('oauth_failed', 'This sign-in was not started here, already used, or expired');
        let signedIn: Awaited<ReturnType<typeof exchangeCodeWithIdentity>> | undefined;
        try {
          if (pending.managed) {
            const result = await this.deps.googleBroker!({
              grant: 'code',
              integrationId: config.id,
              pendingRequestId: r.pendingRequestId,
              code: r.code,
              verifier: pending.verifier,
              // Which connector's scopes apply (the broker checks them per connector from M8.4).
              ...(connectorById(providerFor(config)) ? { connector: providerFor(config) } : {}),
            });
            if (result.clientId !== pending.managed.clientId || !result.refreshToken)
              refuse('oauth_failed', 'Google connection could not be verified');
            signedIn = {
              identity: result.identity,
              tokens: {
                refreshToken: result.refreshToken!,
                accessToken: result.accessToken,
                expiresAt: result.expiresAt,
                scope: result.scope,
                obtainedAt: new Date(this.now()).toISOString(),
                ...(result.identity.email ? { email: result.identity.email } : {}),
                managed: { clientId: result.clientId, subject: result.identity.subject },
              },
            };
          } else {
            const client =
              (await vault.getGoogleClient()) ??
              refuse('not_configured', 'No custom Google client on this PC');
            signedIn = await exchangeCodeWithIdentity(client, pending, r.code, this.deps.fetch);
          }
        } catch (err) {
          refuse('oauth_failed', (err as Error).message);
        }
        // Who signed in, before anything is stored (Milestone 7 §4.3): refused tokens are dropped, not revoked.
        await this.acceptAccount(config, googleAccount(signedIn!.identity));
        await vault.setGoogleTokens(config.id, signedIn!.tokens);
        await store.update(config.id, (c) => {
          if (c.auth.kind === 'google') c.auth.mode = pending.managed ? 'managed' : 'custom';
          if (isPending(c)) {
            c.setup = { state: 'complete', createdAt: c.setup!.createdAt, expiresAt: null };
            c.enabled = true;
          }
          c.accountError = null;
        });
        await gateway.reload();
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'google_signout': {
        const config = need();
        // The verified account stays bound: signing in again must be the same account.
        await vault.setGoogleTokens(config.id, undefined);
        await store.touch(config.id);
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'probe': {
        const config = need();
        if (config.transport.type === 'stdio' || config.auth.kind === 'google') {
          refuse('invalid', 'Only remote servers are checked this way');
        }
        await this.probeAndStore(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'oauth_device_start': {
        const config = need();
        if (!this.deps.devices) refuse('not_supported', 'Not supported by this PC');
        if (config.oauth?.method !== 'device')
          refuse('not_supported', 'This integration has no device sign-in');
        try {
          const device = await this.deps.devices!.start(config.id, config.oauth!);
          return { changed: true, integrationId: config.id, device };
        } catch (err) {
          if (err instanceof OAuthFlowError) refuse(err.code, err.message);
          throw err;
        }
      }
      case 'oauth_cancel': {
        const config = need();
        this.deps.devices?.cancel(config.id);
        this.deps.codes?.cancel(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'oauth_start': {
        const config = need();
        if (!this.deps.codes || !this.deps.oauthCallbackUrl)
          refuse('not_supported', 'Not supported by this PC');
        if (config.oauth?.method !== 'code')
          refuse('not_supported', 'This integration has no browser sign-in');
        if (r.redirectUri !== this.deps.oauthCallbackUrl) refuse('invalid', 'Unexpected redirect address');
        try {
          const authUrl = await this.deps.codes!.start(config.id, config.oauth!, {
            state: r.state,
            pendingRequestId: r.pendingRequestId,
            redirectUri: r.redirectUri,
          });
          return { changed: false, authUrl };
        } catch (err) {
          if (err instanceof OAuthFlowError) refuse(err.code, err.message);
          throw err;
        }
      }
      case 'oauth_code': {
        const config = need();
        if (!this.deps.codes || config.oauth?.method !== 'code') refuse('not_supported', 'Not supported');
        let result: { tokens: OAuthTokens; idToken?: string } | undefined;
        try {
          result = await this.deps.codes!.finishWithIdToken(config.id, config.oauth!, {
            state: r.state,
            pendingRequestId: r.pendingRequestId,
            code: r.code,
            ...(r.iss !== undefined ? { iss: r.iss } : {}),
          });
        } catch (err) {
          if (err instanceof OAuthFlowError) refuse(err.code, err.message);
          throw err;
        }
        await this.acceptAccount(
          config,
          providerFor(config) === 'github'
            ? await githubAccount(this.fetchFor(config), result!.tokens.accessToken)
            : oidcAccount(result!.idToken, config.oauth!.issuer, result!.tokens.clientId, this.now()),
        );
        await vault.setOAuthTokens(config.id, result!.tokens);
        await store.touch(config.id);
        await gateway.reload();
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'oauth_signout': {
        const config = need();
        this.deps.devices?.cancel(config.id);
        this.deps.codes?.cancel(config.id);
        const tokens = await vault.getOAuthTokens(config.id);
        if (tokens && config.oauth)
          await revokeTokens(this.fetchFor(config), config.oauth, tokens).catch(() => false);
        await vault.setOAuthTokens(config.id, undefined);
        await store.transact(() => undefined);
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'convert_to_connector': {
        const config = need();
        try {
          const def = checkConversion(config, r.connector, 'phone');
          // Already this connector: nothing to do (a repeated conversion never changes anything).
          if (!def) return { changed: false, integrationId: config.id };
          await convertToConnector(this.deps, config, def);
        } catch (err) {
          if (err instanceof ConvertRefusal) refuse(err.code, err.message);
          throw err;
        }
        this.deps.signIns.cancel(config.id);
        this.deps.devices?.cancel(config.id);
        this.deps.codes?.cancel(config.id);
        await gateway.reload();
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'secret_set': {
        const config = need();
        const declared = config.secrets.some((s) => s.name === r.secretName);
        // A remote server added from the phone may get a bearer token; nothing else may be added.
        const remoteToken =
          !declared &&
          config.origin === 'phone' &&
          config.template === 'remote' &&
          r.secretName === 'Authorization';
        if (!declared && !remoteToken) refuse('invalid', `${config.name} has no secret "${r.secretName}"`);
        const key = await ensurePcKey(vault);
        if ((await vault.read()).retiredKeyIds.includes(r.sealed.keyId) || r.sealed.keyId !== key.keyId) {
          refuse('key_mismatch', "Sealed for another key of this PC: verify the PC's key again");
        }
        let value: string;
        try {
          value = openSealedSecret(
            r.sealed,
            { privateKey: key.privateKey, publicKey: key.publicKeyBytes },
            {
              deviceId: p.deviceId,
              integrationId: config.id,
              secretName: r.secretName,
              requestId: p.requestId,
              keyId: key.keyId,
            },
          );
        } catch (err) {
          refuse(
            'seal_failed',
            err instanceof SealError
              ? `Could not open the secret (${err.code})`
              : 'Could not open the secret',
          );
        }
        // Whose token it is, before it is stored (Milestone 7 §4.3).
        const stored = (await vault.read()).integrations[config.id];
        const nextSecrets = { ...(stored?.secrets ?? {}), [r.secretName]: value! };
        const provider = providerFor(config);
        const bearer = bearerOf(nextSecrets);
        await this.acceptAccount(
          config,
          provider === 'github' && bearer
            ? await githubAccount(this.fetchFor(config), bearer)
            : credentialAccount(provider, credentialMaterial({ secrets: nextSecrets })!),
        );
        await vault.setSecret(config.id, r.secretName, value!);
        await store.update(config.id, (c) => {
          if (remoteToken) c.secrets.push({ name: 'Authorization', target: 'header', prefix: 'Bearer ' });
        });
        await gateway.reload();
        await gateway.reload();
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      // ---- Milestone 7: several accounts per provider
      case 'copy_policies': {
        const config = need();
        if (!isPending(config)) refuse('invalid', 'Settings can be copied only while adding the account');
        if (config.copiedFrom) refuse('invalid', 'Settings were already copied for this account');
        const from = file.integrations.find((i) => i.id === r.fromIntegrationId);
        if (!from || from.connectionId !== r.fromConnectionId)
          refuse('not_found', 'No such account to copy from');
        if (from!.id === config.id || isPending(from!))
          refuse('invalid', 'Copy from an account that is set up');
        if (providerFor(from!) !== providerFor(config))
          refuse('invalid', 'Settings can be copied only between accounts of the same integration');
        // A one-time copy (D8): nothing stays linked. Sensitive tools stay Ask/Off (Allow is clamped to Ask).
        await store.update(config.id, (c) => {
          for (const [name, policy] of Object.entries(from!.tools)) {
            const tool = gateway.cachedTool(from!.id, name) ??
              gateway.cachedTool(config.id, name) ?? { name };
            c.tools[name] = policy === 'allow' && isSensitive(c, tool) ? 'ask' : policy;
          }
          c.agents = structuredClone(from!.agents);
          c.copiedFrom = { connectionId: from!.connectionId!, at: new Date(this.now()).toISOString() };
        });
        await gateway.reload();
        return { changed: true, integrationId: config.id };
      }
      case 'complete_setup': {
        const config = need();
        if (!isPending(config)) refuse('invalid', 'This account is already set up');
        this.checkLabel(r.label, providerFor(config), file.integrations, config.id);
        await this.requireSignedInAndVerified(config);
        await store.update(config.id, (c) => {
          c.label = r.label;
          c.setup = { state: 'complete', createdAt: c.setup!.createdAt, expiresAt: null };
          c.enabled = true;
          c.accountError = null;
        });
        await gateway.reload();
        return { changed: true, integrationId: config.id };
      }
      case 'set_default': {
        if (r.ifDefaultsRevision !== file.defaultsRevision)
          refuse('stale', 'The default account changed meanwhile; reload and try again');
        if (!capabilitiesFor(r.provider).defaultForReading)
          refuse('not_supported', 'This integration has no default account');
        if (r.connectionId) {
          const target = file.integrations.find((i) => i.connectionId === r.connectionId);
          if (!target || providerFor(target) !== r.provider) refuse('not_found', 'No such account');
          if (isPending(target!) || target!.pendingRestore)
            refuse('setup_incomplete', 'Finish setting this account up first');
        }
        await store.transact((f) => {
          const p = (f.providers[r.provider] ??= { defaultConnectionId: null, writesAsk: true });
          p.defaultConnectionId = r.connectionId;
          f.defaultsRevision += 1;
        });
        await gateway.reload();
        return { changed: true };
      }
    }
  }

  private async add(input: IntegrationInput): Promise<void> {
    try {
      await this.deps.store.add(input);
    } catch (err) {
      const msg = (err as Error).message;
      refuse(/already exists/.test(msg) ? 'exists' : 'invalid', msg.slice(0, 300));
    }
    await this.deps.gateway.reload();
  }

  /** The network a request about this integration may use (the guard, unless the CLI allowed private). */
  private fetchFor(config: IntegrationConfig): FetchFn {
    return this.deps.fetch ?? (config.allowPrivateNetwork ? fetch : guardedFetch(this.deps.resolver));
  }

  /** Checks how the server authenticates and keeps the result (best effort: never fails the request). */
  private async probeAndStore(
    id: string,
    at: { resourceMetadata?: string; detectedBy?: DetectedBy; challenged?: boolean } = {},
  ): Promise<void> {
    const config = await this.deps.store.get(id);
    if (!config || config.transport.type === 'stdio' || config.auth.kind === 'google') return;
    const result = await probeServer(config.transport.url, this.fetchFor(config), {
      template: config.template,
      ...(at.resourceMetadata ? { resourceMetadata: at.resourceMetadata } : {}),
      ...(at.detectedBy ? { detectedBy: at.detectedBy } : {}),
    }).catch(() => null);
    if (!result) return;
    const now = new Date(this.now()).toISOString();
    await this.deps.store.update(id, (c) => {
      // Sticky (M8.3): once a challenge was seen, a later probe never makes the server "no sign-in" again.
      const seen = c.probe?.authRequiredSeenAt ?? (at.challenged ? now : undefined);
      const kind = stickyProbeKind(result.kind, seen ?? null);
      c.probe = {
        kind,
        signInUnavailable: result.signInUnavailable,
        serverDocs: result.serverDocs,
        checkedAt: now,
        ...(result.detectedBy ? { detectedBy: result.detectedBy } : {}),
        ...(kind === 'none' && result.provisional ? { provisional: true } : {}),
        ...(seen ? { authRequiredSeenAt: seen } : {}),
        ...(at.challenged
          ? { lastRediscoveryAt: now }
          : c.probe?.lastRediscoveryAt
            ? { lastRediscoveryAt: c.probe.lastRediscoveryAt }
            : {}),
        ...(result.suggestedConnector ? { suggestedConnector: result.suggestedConnector } : {}),
      };
      if (result.oauth) c.oauth = result.oauth;
    });
    await this.deps.gateway.reload();
  }

  /**
   * An authentication challenge on any request to a connection (M8.3: initialize, tools/list, tools/call, the
   * stream). Connections with a sign-in refresh themselves (upstream); a pasted key is reported as rejected. A
   * server with no credentials is re-discovered, at most once per 10 minutes, and is never "no sign-in" again.
   * Runs in the request queue, so it never races a change from the app.
   */
  onAuthChallenge(
    id: string,
    input: { status: number; wwwAuthenticate: string | null; requestKind: RequestKind },
  ): Promise<void> {
    const run = this.queue.then(async () => {
      const config = await this.deps.store.get(id);
      if (!config || config.transport.type === 'stdio' || config.auth.kind === 'google') return;
      const challenge = classifyChallenge({ ...input, serverUrl: config.transport.url });
      if (!challenge) return;
      const vault = await this.deps.vault.read().catch(() => null);
      const stored = vault?.integrations[id];
      const credential =
        config.oauth && stored?.oauth ? 'oauth' : config.secrets.length && stored?.secrets ? 'key' : null;
      const out = nextAuthState(
        {
          credential,
          refreshed: false,
          authRequiredSeenAt: config.probe?.authRequiredSeenAt ?? null,
          lastRediscoveryAt: config.probe?.lastRediscoveryAt ?? null,
        },
        challenge,
        this.now(),
      );
      if (out.action === 'rediscover') {
        await this.probeAndStore(id, {
          ...(challenge.resourceMetadata ? { resourceMetadata: challenge.resourceMetadata } : {}),
          detectedBy: input.requestKind === 'tools/list' ? 'tools-list' : 'tool-call',
          challenged: true,
        });
        this.deps.onChanged();
      } else if (!config.probe?.authRequiredSeenAt && config.probe) {
        await this.deps.store.update(id, (c) => {
          if (c.probe) c.probe.authRequiredSeenAt = out.authRequiredSeenAt;
        });
        this.deps.onChanged();
      }
    });
    this.queue = run.catch((err: Error) => this.deps.log?.('warn', `challenge ${id}: ${err.message}`));
    return run.catch(() => undefined);
  }

  /** Managed sign-in scopes of a connection's registry connector (Gmail's equal MANAGED_GOOGLE_SCOPES). */
  private managedScopesOf(config: IntegrationConfig): string[] {
    const managed = connectorById(providerFor(config))?.auth.find(
      (x): x is ManagedStrategy => x.kind === 'managed',
    );
    if (!managed) refuse('not_supported', `${config.name} has no Pocket Agent sign-in`);
    return managedScopes(managed!);
  }

  private freeId(base: string, all: IntegrationConfig[], retired: string[] = []): string {
    let id = base;
    for (let n = 2; all.some((i) => i.id === id) || retired.includes(id); n++)
      id = `${base.slice(0, 28)}_${n}`;
    return id;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private pendingSetup(): Pick<IntegrationInput, 'setup' | 'enabled'> {
    const now = this.now();
    return {
      // Stored off: a rolled-back older agent must not use an unfinished account either.
      enabled: false,
      setup: {
        state: 'pending',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + SETUP_TTL_MS).toISOString(),
      },
    };
  }

  /** A label must be valid and unique among the provider's connections (case-insensitive). */
  private checkLabel(
    label: string | null | undefined,
    provider: string,
    all: IntegrationConfig[],
    self?: string,
  ): void {
    if (label === undefined || label === null) return;
    const taken = all.filter((i) => i.id !== self && providerFor(i) === provider).map((i) => i.label);
    const problem = labelProblem(label, taken);
    if (problem) refuse(/already/.test(problem) ? 'label_taken' : 'invalid', problem);
  }

  /** The account check for a sign-in on this PC (no-op without the accounts layer, e.g. older tests). */
  private async acceptAccount(config: IntegrationConfig, account: VerifiedAccount): Promise<void> {
    await this.deps.accounts?.accept(config, account);
  }

  /** Finishing a setup needs the credentials it uses and, where the provider can, a verified account. */
  private async requireSignedInAndVerified(config: IntegrationConfig): Promise<void> {
    const stored = (await this.deps.vault.read()).integrations[config.id];
    const needsSignIn =
      config.auth.kind === 'google' ||
      Boolean(config.oauth) ||
      config.secrets.length > 0 ||
      config.probe?.kind === 'oauth' ||
      config.probe?.kind === 'manual';
    if (needsSignIn && credentialMaterial(stored) === null)
      refuse('setup_incomplete', 'Sign in to this account first');
    const caps = capabilitiesFor(providerFor(config));
    if (['oidc', 'github'].includes(caps.identity)) {
      const id = await this.deps.accounts?.identityOf(config);
      if (!id?.subjectKey)
        refuse('setup_incomplete', "Pocket Agent couldn't verify which account this is; sign in again");
    }
  }
}

/** "Linear MCP" → "linear_mcp" (an integration id: lowercase, starts with a letter, ≤ 32). */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return /^[a-z][a-z0-9_]{1,31}$/.test(s)
    ? s
    : `remote_${s.replace(/^[^a-z]+/, '')}`.slice(0, 32).replace(/_+$/, '') || 'remote';
}
