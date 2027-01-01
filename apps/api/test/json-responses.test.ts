import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { jsonResponses } from '../src/lib/json-responses.js';

let app: FastifyInstance;
afterEach(() => app.close());

let list = 'a'.repeat(5000);
async function make(compress = false) {
  list = 'a'.repeat(5000);
  app = Fastify();
  await app.register(helmet, { global: true });
  await app.register(cors, { origin: ['http://web.test'], credentials: true });
  jsonResponses(app, { compress });
  app.get('/list', async () => ({ list }));
  app.post('/list', async () => ({ list }));
  app.get('/small', async () => ({ ok: true }));
  app.get('/failed', async (_req, reply) => reply.code(500).send({ list }));
  app.get('/secret', async (_req, reply) => reply.header('cache-control', 'no-store').send({ list }));
  app.get('/page', async (_req, reply) => reply.type('text/html').send(`<p>${list}`));
  app.get('/file', async (_req, reply) => reply.type('image/png').send(Buffer.alloc(5000)));
  return app;
}
const gzip = { 'accept-encoding': 'gzip, deflate, br' };

describe('JSON answers', () => {
  it('leave out the headers only a page needs, and keep the ones that protect them', async () => {
    const { headers } = await (await make()).inject('/small');
    expect(headers['strict-transport-security']).toBeDefined();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(headers['referrer-policy']).toBeUndefined();
  });

  it('leave pages and files as they were', async () => {
    const a = await make(true);
    for (const url of ['/page', '/file']) {
      const { headers } = await a.inject({ url, headers: gzip });
      expect(headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(headers['content-security-policy']).toContain("default-src 'self'");
      expect(headers['etag']).toBeUndefined();
      expect(headers['content-encoding']).toBeUndefined();
    }
  });

  it('are not sent again to a client that has them, until they change', async () => {
    const a = await make();
    const first = await a.inject('/list');
    const etag = String(first.headers.etag);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const ask = (tag: string) =>
      a.inject({ url: '/list', headers: { 'if-none-match': tag, origin: 'http://web.test' } });

    // The edge and proxies may turn a tag weak or strong, or send several.
    for (const tag of [etag, etag.replace('W/', ''), `"x", ${etag}`]) {
      const same = await ask(tag);
      expect(same.statusCode).toBe(304);
      expect(same.body).toBe('');
      expect(same.headers.etag).toBe(etag);
      expect(same.headers['access-control-allow-origin']).toBe('http://web.test');
    }
    list = 'b'.repeat(5000);
    const changed = await ask(etag);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ list });
  });

  it('carry no tag when small, failed, secret or an answer to a change', async () => {
    const a = await make();
    for (const url of ['/small', '/failed', '/secret'])
      expect((await a.inject(url)).headers.etag).toBeUndefined();
    expect((await a.inject({ method: 'POST', url: '/list' })).headers.etag).toBeUndefined();
  });

  it('are compressed only when switched on, and only for a client that takes gzip', async () => {
    expect(
      (await (await make()).inject({ url: '/list', headers: gzip })).headers['content-encoding'],
    ).toBeUndefined();
    await app.close();
    const a = await make(true);
    const res = await a.inject({ url: '/list', headers: gzip });
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);
    expect(String(res.headers.vary)).toContain('Accept-Encoding');
    expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual({ list });
    for (const enc of [undefined, 'br', 'gzip;q=0, br']) {
      const plain = await a.inject({ url: '/list', headers: enc ? { 'accept-encoding': enc } : {} });
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.json()).toEqual({ list });
    }
    const same = await a.inject({
      url: '/list',
      headers: { ...gzip, 'if-none-match': String(res.headers.etag) },
    });
    expect(same.statusCode).toBe(304);
    expect(same.headers['content-encoding']).toBeUndefined();
  });
});
