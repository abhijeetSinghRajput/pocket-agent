import {
  ProviderId,
  RemoteServerUrl,
  type IntegrationMirror,
  type IntegrationToolMirror,
  type ToolPolicyValue,
} from '@pocket-agent/protocol';
import { agentProduct } from './providers.js';

/**
 * What the integration screens show and allow (docs/mcp-integrations-m5-plan.md §4–5), as plain
 * functions shared by the app (and later the web) and tested here. The PC still decides every
 * change; these only keep the app from offering what the PC would refuse.
 */

// ---------------------------------------------------------------- errors

/** Every error code the integration endpoints and the app's own checks can produce. */
export const INTEGRATION_ERROR_CODES = [
  // server
  'not_found',
  'device_revoked',
  'device_offline',
  'agent_outdated',
  'pc_timeout',
  'key_unverified',
  'key_changed',
  'invalid_request',
  'unauthenticated',
  'untrusted_origin',
  // the PC's answers
  'exists',
  'stale',
  'replayed',
  'cli_only',
  'policy_refused',
  'phone_changes_off',
  'seal_failed',
  'blocked_address',
  'oauth_failed',
  'not_configured',
  'unexpected_host',
  'not_supported',
  'failed',
  'delivery_unknown',
  // Milestone 8: bound completion of a browser sign-in
  'app_outdated',
  'browser_mismatch',
  'signin_expired',
  'signin_refused',
  // Milestone 8.4: the managed broker (PC-facing; listed so every route code has words)
  'connector_mismatch',
  // Milestone 7 (several accounts per provider)
  'duplicate_account',
  'account_mismatch',
  'label_taken',
  'setup_expired',
  'setup_incomplete',
  // Milestone 8: a registry connector's server added as a custom one
  'use_connector',
  'not_available',
  // the app's network
  'unreachable',
  'bad_response',
  'http_429',
  'rate_limited',
  'internal_error',
  // the phone's sealing checks (seal-guard)
  'random_failed',
  'self_test_failed',
  'no_key',
  'not_verified',
  'no_pin',
  'pin_unavailable',
  'key_invalid',
] as const;
export type IntegrationErrorKey = (typeof INTEGRATION_ERROR_CODES)[number];

const MESSAGES: Record<IntegrationErrorKey, string> = {
  not_found: 'This integration is no longer on the PC. Pull down to refresh.',
  device_revoked: 'This PC was removed from your account.',
  device_offline: 'Your PC is offline. Start Pocket Agent on it, then try again.',
  agent_outdated: 'Update Pocket Agent on this PC to manage integrations: run `pocket-agent update` there.',
  pc_timeout: "Your PC didn't answer in time. Refresh to see whether the change was made.",
  key_unverified: 'Verify this PC first: compare its code with the one on the PC’s screen.',
  key_changed: "This PC's key changed. Verify it again before setting any token.",
  invalid_request: 'That wasn’t accepted. Check what you entered and try again.',
  unauthenticated: 'You were signed out. Sign in again.',
  untrusted_origin: 'This request was refused. Update the app and try again.',
  exists: 'An integration with this name is already on the PC.',
  stale: 'This changed on the PC meanwhile. Check it again, then retry.',
  replayed: 'This request was already handled. Refresh to see the result.',
  cli_only: 'This can only be changed on the PC, with the pocket-agent command.',
  policy_refused: 'Tools that send, delete or share always ask you first: they can’t be set to Allow.',
  phone_changes_off:
    'Changes from the app are off on this PC. Turn them on there: pocket-agent mcp phone-changes enable',
  seal_failed: 'The PC couldn’t open the token. Verify this PC again and re-enter it.',
  blocked_address:
    'That address points to a private or local network. Only public https servers can be added from the phone.',
  oauth_failed: 'The sign-in didn’t complete. Try again.',
  not_configured:
    'Google sign-in is not configured. Try again later, or check your custom OAuth settings if you use your own client.',
  unexpected_host:
    'The sign-in page is on an unexpected address, so Pocket Agent didn’t open it. Nothing was sent.',
  not_supported: 'This needs a newer Pocket Agent on the PC: run `pocket-agent update` there.',
  failed: 'The PC couldn’t do this. Try again, or check the PC.',
  app_outdated: 'Update the Pocket Agent app to sign in: this version can’t finish sign-ins safely.',
  browser_mismatch:
    'This sign-in was finished in a different browser than the one Pocket Agent opened. Start again from the app.',
  signin_expired: 'This sign-in expired or was already used. Start again from the app.',
  signin_refused:
    'This sign-in was started from another account, app or PC, so it wasn’t connected. Start it from your own app.',
  connector_mismatch: 'This connection changed on the PC. Sign in to it again.',
  delivery_unknown:
    'Gmail didn’t confirm the email was sent. Check your Sent folder before sending it again.',
  duplicate_account: 'This account is already connected on this PC. Sign in with a different account.',
  account_mismatch:
    'You signed in with a different account than this connection uses. Nothing changed; sign in with the same account.',
  label_taken: 'Another account here already has this name. Pick a different one.',
  not_available: 'This isn’t available yet.',
  use_connector:
    'Pocket Agent knows this service: add it from the catalog (or switch the existing connection) to sign in with it.',
  setup_expired: 'This setup took longer than 24 hours and was removed. Add the account again.',
  setup_incomplete: 'Finish setting this up first (sign in, then name it).',
  unreachable: 'Can’t reach Pocket Agent. Check your connection.',
  bad_response: 'Unexpected answer from the server. Update the app and try again.',
  http_429: 'Too many tries. Wait a minute and try again.',
  rate_limited: 'Too many tries. Wait a minute and try again.',
  internal_error: 'Something went wrong on the server. Try again.',
  random_failed: 'This phone couldn’t produce secure random numbers, so nothing was sent.',
  self_test_failed: 'This phone failed the encryption check, so tokens can’t be sent from it.',
  no_key: "This PC hasn't reported its key yet. Make sure it runs Pocket Agent 3.1.0 or newer.",
  not_verified: 'Verify this PC first: compare its code with the one on the PC’s screen.',
  no_pin: 'Confirm this PC’s code on this phone before sending a token.',
  pin_unavailable: 'This phone’s secure storage couldn’t be read, so tokens stay off. Verify this PC again.',
  key_invalid: "This PC's key doesn't check out. Don't send tokens to it; verify it again on the PC.",
};

export const isIntegrationErrorKey = (code: string): code is IntegrationErrorKey =>
  Object.hasOwn(MESSAGES, code);

/** A sentence for an error code (unknown codes get a generic one; never the raw server text). */
export function integrationErrorMessage(code: string | null | undefined): string {
  if (code && isIntegrationErrorKey(code)) return MESSAGES[code];
  return MESSAGES.failed;
}

// ---------------------------------------------------------------- tools

export type ToolGroups = Record<ToolPolicyValue, IntegrationToolMirror[]>;

/** Allowed / Ask first / Off, each sorted by name (changed tools first in Ask). */
export function toolGroups(tools: IntegrationToolMirror[]): ToolGroups {
  const groups: ToolGroups = { allow: [], ask: [], off: [] };
  for (const t of tools) groups[t.policy].push(t);
  const byName = (a: IntegrationToolMirror, b: IntegrationToolMirror) => a.name.localeCompare(b.name);
  groups.allow.sort(byName);
  groups.off.sort(byName);
  groups.ask.sort((a, b) => Number(b.changed) - Number(a.changed) || byName(a, b));
  return groups;
}

/** The choices a tool offers: a sensitive tool can never be Allow (owner rule). */
export function policyChoices(tool: Pick<IntegrationToolMirror, 'sensitive'>): ToolPolicyValue[] {
  return tool.sensitive ? ['ask', 'off'] : ['allow', 'ask', 'off'];
}

export function canSetPolicy(
  tool: Pick<IntegrationToolMirror, 'sensitive'>,
  policy: ToolPolicyValue,
): boolean {
  return policyChoices(tool).includes(policy);
}

export const hasSensitiveTools = (i: Pick<IntegrationMirror, 'tools'>) => i.tools.some((t) => t.sensitive);

// ---------------------------------------------------------------- status

export type StatusTone = 'success' | 'warning' | 'danger' | 'muted';
export interface IntegrationStatusView {
  label: string;
  tone: StatusTone;
  /** What to do about it, when something is needed. */
  hint: string | null;
}

/**
 * One line for an integration's card. While its PC is offline the state is only the last one seen,
 * so it is shown as such, never as a live "Connected".
 */
export function integrationStatus(
  i: IntegrationMirror,
  opts: { pcOnline?: boolean } = {},
): IntegrationStatusView {
  const now = liveStatus(i);
  if (opts.pcOnline === false)
    return { label: 'PC offline', tone: 'muted', hint: `Last known: ${now.label}` };
  return now;
}

/**
 * An OAuth connection that was never signed in: the server turning away the first check (401 → "rejected") is
 * what happens before anyone signs in, not a problem to show. Signing in is the next step, not "key not accepted".
 */
export function refusedBeforeSignIn(i: Pick<IntegrationMirror, 'connection' | 'secrets'>): boolean {
  const conn = i.connection;
  return (
    conn?.kind === 'oauth' &&
    !!conn.signIn &&
    !conn.signIn.signedIn &&
    !i.secrets.some((s) => s.set) &&
    (conn.failure?.kind === 'rejected' || conn.failure?.kind === 'signin_lost')
  );
}

function liveStatus(i: IntegrationMirror): IntegrationStatusView {
  if (!i.enabled) return { label: 'Off', tone: 'muted', hint: null };
  if (i.auth === 'google' && !i.google?.signedIn)
    return { label: 'Needs sign-in', tone: 'warning', hint: 'Sign in with Google to use it.' };
  // Milestone 6: what the PC found out about signing in (PCs from 3.2.0).
  const conn = i.connection;
  const tokenSet = i.secrets.some((s) => s.set);
  if (conn?.failure && !refusedBeforeSignIn(i)) {
    const label: Record<typeof conn.failure.kind, string> = {
      bad_format: 'Key not accepted',
      rejected: conn.signIn?.signedIn ? 'Sign in again' : 'Key not accepted',
      expired: conn.signIn?.signedIn ? 'Sign-in expired' : 'Key expired',
      insufficient_scope: 'Needs more access',
      forbidden: 'Access refused',
      signin_lost: 'Sign in again',
    };
    // A sign-in or key card explains the rest; these two need words of their own (Google connections have no card).
    const hint: Partial<Record<typeof conn.failure.kind, string>> = {
      insufficient_scope:
        'Some access wasn’t granted. Sign in again and allow everything it asks for, then Test.',
      forbidden:
        i.auth === 'google'
          ? 'Google refused this account’s access to the service. Usually its API isn’t enabled for Pocket Agent yet, or a Google Workspace admin blocks it. Tap Reconnect with Google, then Test; if it still fails, the service has to be enabled first.'
          : 'The service refused this sign-in: the account may not have access, or the service blocks this app. Sign in again (with an account that has access), then Test.',
    };
    return { label: label[conn.failure.kind], tone: 'danger', hint: hint[conn.failure.kind] ?? null };
  }
  if (conn?.kind === 'oauth' && conn.signIn && !conn.signIn.signedIn && !tokenSet) {
    return conn.signIn.pending
      ? { label: 'Waiting for sign-in', tone: 'warning', hint: null }
      : { label: 'Needs sign-in', tone: 'warning', hint: null };
  }
  if (conn?.kind === 'manual' && !tokenSet) return { label: 'Needs a key', tone: 'warning', hint: null };
  const missing = conn?.signIn?.signedIn ? undefined : i.secrets.find((s) => !s.set);
  if (missing) return { label: 'Needs token', tone: 'warning', hint: `Set ${missing.name} to use it.` };
  switch (i.status.state) {
    case 'ready':
      return { label: 'Connected', tone: 'success', hint: null };
    case 'needs_auth':
      return { label: 'Needs sign-in', tone: 'warning', hint: 'Sign in again to use it.' };
    case 'error':
      return { label: 'Error', tone: 'danger', hint: i.status.error ?? 'Test the connection to see why.' };
    case 'connecting':
      return { label: 'Connecting…', tone: 'muted', hint: null };
    case 'disabled':
      return { label: 'Off', tone: 'muted', hint: null };
    case 'idle':
      // Not connected right now, but it worked before (its tools are known): usable, it connects when needed.
      // Never "Connected": that is only said of a live connection.
      if (i.tools.length) return { label: 'Available', tone: 'muted', hint: null };
      // A local server starts on first use (PC agent 3.10.0+ connects remote ones by itself).
      if (i.transport === 'stdio') return { label: 'Starts when used', tone: 'muted', hint: null };
      return { label: 'Not checked yet', tone: 'muted', hint: 'Test the connection.' };
    default:
      return { label: 'Not checked yet', tone: 'muted', hint: 'Test the connection.' };
  }
}

/** Settings of an integration added with the CLI can't be changed from the phone. */
export const managedOnPc = (i: Pick<IntegrationMirror, 'origin'>) => i.origin === 'cli';

// ---------------------------------------------------------------- agents

/**
 * Agents that can't use integrations yet. None: Codex was held back until its sign-in worked; its
 * chats ran bridge tools (GitHub, Calendar) end to end on 2026-12-11.
 */
export const PENDING_AGENTS: readonly ProviderId[] = [];

export const ALL_AGENTS: readonly ProviderId[] = ProviderId.options;

export function agentEnabled(agents: IntegrationMirror['agents'], agent: ProviderId): boolean {
  return agents === 'all' || agents.includes(agent);
}

/** The new `agents` value after switching one agent on or off ("all" when every agent is on). */
export function toggleAgent(
  agents: IntegrationMirror['agents'],
  agent: ProviderId,
  on: boolean,
): IntegrationMirror['agents'] {
  const current = new Set(agents === 'all' ? ALL_AGENTS : agents);
  if (on) current.add(agent);
  else current.delete(agent);
  if (ALL_AGENTS.every((a) => current.has(a))) return 'all';
  return ALL_AGENTS.filter((a) => current.has(a));
}

export function agentsSummary(agents: IntegrationMirror['agents']): string {
  if (agents === 'all') return 'All agents';
  if (agents.length === 0) return 'No agents';
  if (agents.length === 1) return agentProduct(agents[0]);
  return `${agents.length} agents`;
}

// ---------------------------------------------------------------- remote servers

/** Why a remote server address can't be added from the phone, or null when it can be sent. */
export function remoteUrlProblem(text: string): string | null {
  const url = text.trim();
  if (!url) return 'Enter the server’s address.';
  if (!/^https:\/\//i.test(url)) return 'Use an https:// address.';
  const r = RemoteServerUrl.safeParse(url);
  if (!r.success) return 'Use an https:// address on the standard port, without a user name or password.';
  return null;
}

/** The host shown in large type on the untrusted-server warning. */
export function remoteHost(text: string): string {
  try {
    return new URL(text.trim()).host;
  } catch {
    return text.trim();
  }
}

// ---------------------------------------------------------------- revisions

/** The newest revision the app knows (a change's answer can be newer than the mirror). */
export const newestRevision = (...revisions: Array<number | null | undefined>) =>
  Math.max(0, ...revisions.filter((r): r is number => typeof r === 'number'));
