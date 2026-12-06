import { describe, expect, it } from 'vitest';
import { IntegrationConfig } from '../src/integrations/config.js';
import {
  BlockedAddressError,
  followSameOrigin,
  guardedFetch,
  isBlockedAddress,
  resolveChecked,
  type Resolver,
} from '../src/integrations/net-guard.js';
import { Upstream } from '../src/integrations/upstream.js';

/** SSRF protection (docs/mcp-integrations-ui-plan.md §9.2): owner acceptance criteria. */

const blocked = [
  // IPv4 ranges
  '0.0.0.0',
  '0.1.2.3',
  '10.0.0.1',
  '10.255.255.255',
  '100.64.0.1',
  '100.127.255.254',
  '127.0.0.1',
  '127.8.9.10',
  '169.254.169.254',
  '172.16.0.1',
  '172.31.255.255',
  '192.0.0.8',
  '192.0.2.10',
  '192.88.99.1',
  '192.168.1.1',
  '198.18.0.1',
  '198.19.255.255',
  '198.51.100.7',
  '203.0.113.9',
  '224.0.0.1',
  '239.255.255.250',
  '240.0.0.1',
  '255.255.255.255',
  // IPv6 ranges
  '::',
  '::1',
  'fc00::1',
  'fd12:3456::1',
  'fe80::1',
  'fe80::1%eth0',
  'fec0::1',
  'ff02::1',
  '2001:db8::1',
  '100::1',
  // IPv6 forms embedding a private IPv4
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:10.0.0.1',
  '::ffff:169.254.169.254',
  '::127.0.0.1',
  '::a00:1',
  '64:ff9b::10.0.0.1',
  '64:ff9b::a9fe:a9fe',
  '64:ff9b:1::8.8.8.8',
  '2002:c0a8:0101::1',
  '2002:7f00:1::',
  // Teredo whose client (inverted) is 192.0.2.45, and whose server is 10.0.0.1
  '2001:0:4136:e378:8000:63bf:3fff:fdd2',
  '2001:0:a00:1:8000:63bf:f7f7:f7f7',
  // not an address at all
  'localhost',
  'example.com',
  '',
];
const allowed = [
  '8.8.8.8',
  '1.1.1.1',
  '142.250.183.14',
  '93.184.216.34',
  '172.32.0.1',
  '100.128.0.1',
  '11.0.0.1',
  '2606:4700:4700::1111',
  '2a00:1450:4009:81f::200e',
  '::ffff:8.8.8.8',
  '64:ff9b::8.8.8.8',
  '2002:0808:0808::1',
];

describe('address classification', () => {
  for (const ip of blocked) it(`blocks ${ip || '(empty)'}`, () => expect(isBlockedAddress(ip)).toBe(true));
  for (const ip of allowed) it(`allows ${ip}`, () => expect(isBlockedAddress(ip)).toBe(false));

  it('decimal, octal and hex IPv4 hosts are normalised by the URL parser and still blocked', async () => {
    for (const url of [
      'https://2130706433/',
      'https://0x7f.1/',
      'https://017700000001/',
      'https://0177.0.0.1/',
      'https://[::ffff:127.0.0.1]/',
    ]) {
      const host = new URL(url).hostname;
      await expect(resolveChecked(host), url).rejects.toBeInstanceOf(BlockedAddressError);
    }
  });
});

describe('resolution: every A/AAAA record must be public', () => {
  const fake =
    (...addresses: string[]): Resolver =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

  it('one private record among public ones refuses the host', async () => {
    await expect(resolveChecked('mixed.example', fake('93.184.216.34', '10.0.0.5'))).rejects.toThrow(
      /private or reserved/,
    );
    await expect(resolveChecked('mixed6.example', fake('2606:4700::1', 'fd00::1'))).rejects.toThrow(
      /private or reserved/,
    );
    await expect(resolveChecked('mapped.example', fake('::ffff:192.168.0.1'))).rejects.toThrow(
      /private or reserved/,
    );
  });

  it('all public: the checked addresses are what the connection may use', async () => {
    expect(await resolveChecked('ok.example', fake('93.184.216.34', '2606:4700::1'))).toHaveLength(2);
  });

  it('no address at all is refused', async () => {
    await expect(resolveChecked('none.example', fake())).rejects.toThrow(/no address/);
  });
});

describe('guarded fetch', () => {
  it('refuses http:// and private literal hosts before any connection', async () => {
    const f = guardedFetch(async () => {
      throw new Error('must not resolve');
    });
    await expect(f('http://93.184.216.34/mcp')).rejects.toThrow(/https/);
    await expect(f('https://127.0.0.1/mcp')).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(f('https://[::1]/mcp')).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(f('https://169.254.169.254/latest/meta-data')).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it('DNS rebinding: public at the check, private at the connection → refused', async () => {
    let calls = 0;
    const rebinding: Resolver = async () => {
      calls++;
      return [{ address: calls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    const f = guardedFetch(rebinding);
    const err = await f('https://rebind.example/mcp').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error & { cause?: unknown }).cause ?? err)).toMatch(/private or reserved/);
    expect(calls).toBe(2); // checked again for the connection itself
  });

  it('every new connection resolves again (nothing cached between connections)', async () => {
    let calls = 0;
    const f = guardedFetch(async () => {
      calls++;
      return [{ address: '10.1.1.1', family: 4 }];
    });
    await f('https://a.example/x').catch(() => undefined);
    await f('https://a.example/x').catch(() => undefined);
    expect(calls).toBe(2);
  });
});

describe('redirects', () => {
  const origin = new URL('https://mcp.example.com/mcp');
  const answer = (status: number, location?: string) =>
    new Response(null, { status, headers: location ? { location } : {} });

  it('refuses a redirect to another origin (host, scheme or port)', async () => {
    for (const to of [
      'https://evil.example/',
      'http://mcp.example.com/mcp',
      'https://mcp.example.com:8443/mcp',
      'https://169.254.169.254/',
    ]) {
      await expect(
        followSameOrigin(origin, undefined, async () => answer(307, to)),
        to,
      ).rejects.toThrow(/another address/);
    }
  });

  it('refuses a response that announces more than 16 MB', async () => {
    const big = new Response('x', { headers: { 'content-length': String(17 * 1024 * 1024) } });
    await expect(followSameOrigin(origin, undefined, async () => big)).rejects.toThrow(/too large/);
  });

  it('follows a same-origin 307/308 (same request), refuses other redirect kinds and loops', async () => {
    const seen: string[] = [];
    const res = await followSameOrigin(origin, { method: 'POST', body: '{}' }, async (url, init) => {
      seen.push(`${init?.method} ${url.pathname}`);
      return url.pathname === '/mcp' ? answer(308, '/v2/mcp') : new Response('ok');
    });
    expect(await res.text()).toBe('ok');
    expect(seen).toEqual(['POST /mcp', 'POST /v2/mcp']);
    await expect(followSameOrigin(origin, undefined, async () => answer(302, '/other'))).rejects.toThrow(
      /unsupported/,
    );
    await expect(followSameOrigin(origin, undefined, async () => answer(307, '/loop'))).rejects.toThrow(
      /too many/,
    );
  });
});

describe('every remote integration goes through the guard', () => {
  it('a server on a private address is refused unless the CLI allowed private addresses', async () => {
    const config = IntegrationConfig.parse({
      id: 'local',
      name: 'Local',
      transport: { type: 'http', url: 'https://127.0.0.1:8443/mcp' },
    });
    const up = new Upstream(config, {
      secrets: async () => ({}),
      onElicitation: async () => ({ action: 'decline' }),
    });
    const status = await up.test();
    expect(status.state).toBe('error');
    expect(status.error).toMatch(/private or reserved/);
    await up.close();
  });

  it('a phone-added server can never carry the private-address opt-in', async () => {
    // Only the CLI sets allowPrivateNetwork; the phone's add_remote never does (see mcp-remote tests).
    const config = IntegrationConfig.parse({
      id: 'remote_x',
      name: 'R',
      origin: 'phone',
      trust: 'untrusted',
      transport: { type: 'http', url: 'https://localhost/mcp' },
    });
    expect(config.allowPrivateNetwork).toBe(false);
    const up = new Upstream(config, {
      secrets: async () => ({}),
      onElicitation: async () => ({ action: 'decline' }),
    });
    expect((await up.test()).error).toMatch(/private or reserved/);
    await up.close();
  });
});
