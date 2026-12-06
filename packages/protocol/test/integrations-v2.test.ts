import { describe, expect, it } from 'vitest';
import { createEvent } from '../src/envelope.js';
import { AgentToBackend } from '../src/events.js';
import { IntegrationAction, IntegrationMirror, IntegrationResultPayload } from '../src/integrations.js';

const base = {
  id: 'github',
  name: 'GitHub',
  template: 'github',
  origin: 'phone',
  trust: 'trusted',
  enabled: true,
  transport: 'http',
  url: 'https://api.githubcopilot.com/mcp/',
  agents: 'all',
  auth: 'none',
  google: null,
  secrets: [{ name: 'Authorization', set: false }],
  status: { state: 'idle', error: null, protocolVersion: null, checkedAt: null },
  tools: [],
};

const v2 = {
  ...base,
  connection: {
    kind: 'oauth',
    signIn: {
      method: 'device',
      host: 'github.com',
      signedIn: false,
      account: null,
      scopes: ['repo'],
      pending: true,
    },
    signInUnavailable: null,
    failure: { kind: 'insufficient_scope', scopes: ['repo'] },
    serverDocs: null,
    checkedAt: '2026-12-07T10:00:00.000Z',
  },
  icons: [{ sha256: 'a'.repeat(64), mimeType: 'image/png', theme: 'dark', size: 1200 }],
};

describe('Milestone 6 protocol (backward compatible)', () => {
  it('a 3.1.0 mirror (no connection, no icons) still parses', () => {
    expect(IntegrationMirror.safeParse(base).success).toBe(true);
  });

  it('a 3.2.0 mirror parses with connection and icons', () => {
    const r = IntegrationMirror.parse(v2);
    expect(r.connection?.signIn?.host).toBe('github.com');
    expect(r.icons?.[0]?.sha256).toHaveLength(64);
  });

  it('the app 2.7.0 schema (without the new fields) accepts a 3.2.0 mirror and ignores them', () => {
    const appSchema = IntegrationMirror.omit({ connection: true, icons: true });
    const r = appSchema.safeParse(v2);
    expect(r.success).toBe(true);
    expect(r.success && 'connection' in r.data).toBe(false);
  });

  it('icons carry a hash, never a URL; only raster types', () => {
    expect(
      IntegrationMirror.safeParse({ ...v2, icons: [{ sha256: 'x', mimeType: 'image/png', size: 1 }] })
        .success,
    ).toBe(false);
    expect(
      IntegrationMirror.safeParse({
        ...v2,
        icons: [{ sha256: 'a'.repeat(64), mimeType: 'image/svg+xml', size: 1 }],
      }).success,
    ).toBe(false);
  });

  it('new actions and the device answer', () => {
    expect(
      IntegrationAction.safeParse({ action: 'oauth_device_start', integrationId: 'github' }).success,
    ).toBe(true);
    expect(IntegrationAction.safeParse({ action: 'probe', integrationId: 'github' }).success).toBe(true);
    const ok = IntegrationResultPayload.safeParse({
      requestId: '0192f7a0-0000-4000-8000-0000000000aa',
      ok: true,
      revision: 3,
      device: {
        userCode: 'ED4E-7310',
        verificationUri: 'https://github.com/login/device',
        expiresAt: '2026-12-07T10:15:00.000Z',
        interval: 5,
      },
    });
    expect(ok.success).toBe(true);
  });

  it('icon upload frames are size-limited base64', () => {
    const frame = (data: string) =>
      AgentToBackend.safeParse(
        createEvent('integration.icon', { sha256: 'a'.repeat(64), mimeType: 'image/png', data }, {}),
      ).success;
    expect(frame('iVBORw0KGgo=')).toBe(true);
    expect(frame('A'.repeat(200000))).toBe(false);
    expect(frame('<svg>')).toBe(false);
  });
});
