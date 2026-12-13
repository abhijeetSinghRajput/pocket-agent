import {
  ConnectionLabel,
  ConnectionId,
  type IntegrationMirror,
  type IntegrationPreview,
  type ProviderCapabilities,
  type ProviderSettings,
  type ToolPolicyValue,
} from '@pocket-agent/protocol';
import { connectorFor, CONNECTORS, mcpHost } from './connectors.js';
import { ACTIVE_CONNECTORS } from './mcp-registry.js';
import { integrationStatus, type IntegrationStatusView, type StatusTone } from './integrations-view.js';

/**
 * Several connections (accounts) per provider — Milestone 7 (docs/mcp-integrations-m7-multi-account-plan.md).
 * Pure logic shared by the app, the web dashboard, the server and the PC. Each connection is one record on the
 * PC (its own credentials, policies and status); a provider is only a view over them.
 */

// ---------------------------------------------------------------- capabilities (plan §7)

/** By provider key, from the registry. Registry connectors without capabilities get `UNKNOWN_PROVIDER`. */
export const PROVIDER_CAPABILITIES: Readonly<Record<string, ProviderCapabilities>> = Object.fromEntries(
  ACTIVE_CONNECTORS.flatMap((d) => (d.capabilities ? [[d.id, d.capabilities] as const] : [])),
);

/** A custom remote server: each address + sign-in is one instance. */
export const REMOTE_PROVIDER: ProviderCapabilities = {
  multiple: true,
  identity: 'credential',
  reconnect: true,
  independentPermissions: true,
  defaultForReading: true,
  noun: { one: 'server', many: 'servers' },
  addFromPhone: true,
};

export const UNKNOWN_PROVIDER: ProviderCapabilities = {
  multiple: true,
  identity: 'none',
  reconnect: false,
  independentPermissions: true,
  defaultForReading: false,
  noun: { one: 'connection', many: 'connections' },
  addFromPhone: false,
};

export function capabilitiesFor(provider: string): ProviderCapabilities {
  if (provider.startsWith('remote:')) return REMOTE_PROVIDER;
  return PROVIDER_CAPABILITIES[provider] ?? UNKNOWN_PROVIDER;
}

/**
 * Tools that only read, per provider, on top of a trusted server's `readOnlyHint` (plan §8.3). Used for the
 * default account for reading and the multi-account write gate. Anything not listed and not hinted is a write.
 */
export const PROVIDER_READ_TOOLS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ACTIVE_CONNECTORS.flatMap((d) => (d.tools?.read ? [[d.id, d.tools.read] as const] : [])),
);

// ---------------------------------------------------------------- provider of a connection

/**
 * The provider a connection belongs to: what a 3.4.0+ PC reported, else derived the same way the PC's migration
 * does (catalog template, else the exact registry host, else `remote:<host>`). Programs on the PC that aren't in
 * the registry each stand alone.
 */
export function providerOf(m: Pick<IntegrationMirror, 'id' | 'template' | 'url' | 'provider'>): string {
  if (m.provider) return m.provider;
  if (m.template === 'filesystem') return 'filesystem';
  const known = connectorFor(m);
  if (known) return known.id;
  const host = mcpHost(m.url);
  if (host) return `remote:${host}`;
  return `custom-${m.id.replace(/_/g, '-')}`.slice(0, 40);
}

/** The provider's display name: the registry's, else the server's host, else the connection's own name. */
export function providerName(provider: string, fallback: string): string {
  const known = CONNECTORS.find((c) => c.id === provider);
  if (known) return known.name;
  if (provider === 'filesystem') return 'Filesystem';
  return fallback;
}

/** "Gmail · Work": what older apps and agents see as the connection's name. */
export const composeName = (provider: string, label: string | null | undefined) =>
  label ? `${provider} · ${label}` : provider;

/** The provider part of a composed name ("Gmail · Work" → "Gmail"). */
export const baseName = (name: string) => name.split(' · ')[0] ?? name;

// ---------------------------------------------------------------- setup state

export const SETUP_TTL_MS = 24 * 60 * 60 * 1000;

export const isPendingSetup = (m: Pick<IntegrationMirror, 'setup'>) => m.setup?.state === 'pending';

/**
 * Added but never signed in or connected: no tools ever listed, no successful connection, and its sign-in (Google, or
 * the server's own) not done, no key set. It is not an account yet: not counted, nor shown as one, until it connects.
 * (A connection that worked before and was signed out still counts: it has tools or a last good connection.)
 */
export function neverConnected(
  m: Pick<IntegrationMirror, 'setup' | 'tools' | 'lastOkAt' | 'auth' | 'google' | 'connection' | 'secrets'>,
): boolean {
  if (isPendingSetup(m) || m.tools.length > 0 || m.lastOkAt) return false;
  if (m.auth === 'google') return !m.google?.signedIn;
  const c = m.connection;
  return c?.kind === 'oauth' && !!c.signIn && !c.signIn.signedIn && !m.secrets.some((s) => s.set);
}

/** A pending connection past its 24 hours (the PC removes it; until then nothing may use or change it). */
export function setupExpired(m: Pick<IntegrationMirror, 'setup'>, now = Date.now()): boolean {
  if (!isPendingSetup(m)) return false;
  const at = m.setup?.expiresAt ? Date.parse(m.setup.expiresAt) : NaN;
  // A pending record without a readable expiry is treated as expired (fail closed).
  return !Number.isFinite(at) || at <= now;
}

/** "Finish within 5 hours" / "Finish within 40 minutes" for an unfinished setup; null when not pending. */
export function setupTimeLeft(m: Pick<IntegrationMirror, 'setup'>, now = Date.now()): string | null {
  if (!isPendingSetup(m) || setupExpired(m, now)) return null;
  const ms = Date.parse(m.setup!.expiresAt!) - now;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `Finish within ${hours} hour${hours === 1 ? '' : 's'}`;
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `Finish within ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** What the app says about a refused sign-in on a connection. */
export function accountErrorText(error: IntegrationMirror['accountError']): string | null {
  if (error === 'duplicate_account')
    return 'That account is already connected on this PC. Sign in with a different account.';
  if (error === 'account_mismatch')
    return 'You signed in with a different account than this one uses. Nothing changed.';
  return null;
}

// ---------------------------------------------------------------- labels

/** Normalises what the user typed (NFC, single spaces, trimmed). */
export const normalizeLabel = (text: string) => text.normalize('NFC').replace(/\s+/g, ' ').trim();

/** Why a label can't be used, or null. Labels are unique per provider, ignoring case. */
export function labelProblem(text: string, taken: Iterable<string | null | undefined> = []): string | null {
  const label = normalizeLabel(text);
  if (!label) return 'Give it a name.';
  if (label.includes('@')) return "A name can't contain @.";
  const parsed = ConnectionLabel.safeParse(label);
  if (!parsed.success) {
    return label.length > 40 ? 'Use at most 40 characters.' : "Use letters, digits, spaces and - _ . ' &.";
  }
  const lower = label.toLocaleLowerCase();
  for (const t of taken)
    if (t && t.toLocaleLowerCase() === lower) return 'Another one already has this name.';
  return null;
}

/** A first suggestion from the verified identity ("abhijeet.work@…" → "Abhijeet work"), or null. */
export function suggestLabel(identity: string | null | undefined): string | null {
  if (!identity) return null;
  const local = (identity.split('@')[0] ?? '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!local) return null;
  const text = normalizeLabel(local.charAt(0).toLocaleUpperCase() + local.slice(1))
    .slice(0, 40)
    .trim();
  return ConnectionLabel.safeParse(text).success ? text : null;
}

// ---------------------------------------------------------------- grouping (plan §6)

export interface ProviderGroup {
  provider: string;
  name: string;
  capabilities: ProviderCapabilities;
  /** Finished connections first (default first, then by label), then pending ones. Expired ones are left out. */
  connections: IntegrationMirror[];
  /** Finished connections (what the card counts). */
  activeCount: number;
  pendingCount: number;
  defaultConnectionId: string | null;
  writesAsk: boolean;
  /** Worst status of the finished connections. */
  status: IntegrationStatusView;
  /** At least one connection was added on the PC. */
  cliManaged: boolean;
  /** "3 accounts", "1 folder set", "Not set up yet". */
  countText: string;
}

const TONE_ORDER: Record<StatusTone, number> = { danger: 0, warning: 1, success: 2, muted: 3 };

/** The worst status wins; muted (off / offline) only when nothing else is there. */
export function rollupStatus(views: IntegrationStatusView[]): IntegrationStatusView {
  if (!views.length) return { label: 'Not set up yet', tone: 'muted', hint: null };
  const sorted = [...views].sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone]);
  const worst = sorted[0]!;
  const same = views.filter((v) => v.tone === worst.tone).length;
  if (views.length === 1 || worst.tone === 'success' || worst.tone === 'muted') return worst;
  return { label: `${worst.label} (${same} of ${views.length})`, tone: worst.tone, hint: worst.hint };
}

export function countText(caps: ProviderCapabilities, n: number): string {
  return n === 0 ? 'Not set up yet' : `${n} ${n === 1 ? caps.noun.one : caps.noun.many}`;
}

/** What a connection is called in a list: its label, else the verified account, else its name. */
export const connectionTitle = (m: IntegrationMirror) => m.label ?? m.identity?.display ?? m.name;

export function groupConnections(
  mirrors: IntegrationMirror[],
  opts: { providers?: Record<string, ProviderSettings>; now?: number; pcOnline?: boolean } = {},
): ProviderGroup[] {
  const now = opts.now ?? Date.now();
  const byProvider = new Map<string, IntegrationMirror[]>();
  for (const m of mirrors) {
    if (setupExpired(m, now)) continue;
    const p = providerOf(m);
    byProvider.set(p, [...(byProvider.get(p) ?? []), m]);
  }
  const groups: ProviderGroup[] = [];
  for (const [provider, list] of byProvider) {
    const settings = opts.providers?.[provider];
    const defaultId = settings?.defaultConnectionId ?? null;
    // Unfinished: a pending "Add account", or one added but never signed in (cancelled sign-in, say).
    const unfinished = (m: IntegrationMirror) => isPendingSetup(m) || neverConnected(m);
    const active = list.filter((m) => !unfinished(m));
    const pending = list.filter(unfinished);
    const byTitle = (a: IntegrationMirror, b: IntegrationMirror) =>
      connectionTitle(a).localeCompare(connectionTitle(b));
    active.sort((a, b) => {
      const da = a.connectionId !== undefined && a.connectionId === defaultId ? 0 : 1;
      const db = b.connectionId !== undefined && b.connectionId === defaultId ? 0 : 1;
      return da - db || byTitle(a, b);
    });
    pending.sort(byTitle);
    const caps = capabilitiesFor(provider);
    const first = active[0] ?? pending[0]!;
    groups.push({
      provider,
      name: providerName(provider, baseName(first.name)),
      capabilities: caps,
      connections: [...active, ...pending],
      activeCount: active.length,
      pendingCount: pending.length,
      defaultConnectionId: defaultId,
      writesAsk: settings?.writesAsk ?? true,
      status: rollupStatus(
        active.map((m) =>
          integrationStatus(m, opts.pcOnline === undefined ? {} : { pcOnline: opts.pcOnline }),
        ),
      ),
      cliManaged: list.some((m) => m.origin === 'cli'),
      countText: countText(caps, active.length),
    });
  }
  return groups.sort((a, b) => a.name.localeCompare(b.name));
}

/** A connection by its canonical id (UUID) or, for older PCs and apps, by its handle. */
export function findConnection(mirrors: IntegrationMirror[], ref: string): IntegrationMirror | undefined {
  return ConnectionId.safeParse(ref).success
    ? mirrors.find((m) => m.connectionId === ref)
    : mirrors.find((m) => m.id === ref);
}

// ---------------------------------------------------------------- notifications (plan §5.2, D9)

const EMAILISH = /[^\s<>()"',;:]+@[^\s<>()"',;:]+/g;

/** Removes anything shaped like an email address (belt and braces for lock-screen text). */
export const scrubEmails = (text: string) =>
  text
    .replace(EMAILISH, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

/**
 * The integration's name as a push notification may show it: provider + account **label** only, never the
 * account's email or login, whatever the PC sent.
 */
export function pushIntegrationName(
  preview: Pick<IntegrationPreview, 'integrationName'> & {
    connection?: Pick<NonNullable<IntegrationPreview['connection']>, 'label'> | undefined;
  },
): string {
  const base = scrubEmails(baseName(preview.integrationName)) || 'an integration';
  const label = preview.connection?.label ? scrubEmails(preview.connection.label) : '';
  if (preview.connection)
    return label && ConnectionLabel.safeParse(label).success ? composeName(base, label) : base;
  // Older PCs: their composed name, scrubbed.
  return scrubEmails(preview.integrationName) || base;
}

// ---------------------------------------------------------------- multi-account write gate (plan §8.4)

/**
 * The policy a tool call runs under, with the owner's rules on top of the stored one:
 * - sensitive tools: Ask or Off, never Allow;
 * - with 2+ finished connections of the provider and `writesAsk` on (the default), every tool that isn't
 *   read-only asks, whatever is stored. Read-only = trusted `readOnlyHint` or the provider's read list.
 * Enforced by the PC gateway (M7.2); shared here so the app can show the same answer.
 */
export function gatedPolicy(input: {
  stored: ToolPolicyValue;
  sensitive: boolean;
  readOnly: boolean;
  providerConnections: number;
  writesAsk: boolean;
}): ToolPolicyValue {
  if (input.stored === 'off') return 'off';
  if (input.sensitive) return 'ask';
  if (input.providerConnections >= 2 && input.writesAsk && !input.readOnly) return 'ask';
  return input.stored;
}

/** Whether a tool only reads, for the gate and the default account (untrusted servers' hints aren't believed). */
export function isReadOnlyTool(
  provider: string,
  tool: { name: string; readOnly: boolean },
  trust: 'trusted' | 'untrusted',
): boolean {
  if (PROVIDER_READ_TOOLS[provider]?.includes(tool.name)) return true;
  return trust === 'trusted' && tool.readOnly;
}

export type GoogleSignInMode = 'managed' | 'custom';

/**
 * Which Google client a sign-in uses: the owner's explicit choice, else the connection's own custom client, else
 * Pocket Agent's managed sign-in when this PC can use it (`managedAvailable` from the server; unknown on older
 * servers), else the PC's custom client.
 */
export function googleSignInMode(o: {
  chosen?: GoogleSignInMode | null;
  saved?: GoogleSignInMode | null;
  managedAvailable?: boolean;
  /** A connector whose default is a pasted key (`manual`) has no Google default: managed when usable. */
  defaultMode?: GoogleSignInMode | 'manual';
}): GoogleSignInMode {
  if (o.chosen) return o.chosen;
  if (o.saved === 'custom') return 'custom';
  if (o.managedAvailable === false) return 'custom';
  if (o.saved === 'managed') return 'managed';
  return o.defaultMode === 'custom' ? 'custom' : 'managed';
}
