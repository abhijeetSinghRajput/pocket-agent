import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import type { FetchFn } from './google-oauth.js';

/**
 * SSRF protection for remote MCP servers (docs/mcp-integrations-ui-plan.md §9.2).
 *
 * - Every A/AAAA record of the host must be public; one private record refuses the connection.
 * - The socket connects only to the addresses that were checked (the HTTP client's DNS lookup is
 *   this check), and every new connection resolves and checks again: DNS rebinding between the
 *   check and the connection, or between two connections, is refused.
 * - IP-literal hosts (also in decimal / octal / hex forms, normalised by the URL parser) are
 *   checked the same way; IPv6 forms that embed an IPv4 address are checked as that IPv4 address.
 * - Redirects to another origin are refused; same-origin 307/308 are followed (at most 3).
 * - Proxy environment variables are not used.
 */

/** Largest response a remote MCP server may announce (content-length). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export class BlockedAddressError extends Error {
  readonly code = 'blocked_address';
}

type Cidr4 = [number, number];
const V4: Cidr4[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  ['255.255.255.255', 32],
].map(([ip, bits]) => [v4ToInt(ip as string)!, bits as number]);

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function inCidr4(n: number, [base, bits]: Cidr4): boolean {
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1) >>> 0) >>> 0;
  return (n & mask) >>> 0 === (base & mask) >>> 0;
}

function blockedV4Int(n: number): boolean {
  return V4.some((c) => inCidr4(n >>> 0, c));
}

/** An IPv6 address as eight 16-bit groups (accepts `::` and a trailing dotted IPv4). */
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  let tail: number[] = [];
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const n = v4ToInt(dotted[1]!);
    if (n === null) return null;
    tail = [n >>> 16, n & 0xffff];
    text = text.slice(0, text.length - dotted[1]!.length);
    if (text.endsWith(':') && !text.endsWith('::')) text = text.slice(0, -1);
  }
  const [head, rest] = text.split('::') as [string, string | undefined];
  if (text.split('::').length > 2) return null;
  const parse = (s: string) =>
    s ? s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : [];
  const a = parse(head);
  const b = rest === undefined ? [] : parse(rest);
  const fill = 8 - tail.length - a.length - b.length;
  if (rest === undefined ? fill !== 0 : fill < 0) return null;
  const groups = [...a, ...Array<number>(rest === undefined ? 0 : fill).fill(0), ...b, ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

const v4From = (hi: number, lo: number) => ((hi << 16) >>> 0) + lo;

function blockedV6(g: number[]): boolean {
  const zeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (g.every((x) => x === 0)) return true; // ::
  if (zeroUpTo(7) && g[7] === 1) return true; // ::1
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64
  // Embedded IPv4: checked as that IPv4 address.
  if (zeroUpTo(5) && g[5] === 0xffff) return blockedV4Int(v4From(g[6]!, g[7]!)); // ::ffff:0:0/96
  if (zeroUpTo(6)) return blockedV4Int(v4From(g[6]!, g[7]!)); // ::/96 IPv4-compatible
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
    return blockedV4Int(v4From(g[6]!, g[7]!)); // 64:ff9b::/96 NAT64
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true; // 64:ff9b:1::/48 local NAT64
  if (g[0] === 0x2002) return blockedV4Int(v4From(g[1]!, g[2]!)); // 2002::/16 6to4
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    // Teredo: server IPv4 in groups 2-3, client IPv4 (inverted) in groups 6-7.
    const client = ~v4From(g[6]!, g[7]!) >>> 0;
    return blockedV4Int(v4From(g[2]!, g[3]!)) || blockedV4Int(client);
  }
  return false;
}

/** Whether an IP address (v4 or v6, any textual form Node accepts) must not be connected to. */
export function isBlockedAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4ToInt(ip);
    return n === null || blockedV4Int(n);
  }
  if (kind === 6) {
    const g = v6Groups(ip);
    return g === null || blockedV6(g);
  }
  return true; // not an IP address at all: never connect to it as one
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: Resolver = (host) =>
  new Promise((resolve, reject) =>
    dnsLookup(host, { all: true, verbatim: true }, (err, addresses) =>
      err ? reject(err) : resolve(addresses),
    ),
  );

/** The host's addresses if every one of them is public; otherwise BlockedAddressError. */
export async function resolveChecked(host: string, resolver: Resolver = systemResolver) {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    if (isBlockedAddress(bare)) throw new BlockedAddressError(`${bare} is a private or reserved address`);
    return [{ address: bare, family: isIP(bare) }];
  }
  const addresses = await resolver(bare);
  if (!addresses.length) throw new BlockedAddressError(`${bare} has no address`);
  const bad = addresses.find((a) => isBlockedAddress(a.address));
  if (bad) throw new BlockedAddressError(`${bare} resolves to a private or reserved address`);
  return addresses;
}

/**
 * A fetch that only ever reaches public addresses (see the top of this file). One per
 * integration; the lookup runs for every new connection.
 */
export function guardedFetch(resolver: Resolver = systemResolver): FetchFn {
  const agent = new Agent({
    connect: {
      lookup: (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        resolveChecked(hostname, resolver).then(
          (addresses) =>
            options?.all
              ? callback(null, addresses)
              : callback(null, addresses[0]!.address, addresses[0]!.family),
          (err: Error) => callback(err),
        );
      },
    } as never,
  });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const first = new URL(input instanceof Request ? input.url : String(input));
    if (first.protocol !== 'https:')
      throw new BlockedAddressError('only https:// remote servers are allowed');
    // A literal IP host is never looked up by the socket: check it here.
    await resolveChecked(first.hostname, resolver);
    return followSameOrigin(
      first,
      init,
      (url, i) =>
        undiciFetch(url, {
          ...(i as object),
          dispatcher: agent,
          redirect: 'manual',
        } as never) as unknown as Promise<Response>,
    );
  }) as FetchFn;
}

/**
 * Sends the request and follows only same-origin 307/308 redirects (at most 3, the same method
 * and body). Any redirect to another origin, or of another kind, is refused.
 */
export async function followSameOrigin(
  first: URL,
  init: RequestInit | undefined,
  send: (url: URL, init: RequestInit | undefined) => Promise<Response>,
): Promise<Response> {
  let current = first;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await send(current, init);
    if (![301, 302, 303, 307, 308].includes(res.status)) {
      // A response that says it is huge is refused before it is read (streams are read as they come).
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > MAX_RESPONSE_BYTES)
        throw new BlockedAddressError('the server sent a response that is too large');
      return res;
    }
    const location = res.headers.get('location');
    const next = location ? new URL(location, current) : null;
    if (!next || next.origin !== first.origin)
      throw new BlockedAddressError('the server redirected to another address');
    if (res.status !== 307 && res.status !== 308) throw new BlockedAddressError('unsupported redirect');
    current = next;
  }
  throw new BlockedAddressError('too many redirects');
}
