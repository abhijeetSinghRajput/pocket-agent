import { describe, expect, it } from 'vitest';
import {
  catalogEntries,
  catalogV1,
  catalogV2,
  connectMethod,
  connectMethodLabel,
  handleFromReturn,
  isLaunchUrl,
  oauthReturnUrl,
} from '../src/index.js';

const API = 'https://pocket-agent-api.onrender.com';
const T = 'a'.repeat(42) + 'Z';

describe('launch links (bound sign-in, M8.5)', () => {
  it('accepts only the app’s own API, the launch path and one well-formed token', () => {
    expect(isLaunchUrl(`${API}/integrations/oauth/launch?t=${T}`, API)).toBe(true);
    for (const bad of [
      `http://pocket-agent-api.onrender.com/integrations/oauth/launch?t=${T}`,
      `https://evil.example/integrations/oauth/launch?t=${T}`,
      `https://pocket-agent-api.onrender.com.evil.example/integrations/oauth/launch?t=${T}`,
      `${API}/integrations/oauth/launch/?t=${T}`,
      `${API}/integrations/google/callback?t=${T}`,
      `${API}/integrations/oauth/launch?t=short`,
      `${API}/integrations/oauth/launch?t=${T}&next=https://evil.example`,
      `${API}/integrations/oauth/launch?t=${T}#x`,
      `https://user:pw@pocket-agent-api.onrender.com/integrations/oauth/launch?t=${T}`,
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
      'not a url',
      42,
      null,
    ]) {
      expect(isLaunchUrl(bad, API), String(bad)).toBe(false);
    }
  });
});

describe('the consent result’s return address', () => {
  it('reads the handle only from the exact return address of this app', () => {
    expect(oauthReturnUrl('pocketagent')).toBe('pocketagent://integrations/oauth-return');
    expect(handleFromReturn(`pocketagent://integrations/oauth-return?handle=${T}`, 'pocketagent')).toBe(T);
    for (const bad of [
      `pocketagentcheck://integrations/oauth-return?handle=${T}`,
      `pocketagent://integrations/other?handle=${T}`,
      `pocketagent://integrations/oauth-return?handle=short`,
      `pocketagent://integrations/oauth-return?handle=${T}&code=x`,
      `pocketagent://integrations/oauth-return?handle=${T}&handle=${T}`,
      `https://evil.example/integrations/oauth-return?handle=${T}`,
      'pocketagent://integrations/oauth-return',
      undefined,
    ]) {
      expect(handleFromReturn(bad, 'pocketagent'), String(bad)).toBeNull();
    }
  });
});

describe('how a catalog entry connects (registry-driven)', () => {
  const v2 = catalogEntries(
    catalogV2({
      flags: { CATALOG_GOOGLE_CALENDAR: true },
      boundCompletionRequired: true,
      agentVersion: '3.6.0',
    }),
  );
  const by = (template: string) => v2.find((e) => e.template === template)!;

  it('derives each connector’s method from its auth strategies, not from a fixed list', () => {
    expect(connectMethod(by('gmail'), { google: true })).toEqual({
      kind: 'managed',
      provider: 'google',
      available: true,
    });
    expect(connectMethod(by('google_calendar'), { google: true })).toMatchObject({ kind: 'managed' });
    expect(connectMethod(by('github'))).toEqual({ kind: 'device' });
    expect(connectMethod(by('remote'))).toEqual({ kind: 'discover' });
    expect(connectMethod(by('filesystem'))).toEqual({ kind: 'pc_only' });
  });

  it('keeps a managed provider first but unavailable when this PC can’t use it', () => {
    const m = connectMethod(by('gmail'), { google: false });
    expect(m).toEqual({ kind: 'managed', provider: 'google', available: false });
    expect(connectMethodLabel(m)).toContain('isn’t available');
  });

  it('supports keys, no sign-in and unknown future connectors without app changes', () => {
    const entry = (auth: Parameters<typeof connectMethod>[0]['auth']) => ({ fromPhone: true, auth });
    expect(connectMethod(entry([{ kind: 'manual' }]))).toEqual({ kind: 'token' });
    expect(connectMethod(entry([{ kind: 'none' }]))).toEqual({ kind: 'none' });
    expect(connectMethod(entry([{ kind: 'manual', unsupported: true }, { kind: 'discover' }]))).toEqual({
      kind: 'discover',
    });
    for (const m of [{ kind: 'token' }, { kind: 'none' }, { kind: 'device' }] as const)
      expect(connectMethodLabel(m).length).toBeGreaterThan(3);
  });

  it('gives catalog v1 entries the same registry auth (older servers)', () => {
    const v1 = catalogEntries(catalogV1());
    expect(v1.map((e) => e.template)).toEqual(['gmail', 'github', 'filesystem', 'remote']);
    expect(v1.find((e) => e.template === 'gmail')).toMatchObject({
      connector: 'gmail',
      auth: [
        { kind: 'managed', provider: 'google' },
        { kind: 'manual', unsupported: true },
      ],
    });
    expect(connectMethod(v1.find((e) => e.template === 'remote')!)).toEqual({ kind: 'discover' });
  });
});
