import type { IntegrationMirror } from '@pocket-agent/protocol';

/**
 * One shared vocabulary for where a connection stands (Milestone 8.1.2), derived only from what the mirror already
 * holds; `integrationStatus` (the labels the app shows today) is unchanged.
 *
 *   discovering           not checked yet, or connecting
 *   connected_unverified  answering without sign-in, but no tool call has proven that no sign-in is needed
 *   needs_auth            sign-in or a key is required
 *   authorizing           a sign-in is in progress (device code shown)
 *   connected             working with its credentials (or a program on the PC)
 *   auth_expired          the sign-in expired or was revoked: sign in again
 *   insufficient_scope    more access is needed (step-up)
 *   error / unreachable   the server failed, or couldn't be checked
 *   offline / disabled    the PC is offline, or the connection is off
 */
export type ConnectionLifecycle =
  | 'discovering'
  | 'connected_unverified'
  | 'needs_auth'
  | 'authorizing'
  | 'connected'
  | 'auth_expired'
  | 'insufficient_scope'
  | 'error'
  | 'unreachable'
  | 'offline'
  | 'disabled';

export function connectionLifecycle(
  m: IntegrationMirror,
  opts: { pcOnline?: boolean } = {},
): ConnectionLifecycle {
  if (opts.pcOnline === false) return 'offline';
  if (!m.enabled || m.status.state === 'disabled') {
    // Unfinished "add account" setups are stored off: they still need their sign-in.
    return m.setup?.state === 'pending' ? 'needs_auth' : 'disabled';
  }
  const conn = m.connection;
  if (conn?.signIn?.pending) return 'authorizing';
  switch (conn?.failure?.kind) {
    case 'expired':
    case 'signin_lost':
      return 'auth_expired';
    case 'insufficient_scope':
      return 'insufficient_scope';
    case 'rejected':
    case 'bad_format':
      return 'needs_auth';
    case 'forbidden':
      return 'error';
    default:
      break;
  }
  if (m.status.state === 'needs_auth') return 'needs_auth';
  if (m.auth === 'google' && !m.google?.signedIn) return 'needs_auth';
  if (conn?.kind === 'oauth' && conn.signIn && !conn.signIn.signedIn && !m.secrets.some((s) => s.set)) {
    return 'needs_auth';
  }
  if (conn?.kind === 'manual' && !m.secrets.some((s) => s.set)) return 'needs_auth';
  if (m.status.state === 'error') return conn?.kind === 'unknown' ? 'unreachable' : 'error';
  if (m.status.state === 'idle' || m.status.state === 'connecting') return 'discovering';
  if (m.transport !== 'stdio' && m.auth === 'none' && !conn && m.template === 'remote') return 'discovering';
  // Answering with no credentials: unproven until a tool call succeeds (a 200 at initialize proves nothing).
  const hasCredentials = m.auth === 'google' || m.secrets.some((s) => s.set) || !!conn?.signIn?.signedIn;
  if (m.transport !== 'stdio' && conn?.kind === 'none' && !hasCredentials) {
    // Sticky: once a challenge was seen, a stale "none" never makes it look open again.
    if (conn.authRequiredSeenAt) return 'needs_auth';
    // Proven by a tool call that succeeded without credentials (3.6.0+ PCs report it).
    return conn.provisional === false ? 'connected' : 'connected_unverified';
  }
  return 'connected';
}
