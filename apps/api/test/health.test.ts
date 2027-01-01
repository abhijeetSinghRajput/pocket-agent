import { HealthResponse } from '@pocket-agent/protocol';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { Probe } from '../src/routes/health.js';

const up: Probe = async () => 1;
const down: Probe = async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
};
const hang: Probe = () => new Promise(() => undefined);

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function make(database: Probe, redis: Probe) {
  app = await buildApp({
    env: { WEB_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
    health: { version: '0.0.0-test', probes: { database, redis }, timeoutMs: 100 },
  });
  return app;
}

describe('GET /health', () => {
  it('returns 200 and a schema-valid body when all dependencies are up', async () => {
    const res = await (await make(up, up)).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = HealthResponse.parse(res.json());
    expect(body.status).toBe('ok');
    expect(body.checks.database.status).toBe('up');
  });

  it('returns 503 degraded when redis is down', async () => {
    const res = await (await make(up, down)).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    const body = HealthResponse.parse(res.json());
    expect(body.status).toBe('degraded');
    expect(body.checks.redis).toMatchObject({ status: 'down' });
  });

  it('does not hang when a dependency hangs', async () => {
    const res = await (await make(hang, up)).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.database.error).toMatch(/timeout/);
  });

  it('returns 503 degraded when the bus is not receiving, though Redis answers (1 Jan 2027)', async () => {
    const bus = {
      status: 'down' as const,
      subscriber: 'ready',
      channels: 6,
      subscribed: 0,
      probeAgeMs: null,
      error: 'not subscribed to every channel',
    };
    app = await buildApp({
      env: { WEB_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
      health: { version: '0.0.0-test', probes: { database: up, redis: up }, timeoutMs: 100, bus: () => bus },
    });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    const body = HealthResponse.parse(res.json());
    expect(body.status).toBe('degraded');
    expect(body.checks.redis.status).toBe('up');
    expect(body.checks.bus).toMatchObject({ status: 'down', channels: 6, subscribed: 0 });
  });

  it('reports a healthy bus and stays 200', async () => {
    const bus = { status: 'up' as const, subscriber: 'ready', channels: 6, subscribed: 6, probeAgeMs: 1200 };
    app = await buildApp({
      env: { WEB_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
      health: { version: '0.0.0-test', probes: { database: up, redis: up }, timeoutMs: 100, bus: () => bus },
    });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(HealthResponse.parse(res.json()).checks.bus).toMatchObject({ status: 'up', subscribed: 6 });
  });

  it('liveness never touches dependencies', async () => {
    const res = await (await make(hang, hang)).inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
  });
});

describe('safety switches', () => {
  it('refuses to disable rate limits outside tests', async () => {
    await expect(
      buildApp({
        env: { WEB_ORIGINS: ['https://app.example.com'], NODE_ENV: 'production' },
        health: { version: 'x', probes: { database: up, redis: up } },
        disableRateLimits: true,
      }),
    ).rejects.toThrow(/only allowed when NODE_ENV=test/);
  });
});

describe('HTTP hardening', () => {
  it('allows CORS only for configured origins', async () => {
    const a = await make(up, up);
    const ok = await a.inject({
      method: 'GET',
      url: '/health/live',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await a.inject({
      method: 'GET',
      url: '/health/live',
      headers: { origin: 'https://evil.example' },
    });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets security headers', async () => {
    const res = await (await make(up, up)).inject({ method: 'GET', url: '/health/live' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    // Asked every few seconds: without the headers only a page needs. Other routes keep them.
    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(
      (await (await make(up, up)).inject({ url: '/nowhere' })).headers['content-security-policy'],
    ).toBeDefined();
  });

  it('returns a generic 404', async () => {
    const res = await (await make(up, up)).inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });
});

describe('the database probe', () => {
  const start = async (database: Probe, databaseFreshMs: number) => {
    app = await buildApp({
      env: { WEB_ORIGINS: ['http://localhost:3000'], NODE_ENV: 'test' },
      health: { version: 'x', probes: { database, redis: up }, databaseFreshMs },
    });
    return async () => (await app!.inject({ method: 'GET', url: '/health' })).statusCode;
  };

  it('is not repeated while the database was just reachable, then is again', async () => {
    let calls = 0;
    const get = await start(async () => void calls++, 60);
    expect([await get(), await get(), await get()]).toEqual([200, 200, 200]);
    expect(calls).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    await get();
    expect(calls).toBe(2);
  });

  it('never remembers a failure: recovery shows on the next request', async () => {
    let broken = true;
    const get = await start(async () => {
      if (broken) throw new Error('down');
    }, 60_000);
    expect(await get()).toBe(503);
    broken = false;
    expect(await get()).toBe(200);
  });
});
