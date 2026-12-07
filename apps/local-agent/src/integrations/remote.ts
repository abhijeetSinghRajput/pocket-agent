import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openSealedSecret, SealError } from '@pocket-agent/core/sealed-secret';
import type {
  IntegrationAction,
  IntegrationErrorCode,
  IntegrationRequestPayload,
  IntegrationResultPayload,
} from '@pocket-agent/protocol';
import { TEMPLATES } from './catalog.js';
import type { IntegrationConfig, IntegrationInput } from './config.js';
import type { McpGateway } from './gateway.js';
import { exchangeCode, type FetchFn, type PhoneSignIns } from './google-oauth.js';
import { probeServer } from './auth-probe.js';
import { BlockedAddressError, guardedFetch, resolveChecked, type Resolver } from './net-guard.js';
import {
  OAuthFlowError,
  revokeTokens,
  type CodeSignIns,
  type DeviceSignIns,
  type DeviceStart,
} from './oauth-flows.js';
import { ensurePcKey } from './pc-key.js';
import { assertPolicyAllowed } from './policy.js';
import { mirrorOf, type MirrorExtras } from './snapshot.js';
import type { IntegrationStore } from './store.js';
import { toolFingerprint } from './tool-fingerprint.js';
import type { Vault } from './vault.js';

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

const LOG_TTL_MS = 24 * 60 * 60_000;
const LOG_MAX = 2000;

type Answer = IntegrationResultPayload;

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

  private async mirror(id: string): Promise<{ integration?: Answer['integration'] }> {
    const part = this.deps.gateway.parts().find((x) => x.config.id === id);
    const vault = await this.deps.vault.read().catch(() => null);
    return part ? { integration: mirrorOf(part.config, part.status, vault, this.deps.mirrorExtras) } : {};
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
    if (NEEDS_REVISION.has(r.action)) {
      if (p.ifRevision === undefined) refuse('invalid', 'This change needs the current revision');
      if (p.ifRevision !== file.revision)
        refuse('stale', 'The integrations changed meanwhile; reload and try again');
    }
    const existing =
      'integrationId' in r && r.integrationId
        ? file.integrations.find((i) => i.id === r.integrationId)
        : undefined;
    const need = (): IntegrationConfig => existing ?? refuse('not_found', 'No such integration on this PC');

    // Milestone 7 fields this PC agent doesn't handle yet: refuse rather than ignore them (no silent duplicates).
    if ((r.action === 'add' || r.action === 'add_remote') && r.connection)
      refuse('not_supported', 'Several accounts per integration need a newer Pocket Agent on the PC');
    if (p.ifConnectionRevision !== undefined)
      refuse('not_supported', 'This needs a newer Pocket Agent on the PC');

    switch (r.action) {
      case 'add': {
        const template = TEMPLATES[r.template]!;
        if (r.template === 'gmail' && !(await vault.getGoogleClient())) {
          refuse(
            'not_configured',
            'Set up the Google client on the PC first: pocket-agent mcp google client --file <client.json>',
          );
        }
        const input: IntegrationInput = {
          ...template.build(r.integrationId ? { id: r.integrationId } : {}),
          origin: 'phone',
          trust: 'trusted',
        };
        await this.add(input);
        await this.probeAndStore(input.id);
        return { changed: true, integrationId: input.id };
      }
      case 'add_remote': {
        const url = new URL(r.url);
        if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
          refuse('invalid', 'Remote servers from the app must be https:// on port 443');
        }
        try {
          await resolveChecked(url.hostname, this.deps.resolver);
        } catch (err) {
          if (err instanceof BlockedAddressError) refuse('blocked_address', err.message);
          refuse('invalid', `Could not find ${url.hostname}`);
        }
        const id = r.integrationId ?? this.freeId(slug(r.name), file.integrations);
        const input: IntegrationInput = {
          id,
          name: r.name,
          template: 'remote',
          transport: { type: 'http', url: url.toString(), headers: {} },
          origin: 'phone',
          trust: 'untrusted',
          allowPrivateNetwork: false,
          agents: r.agents ?? 'all',
        };
        await this.add(input);
        await this.probeAndStore(id);
        return { changed: true, integrationId: id };
      }
      case 'update': {
        const config = need();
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
        await store.update(config.id, (c) => {
          if (r.enabled !== undefined) c.enabled = r.enabled;
          if (r.agents !== undefined) c.agents = r.agents;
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
        await store.remove(config.id);
        await vault.removeIntegration(config.id);
        this.deps.signIns.cancel(config.id);
        this.deps.devices?.cancel(config.id);
        this.deps.codes?.cancel(config.id);
        await gateway.reload();
        return { changed: true };
      }
      case 'test': {
        const config = need();
        await gateway.test(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'google_start': {
        const config = need();
        if (config.auth.kind !== 'google') refuse('invalid', 'This integration does not use Google sign-in');
        const client =
          (await vault.getGoogleClient()) ?? refuse('not_configured', 'No Google client on this PC');
        if (r.redirectUri !== this.deps.callbackUrl) refuse('invalid', 'Unexpected redirect address');
        const url = this.deps.signIns.start(
          config.id,
          client,
          config.auth.kind === 'google' ? config.auth.scopes : [],
          {
            state: r.state,
            pendingRequestId: r.pendingRequestId,
            redirectUri: r.redirectUri,
          },
        );
        return { changed: false, authUrl: url };
      }
      case 'google_code': {
        const config = need();
        const pending =
          this.deps.signIns.take(config.id, r.state, r.pendingRequestId) ??
          refuse('oauth_failed', 'This sign-in was not started here, already used, or expired');
        const client =
          (await vault.getGoogleClient()) ?? refuse('not_configured', 'No Google client on this PC');
        let tokens;
        try {
          tokens = await exchangeCode(client, pending, r.code, this.deps.fetch);
        } catch (err) {
          refuse('oauth_failed', (err as Error).message);
        }
        await vault.setGoogleTokens(config.id, tokens!);
        await store.transact(() => undefined);
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      case 'google_signout': {
        const config = need();
        await vault.setGoogleTokens(config.id, undefined);
        await store.transact(() => undefined);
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
        let tokens;
        try {
          tokens = await this.deps.codes!.finish(config.id, config.oauth!, {
            state: r.state,
            pendingRequestId: r.pendingRequestId,
            code: r.code,
            ...(r.iss !== undefined ? { iss: r.iss } : {}),
          });
        } catch (err) {
          if (err instanceof OAuthFlowError) refuse(err.code, err.message);
          throw err;
        }
        await vault.setOAuthTokens(config.id, tokens!);
        await store.transact(() => undefined);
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
        await vault.setSecret(config.id, r.secretName, value!);
        await store.update(config.id, (c) => {
          if (remoteToken) c.secrets.push({ name: 'Authorization', target: 'header', prefix: 'Bearer ' });
        });
        await gateway.reload();
        await gateway.reconnect(config.id);
        return { changed: true, integrationId: config.id };
      }
      // Milestone 7 (several accounts per provider) is not built into this PC agent yet (plan M7.2). The server
      // sends these only to 3.4.0+ PCs; anything else is refused, never half-applied.
      case 'copy_policies':
      case 'complete_setup':
      case 'set_default':
        return refuse('not_supported', 'This needs a newer Pocket Agent on the PC');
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
  private async probeAndStore(id: string): Promise<void> {
    const config = await this.deps.store.get(id);
    if (!config || config.transport.type === 'stdio' || config.auth.kind === 'google') return;
    const result = await probeServer(config.transport.url, this.fetchFor(config), {
      template: config.template,
    }).catch(() => null);
    if (!result) return;
    await this.deps.store.update(id, (c) => {
      c.probe = {
        kind: result.kind,
        signInUnavailable: result.signInUnavailable,
        serverDocs: result.serverDocs,
        checkedAt: new Date((this.deps.now ?? Date.now)()).toISOString(),
      };
      if (result.oauth) c.oauth = result.oauth;
    });
    await this.deps.gateway.reload();
  }

  private freeId(base: string, all: IntegrationConfig[]): string {
    let id = base;
    for (let n = 2; all.some((i) => i.id === id); n++) id = `${base.slice(0, 28)}_${n}`;
    return id;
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
