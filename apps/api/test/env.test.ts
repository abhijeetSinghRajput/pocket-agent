import { describe, expect, it } from 'vitest';
import { EnvError, loadEnv } from '../src/env.js';

const valid = {
  DATABASE_URL: 'mongodb://u:p@localhost:27017/db?replicaSet=rs0',
  REDIS_URL: 'redis://localhost:6379',
  WEB_ORIGINS: 'http://localhost:3000, https://app.example.com',
};

describe('loadEnv', () => {
  it('applies defaults and parses origins', () => {
    const env = loadEnv(valid);
    expect(env.PORT).toBe(4000);
    expect(env.HOST).toBe('127.0.0.1'); // never listen on the LAN unless explicitly configured
    expect(env.NODE_ENV).toBe('development');
    expect(env.WEB_ORIGINS).toEqual(['http://localhost:3000', 'https://app.example.com']);
  });

  it('asks for a compressed database connection, unless told not to', () => {
    const url = (over: Record<string, string>) => loadEnv({ ...valid, ...over }).DATABASE_URL;
    expect(url({})).toBe(`${valid.DATABASE_URL}&compressors=zlib`);
    expect(url({ DATABASE_URL: 'mongodb://localhost/db' })).toBe('mongodb://localhost/db?compressors=zlib');
    expect(url({ DATABASE_COMPRESSION: 'off' })).toBe(valid.DATABASE_URL);
    const own = `${valid.DATABASE_URL}&compressors=snappy`;
    expect(url({ DATABASE_URL: own })).toBe(own);
  });

  it('runs chat projection only when shadow mode is explicitly enabled', () => {
    expect(loadEnv(valid).CHAT_PROJECTION_SHADOW_ENABLED).toBe(false);
    expect(loadEnv({ ...valid, CHAT_PROJECTION_SHADOW_ENABLED: 'true' }).CHAT_PROJECTION_SHADOW_ENABLED).toBe(
      true,
    );
    expect(() => loadEnv({ ...valid, CHAT_PROJECTION_SHADOW_ENABLED: 'yes' })).toThrow(EnvError);
  });

  it('names missing variables without echoing values', () => {
    try {
      loadEnv({ ...valid, DATABASE_URL: 'mysql://secret-password@host/db', REDIS_URL: undefined });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(EnvError);
      const msg = (err as Error).message;
      expect(msg).toContain('DATABASE_URL');
      expect(msg).toContain('REDIS_URL');
      expect(msg).not.toContain('secret-password');
    }
  });

  it('production can only tighten rate limits and must use secure cookies', () => {
    const prod = { ...valid, NODE_ENV: 'production', WEB_ORIGINS: 'https://app.example.com' };
    expect(() => loadEnv({ ...prod, RATE_LIMIT_SCALE: '2' })).toThrow(/RATE_LIMIT_SCALE/);
    expect(loadEnv({ ...prod, RATE_LIMIT_SCALE: '0.5' }).RATE_LIMIT_SCALE).toBe(0.5);
    expect(() => loadEnv({ ...prod, COOKIE_SECURE: 'false' })).toThrow(/COOKIE_SECURE/);
    expect(loadEnv(prod).COOKIE_SECURE).toBe(true);
    expect(loadEnv(valid).COOKIE_SECURE).toBe(false); // plain-http local dev
  });

  it('enables projected chat history in production and preserves per-platform rollback', () => {
    const prod = { ...valid, NODE_ENV: 'production', WEB_ORIGINS: 'https://app.example.com' };
    expect(loadEnv(prod)).toMatchObject({
      CHAT_PROJECTION_SHADOW_ENABLED: true,
      CHAT_PROJECTION_INCREMENTAL_ENABLED: true,
      CHAT_PROJECTED_HISTORY_ANDROID: true,
      CHAT_PROJECTED_HISTORY_WEB: true,
    });
    expect(loadEnv({ ...prod, CHAT_PROJECTED_HISTORY_ANDROID: 'false' })).toMatchObject({
      CHAT_PROJECTED_HISTORY_ANDROID: false,
      CHAT_PROJECTED_HISTORY_WEB: true,
    });
  });

  it('rejects an invalid port', () => {
    expect(() => loadEnv({ ...valid, PORT: '70000' })).toThrow(EnvError);
  });

  it('requires https origins in production', () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production' })).toThrow(/https/);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'production', WEB_ORIGINS: 'https://app.example.com' }).NODE_ENV,
    ).toBe('production');
  });
});
