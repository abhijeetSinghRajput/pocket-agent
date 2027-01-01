import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

/** Headers that tell a browser how to treat a page. A JSON answer is never one. */
const PAGE_HEADERS = [
  'cross-origin-opener-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
];
/** Should a browser be made to open one as a page after all: nothing runs, loads or is framed. */
const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";
/** Below this, a tag or compression costs about as much as it saves. */
const SMALL = 1024;

/** What a client already holds is not sent again (If-None-Match allows several tags, weak or not). */
const holds = (header: string | undefined, tag: string) =>
  !!header?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag.slice(2));

/**
 * Smaller JSON answers, whatever the route:
 *  - without the headers only a page needs (HSTS, nosniff and CORP stay);
 *  - GETs carry a tag, and a client that sends it back gets an empty 304 if nothing changed. The
 *    answer is still worked out for that user every time (`no-cache`): only its bytes are saved;
 *  - `compress`: gzipped here. Off by default, as Render's edge compresses towards the client
 *    already; for if it turns out to charge for what leaves this process instead.
 *
 * Answers marked `no-store` (sign-in secrets) are neither tagged nor compressed.
 */
export function jsonResponses(app: FastifyInstance, opts: { compress: boolean }): void {
  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (typeof payload !== 'string') return payload;
    if (!String(reply.getHeader('content-type') ?? '').startsWith('application/json')) return payload;
    for (const h of PAGE_HEADERS) reply.removeHeader(h);
    if (reply.hasHeader('content-security-policy')) reply.header('content-security-policy', JSON_CSP);

    const cache = String(reply.getHeader('cache-control') ?? '');
    if (req.method !== 'GET' || reply.statusCode !== 200 || cache.includes('no-store')) return payload;
    if (Buffer.byteLength(payload) < SMALL) return payload;

    const tag = `W/"${createHash('sha256').update(payload).digest('base64url').slice(0, 22)}"`;
    reply.header('etag', tag);
    if (!cache) reply.header('cache-control', 'private, no-cache');
    if (holds(req.headers['if-none-match'], tag)) {
      reply.code(304).removeHeader('content-type').removeHeader('content-length');
      return null;
    }
    if (!opts.compress) return payload;
    const vary = String(reply.getHeader('vary') ?? '');
    reply.header('vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    if (!/\bgzip\b(?!\s*;\s*q=0(\.0*)?\s*(,|$))/i.test(String(req.headers['accept-encoding'] ?? '')))
      return payload;
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return gzipAsync(payload, { level: 5 });
  });
}
