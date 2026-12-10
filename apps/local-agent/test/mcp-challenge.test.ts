import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeServer } from '../src/integrations/auth-probe.js';
import { McpGateway } from '../src/integrations/gateway.js';
import { PhoneSignIns } from '../src/integrations/google-oauth.js';
import { IntegrationRemote } from '../src/integrations/remote.js';
import { mirrorOf } from '../src/integrations/snapshot.js';
import { IntegrationStore } from '../src/integrations/store.js';
import { Vault } from '../src/integrations/vault.js';
import { httpFixture } from './fixtures/mcp-http-server.js';
import { testProtector } from './fixtures/test-protector.js';

/**
 * Milestone 8.3: sign-in is detected not only at `initialize` but at `tools/list`, from the well-known metadata, and
 * at runtime from a challenge on any request (tools/call, the stream). A 200 never makes a server permanently
 * "no sign-in", and the probe never calls a tool.
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

type Handler = (req: { url: string; method: string; rpc: string | null }) => Response | Promise<Response>;
/** The JSON-RPC method of a request body, if any. */
function rpcMethod(init?: RequestInit): string | null {
  try {
    return typeof init?.body === 'string'
      ? ((JSON.parse(init.body) as { method?: string }).method ?? null)
      : null;
  } catch {
    return null;
  }
}

/** A fake network: one handler per URL; records every request and its JSON-RPC method. */
function net(routes: Record<string, Handler>) {
  const calls: { url: string; method: string; rpc: string | null }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const rpc = rpcMethod(init);
    const call = { url, method: init?.method ?? 'GET', rpc };
    calls.push(call);
    const h = routes[url];
    return h ? h(call) : new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchFn, calls, rpcs: () => calls.map((c) => c.rpc).filter(Boolean) };
}

const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
const initOk = () =>
  ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } });
const unauthorized = (prm?: string) =>
  new Response('unauthorized', {
    status: 401,
    headers: prm ? { 'www-authenticate': `Bearer resource_metadata="${prm}"` } : {},
  });

const SERVER = 'https://mcp.example.com/mcp';
const PRM = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';
const prmBody = (issuer = 'https://auth.example.com') =>
  Response.json({ resource: SERVER, authorization_servers: [issuer], scopes_supported: ['read', 'write'] });
const asBody = () =>
  Response.json({
    issuer: 'https://auth.example.com',
    authorization_endpoint: 'https://auth.example.com/authorize',
    token_endpoint: 'https://auth.example.com/token',
    registration_endpoint: 'https://auth.example.com/register',
    code_challenge_methods_supported: ['S256'],
  });
const AS = { 'https://auth.example.com/.well-known/oauth-authorization-server': asBody };

/** A server that answers initialize and tools/list, and asks for sign-in only on tools/call (Google's shape). */
const lazyServer = (opts: { prmAt?: 'challenge' | 'well-known' | 'none' } = {}): Record<string, Handler> => ({
  [SERVER]: ({ rpc }) =>
    rpc === 'tools/call'
      ? unauthorized(opts.prmAt === 'challenge' ? PRM : undefined)
      : rpc === 'tools/list'
        ? ok({ tools: [] })
        : initOk(),
  ...(opts.prmAt === 'none' ? {} : { [PRM]: () => prmBody() }),
  ...AS,
});

describe('probe: where sign-in is detected', () => {
  it('a 401 at initialize leads to discovery (detected at initialize)', async () => {
    const n = net({ [SERVER]: () => unauthorized(PRM), [PRM]: () => prmBody(), ...AS });
    const r = await probeServer(SERVER, n.fetch);
    expect(r).toMatchObject({ kind: 'oauth', detectedBy: 'initialize', signInUnavailable: null });
    expect(r.oauth?.scopes).toEqual(['read', 'write']);
  });

  it('a 401 at tools/list leads to discovery (detected at tools/list)', async () => {
    const n = net({
      [SERVER]: ({ rpc }) => (rpc === 'tools/list' ? unauthorized(PRM) : initOk()),
      [PRM]: () => prmBody(),
      ...AS,
    });
    expect(await probeServer(SERVER, n.fetch)).toMatchObject({ kind: 'oauth', detectedBy: 'tools-list' });
  });

  it('a server that asks only on tool calls is found from its well-known metadata', async () => {
    const n = net(lazyServer({ prmAt: 'well-known' }));
    expect(await probeServer(SERVER, n.fetch)).toMatchObject({ kind: 'oauth', detectedBy: 'well-known' });
  });

  it('no metadata anywhere: "none", but provisional (a 200 proves nothing)', async () => {
    const n = net(lazyServer({ prmAt: 'none' }));
    expect(await probeServer(SERVER, n.fetch)).toMatchObject({
      kind: 'none',
      provisional: true,
      detectedBy: 'initialize',
    });
  });

  it('a 401 without metadata falls back to the well-known address, then to a key', async () => {
    const withWellKnown = net({ [SERVER]: () => unauthorized(), [PRM]: () => prmBody(), ...AS });
    expect(await probeServer(SERVER, withWellKnown.fetch)).toMatchObject({ kind: 'oauth' });
    const without = net({ [SERVER]: () => unauthorized() });
    expect(await probeServer(SERVER, without.fetch)).toMatchObject({ kind: 'manual' });
  });

  it('never calls a tool, in any mode', async () => {
    for (const routes of [
      lazyServer({ prmAt: 'well-known' }),
      lazyServer({ prmAt: 'none' }),
      lazyServer({ prmAt: 'challenge' }),
      { [SERVER]: () => unauthorized(PRM), [PRM]: () => prmBody(), ...AS },
    ]) {
      const n = net(routes);
      await probeServer(SERVER, n.fetch);
      expect(n.rpcs()).not.toContain('tools/call');
    }
  });

  it('ignores metadata that names another site', async () => {
    const n = net({
      [SERVER]: () => unauthorized('https://attacker.example/.well-known/oauth-protected-resource'),
      'https://attacker.example/.well-known/oauth-protected-resource': () => prmBody(),
    });
    expect(await probeServer(SERVER, n.fetch)).toMatchObject({ kind: 'manual' });
  });

  it('refuses Google sign-in for a server that is not Google’s (reserved issuer)', async () => {
    const n = net({
      [SERVER]: () => unauthorized(PRM),
      [PRM]: () => prmBody('https://accounts.google.com/'),
    });
    const r = await probeServer(SERVER, n.fetch);
    expect(r).toMatchObject({ kind: 'oauth', suggestedConnector: null });
    expect(r.oauth).toBeUndefined();
    expect(r.signInUnavailable).toMatch(/only offers for Google’s own services/);
  });

  it('recognises Google Calendar from Google’s real metadata, and suggests switching to the connector', async () => {
    const g = JSON.parse(
      await readFile(
        new URL('../../../packages/core/test/fixtures/google-calendar-auth.json', import.meta.url),
        'utf8',
      ),
    ) as { rootPrm: { body: unknown }; toolCall401: { wwwAuthenticate: string; body: string } };
    const cal = 'https://calendarmcp.googleapis.com/mcp/v1';
    const n = net({
      [cal]: ({ rpc }) =>
        rpc === 'tools/call'
          ? new Response(g.toolCall401.body, {
              status: 401,
              headers: { 'www-authenticate': g.toolCall401.wwwAuthenticate },
            })
          : rpc === 'tools/list'
            ? ok({ tools: [] })
            : initOk(),
      'https://calendarmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1': () =>
        Response.json(g.rootPrm.body),
    });
    const r = await probeServer(cal, n.fetch);
    expect(r).toMatchObject({
      kind: 'oauth',
      detectedBy: 'well-known',
      suggestedConnector: 'google-calendar',
    });
    expect(r.oauth).toBeUndefined(); // never through discovery: only the connector's managed sign-in
    expect(n.rpcs()).not.toContain('tools/call');
  });
});

describe('runtime: a challenge on any request', () => {
  async function pc(routes: Record<string, Handler>) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-m83-'));
    const store = IntegrationStore.inHome(dir);
    const vault = Vault.inHome(dir, testProtector);
    const n = net(routes);
    const gateway = new McpGateway({ store, vault, fetch: n.fetch });
    let changes = 0;
    let t = Date.parse('2026-12-10T10:00:00.000Z');
    const remote = new IntegrationRemote({
      home: dir,
      store,
      vault,
      gateway,
      signIns: new PhoneSignIns(),
      deviceId: '0192f7a0-0000-7000-8000-0000000000d1',
      callbackUrl: 'https://api.test/integrations/google/callback',
      onChanged: () => changes++,
      fetch: n.fetch,
      now: () => t,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    cleanups.push(async () => {
      await gateway.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await store.add({
      id: 'lazy',
      name: 'Lazy',
      template: 'remote',
      transport: { type: 'http', url: SERVER, headers: {} },
      origin: 'phone',
      trust: 'untrusted',
      probe: {
        kind: 'none',
        signInUnavailable: null,
        serverDocs: null,
        checkedAt: new Date(t).toISOString(),
        provisional: true,
      },
    });
    await gateway.reload();
    return {
      store,
      gateway,
      remote,
      n,
      changes: () => changes,
      advance: (ms: number) => (t += ms),
      probe: async () => (await store.require('lazy')).probe,
    };
  }

  it('a 401 on a tool call turns "none" into a sign-in, detected at the tool call (sticky)', async () => {
    const p = await pc(lazyServer({ prmAt: 'challenge' }));
    await p.remote.onAuthChallenge('lazy', {
      status: 401,
      wwwAuthenticate: `Bearer resource_metadata="${PRM}"`,
      requestKind: 'tools/call',
    });
    const probe = await p.probe();
    expect(probe).toMatchObject({ kind: 'oauth', detectedBy: 'tool-call' });
    expect(probe?.authRequiredSeenAt).toBeTruthy();
    expect(probe?.provisional).toBeUndefined();
    expect((await p.store.require('lazy')).oauth?.issuer).toBe('https://auth.example.com');
    expect(p.changes()).toBe(1);
    // The app sees it as needing sign-in.
    const part = p.gateway.parts().find((x) => x.config.id === 'lazy')!;
    expect(mirrorOf(part.config, part.status, null).connection).toMatchObject({
      kind: 'oauth',
      detectedBy: 'tool-call',
    });
  });

  it('a 401 on the event stream counts too', async () => {
    const p = await pc(lazyServer({ prmAt: 'well-known' }));
    await p.remote.onAuthChallenge('lazy', { status: 401, wwwAuthenticate: null, requestKind: 'stream' });
    expect(await p.probe()).toMatchObject({ kind: 'oauth' });
  });

  it('is sticky: a later probe that sees 200s never makes it "none" again', async () => {
    const p = await pc(lazyServer({ prmAt: 'none' }));
    await p.remote.onAuthChallenge('lazy', { status: 401, wwwAuthenticate: null, requestKind: 'tools/call' });
    expect((await p.probe())?.kind).toBe('manual');
    // The owner checks again later: everything answers 200 without metadata.
    p.advance(60 * 60_000);
    await p.remote.handle({
      requestId: randomUUID(),
      deviceId: '0192f7a0-0000-7000-8000-0000000000d1',
      request: { action: 'probe', integrationId: 'lazy' },
    });
    expect((await p.probe())?.kind).toBe('manual');
  });

  it('re-discovers at most once per 10 minutes (50 challenges in a minute → one)', async () => {
    const p = await pc(lazyServer({ prmAt: 'challenge' }));
    for (let i = 0; i < 50; i++) {
      await p.remote.onAuthChallenge('lazy', {
        status: 401,
        wwwAuthenticate: `Bearer resource_metadata="${PRM}"`,
        requestKind: 'tools/call',
      });
      p.advance(1000);
    }
    expect(p.n.calls.filter((c) => c.url === PRM)).toHaveLength(1);
  });

  it('metadata naming another site is ignored, and the server still needs sign-in (never "none")', async () => {
    const p = await pc(lazyServer({ prmAt: 'none' }));
    await p.remote.onAuthChallenge('lazy', {
      status: 401,
      wwwAuthenticate: 'Bearer resource_metadata="https://attacker.example/prm"',
      requestKind: 'tools/call',
    });
    expect(p.n.calls.some((c) => c.url.startsWith('https://attacker.example'))).toBe(false);
    expect((await p.probe())?.kind).toBe('manual');
  });

  it('more access asked for on an unknown server: no re-discovery and no scopes requested', async () => {
    const p = await pc(lazyServer({ prmAt: 'challenge' }));
    await p.remote.onAuthChallenge('lazy', {
      status: 403,
      wwwAuthenticate: 'Bearer error="insufficient_scope", scope="admin:everything"',
      requestKind: 'tools/call',
    });
    expect(p.n.calls.filter((c) => c.url === PRM)).toHaveLength(0);
    const probe = await p.probe();
    expect(probe?.authRequiredSeenAt).toBeTruthy();
    expect(JSON.stringify(await p.store.require('lazy'))).not.toContain('admin:everything');
  });

  it('a connection reports its 401s, with the request kind, to the PC', async () => {
    const fx = httpFixture();
    fx.requiredToken = 'needed';
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-m83-'));
    const store = IntegrationStore.inHome(dir);
    const vault = Vault.inHome(dir, testProtector);
    const gateway = new McpGateway({ store, vault, fetch: fx.fetch });
    cleanups.push(async () => {
      await gateway.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const seen: unknown[] = [];
    gateway.onAuthChallenge = (id, c) => seen.push({ id, ...c });
    await store.add({
      id: 'locked',
      name: 'Locked',
      template: 'remote',
      transport: { type: 'http', url: 'https://locked.example/mcp', headers: {} },
      origin: 'phone',
    });
    await gateway.reload();
    await gateway.test('locked').catch(() => undefined);
    expect(seen[0]).toMatchObject({ id: 'locked', status: 401, requestKind: 'initialize' });
  });
});
