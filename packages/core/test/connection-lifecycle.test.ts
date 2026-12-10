import type { IntegrationMirror } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { connectionLifecycle } from '../src/connection-lifecycle.js';

const T = '2026-12-10T10:00:00.000Z';
const base: IntegrationMirror = {
  id: 'notion',
  name: 'Notion',
  template: 'remote',
  origin: 'phone',
  trust: 'untrusted',
  enabled: true,
  transport: 'http',
  url: 'https://mcp.notion.com/mcp',
  agents: 'all',
  auth: 'none',
  google: null,
  secrets: [],
  status: { state: 'ready', error: null, protocolVersion: null, checkedAt: T },
  tools: [],
};
type Conn = NonNullable<IntegrationMirror['connection']>;
const conn = (over: Partial<Conn> = {}): Conn => ({
  kind: 'oauth',
  signIn: {
    method: 'code',
    host: 'mcp.notion.com',
    signedIn: true,
    account: null,
    scopes: [],
    pending: false,
  },
  signInUnavailable: null,
  failure: null,
  serverDocs: null,
  checkedAt: T,
  ...over,
});
const m = (over: Partial<IntegrationMirror> = {}): IntegrationMirror => ({ ...base, ...over });
const signIn = (over: Partial<NonNullable<Conn['signIn']>>) => ({ ...conn().signIn!, ...over });

describe('connectionLifecycle', () => {
  it.each<[string, IntegrationMirror, Parameters<typeof connectionLifecycle>[1], string]>([
    ['PC offline wins', m({ connection: conn() }), { pcOnline: false }, 'offline'],
    ['turned off', m({ enabled: false, status: { ...base.status, state: 'disabled' } }), {}, 'disabled'],
    [
      'unfinished "add account" (stored off) still needs its sign-in',
      m({
        enabled: false,
        setup: { state: 'pending', expiresAt: T },
        connection: conn({ signIn: signIn({ signedIn: false }) }),
      }),
      {},
      'needs_auth',
    ],
    [
      'device code shown',
      m({ connection: conn({ signIn: signIn({ signedIn: false, pending: true }) }) }),
      {},
      'authorizing',
    ],
    [
      'sign-in expired',
      m({ connection: conn({ failure: { kind: 'expired', scopes: [] } }) }),
      {},
      'auth_expired',
    ],
    [
      'signed out by the service',
      m({ connection: conn({ failure: { kind: 'signin_lost', scopes: [] } }) }),
      {},
      'auth_expired',
    ],
    [
      'needs more access',
      m({ connection: conn({ failure: { kind: 'insufficient_scope', scopes: ['x'] } }) }),
      {},
      'insufficient_scope',
    ],
    [
      'key rejected',
      m({ connection: conn({ kind: 'manual', signIn: null, failure: { kind: 'rejected', scopes: [] } }) }),
      {},
      'needs_auth',
    ],
    [
      'key badly formatted',
      m({ connection: conn({ failure: { kind: 'bad_format', scopes: [] } }) }),
      {},
      'needs_auth',
    ],
    ['access refused', m({ connection: conn({ failure: { kind: 'forbidden', scopes: [] } }) }), {}, 'error'],
    ['the PC says needs_auth', m({ status: { ...base.status, state: 'needs_auth' } }), {}, 'needs_auth'],
    [
      'Google not signed in',
      m({ auth: 'google', google: { signedIn: false, email: null }, template: 'gmail' }),
      {},
      'needs_auth',
    ],
    [
      'Google signed in',
      m({ auth: 'google', google: { signedIn: true, email: 'a@b.c' }, template: 'gmail' }),
      {},
      'connected',
    ],
    [
      'OAuth not signed in',
      m({ connection: conn({ signIn: signIn({ signedIn: false }) }) }),
      {},
      'needs_auth',
    ],
    [
      'OAuth not signed in but a key is set',
      m({
        connection: conn({ signIn: signIn({ signedIn: false }) }),
        secrets: [{ name: 'Authorization', set: true }],
      }),
      {},
      'connected',
    ],
    ['needs a key, none set', m({ connection: conn({ kind: 'manual', signIn: null }) }), {}, 'needs_auth'],
    [
      'key set',
      m({
        connection: conn({ kind: 'manual', signIn: null }),
        secrets: [{ name: 'Authorization', set: true }],
      }),
      {},
      'connected',
    ],
    [
      'server error',
      m({ status: { ...base.status, state: 'error', error: 'x' }, connection: conn() }),
      {},
      'error',
    ],
    [
      'could not be checked',
      m({
        status: { ...base.status, state: 'error', error: 'x' },
        connection: conn({ kind: 'unknown', signIn: null }),
      }),
      {},
      'unreachable',
    ],
    [
      'connecting',
      m({ status: { ...base.status, state: 'connecting' }, connection: conn() }),
      {},
      'discovering',
    ],
    ['not started yet', m({ status: { ...base.status, state: 'idle' } }), {}, 'discovering'],
    ['remote not probed yet', m(), {}, 'discovering'],
    [
      'answering without sign-in: unproven (a 200 at initialize proves nothing)',
      m({ connection: conn({ kind: 'none', signIn: null }) }),
      {},
      'connected_unverified',
    ],
    ['signed in and working', m({ connection: conn() }), {}, 'connected'],
    [
      'proven to need no sign-in (a tool call succeeded without credentials)',
      m({ connection: conn({ kind: 'none', signIn: null, provisional: false }) }),
      {},
      'connected',
    ],
    [
      'still provisional',
      m({ connection: conn({ kind: 'none', signIn: null, provisional: true }) }),
      {},
      'connected_unverified',
    ],
    [
      'sticky: a challenge was seen, a stale "none" never looks open',
      m({ connection: conn({ kind: 'none', signIn: null, provisional: false, authRequiredSeenAt: T }) }),
      {},
      'needs_auth',
    ],
    [
      'a program on the PC',
      m({ template: 'filesystem', transport: 'stdio', url: null, trust: 'trusted', origin: 'cli' }),
      {},
      'connected',
    ],
  ])('%s', (_name, mirror, opts, expected) => {
    expect(connectionLifecycle(mirror, opts)).toBe(expected);
  });
});
