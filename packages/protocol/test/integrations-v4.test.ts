import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AuthSummary,
  BindingErrorCode,
  CatalogEntry,
  CatalogEntryV2,
  ConnectionInfo,
  ConvertToConnectorAction,
  IntegrationAction,
  IntegrationErrorCode,
  IntegrationActionRequest,
  IntegrationMirror,
  IntegrationRequestPayload,
  IntegrationResultPayload,
  IntegrationsResponse,
  IntegrationsResponseV2,
  IntegrationsSnapshotPayload,
  INTEGRATIONS_V3_AGENT_VERSION,
  INTEGRATIONS_V4_AGENT_VERSION,
  INTEGRATIONS_V4_FEATURE,
  ManagedGoogleRequest,
  ManagedGoogleResult,
  ManagedOAuthRequest,
  managedGoogleSupported,
  managedOAuthSupported,
  OAuthCompleteRequest,
  SignInStartRequest,
  SignInStartResponse,
  versionBelow,
} from '../src/index.js';

/**
 * Milestone 8.1.3: every addition is optional and default-free. Payloads recorded from the previous schemas
 * (test/fixtures/m8-baseline-payloads.json) must parse to exactly the same values.
 */
const baseline = JSON.parse(
  readFileSync(new URL('./fixtures/m8-baseline-payloads.json', import.meta.url), 'utf8'),
) as Record<string, { schema: string; input: unknown; output: unknown }>;

const schemas = {
  IntegrationMirror,
  IntegrationsResponse,
  IntegrationsSnapshotPayload,
  ManagedGoogleRequest,
  ManagedGoogleResult,
  IntegrationActionRequest,
  IntegrationRequestPayload,
  IntegrationResultPayload,
} as const;

describe('existing payloads are unchanged', () => {
  it.each(Object.keys(baseline))('%s parses to the recorded value', (name) => {
    const c = baseline[name]!;
    const r = schemas[c.schema as keyof typeof schemas].safeParse(c.input);
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
    expect(JSON.parse(JSON.stringify(r.data))).toEqual(c.output);
  });

  it('keeps the catalog v1 template list exactly (installed apps parse the whole response with it)', () => {
    expect(CatalogEntry.shape.template.options).toEqual(['gmail', 'github', 'filesystem', 'remote']);
    expect(IntegrationsResponse.shape.catalog.element).toBe(CatalogEntry);
  });

  it('keeps managed Google requests valid as managed OAuth requests, unchanged', () => {
    for (const name of ['managedCode', 'managedRefresh']) {
      const c = baseline[name]!;
      expect(ManagedOAuthRequest.parse(c.input)).toEqual(c.output);
    }
  });

  it('sends convert_to_connector and Google Calendar adds as PC actions since M8.2 (PCs from 3.6.0)', () => {
    expect(
      IntegrationAction.parse({
        action: 'convert_to_connector',
        integrationId: 'x_y',
        connector: 'google-calendar',
      }),
    ).toEqual({ action: 'convert_to_connector', integrationId: 'x_y', connector: 'google-calendar' });
    expect(IntegrationAction.safeParse({ action: 'add', template: 'google_calendar' }).success).toBe(true);
    expect(IntegrationAction.safeParse({ action: 'add', template: 'notion' }).success).toBe(false);
    expect(IntegrationErrorCode.options).toContain('use_connector');
  });
});

describe('Milestone 8 additions', () => {
  it('gates on PC 3.6.0', () => {
    expect(INTEGRATIONS_V4_FEATURE).toBe('integrations.v4');
    expect(INTEGRATIONS_V4_AGENT_VERSION).toBe('3.6.0');
    expect(versionBelow(INTEGRATIONS_V3_AGENT_VERSION, INTEGRATIONS_V4_AGENT_VERSION)).toBe(true);
  });

  it('accepts the new optional ConnectionInfo fields and refuses bad values', () => {
    const base = (baseline['mirrorRemote']!.input as { connection: unknown }).connection as Record<
      string,
      unknown
    >;
    const full = {
      ...base,
      detectedBy: 'tool-call',
      provisional: false,
      authRequiredSeenAt: '2026-12-10T10:00:00.000Z',
      suggestedConnector: 'google-calendar',
      clientSource: 'managed',
    };
    expect(ConnectionInfo.parse(full)).toMatchObject(full);
    expect(ConnectionInfo.safeParse({ ...base, detectedBy: 'guess' }).success).toBe(false);
    expect(ConnectionInfo.safeParse({ ...base, clientSource: 'password' }).success).toBe(false);
    expect(ConnectionInfo.safeParse({ ...base, suggestedConnector: 'Not A Key' }).success).toBe(false);
    // No defaults: absent stays absent.
    expect('provisional' in ConnectionInfo.parse(base)).toBe(false);
  });

  it('serves new templates only in catalog v2, which v1 apps never see', () => {
    const v2 = {
      template: 'google_calendar',
      connector: 'google-calendar',
      title: 'Google Calendar',
      description: 'x',
      fromPhone: true,
      auth: [
        { kind: 'managed', provider: 'google' },
        { kind: 'manual', unsupported: true },
      ],
    };
    expect(CatalogEntryV2.parse(v2)).toEqual(v2);
    expect(CatalogEntry.safeParse(v2).success).toBe(false);
    const response = baseline['response']!.input as Record<string, unknown>;
    const r2 = IntegrationsResponseV2.parse({ ...response, catalogVersion: 2, catalog: [v2] });
    expect(r2.catalog[0]!.template).toBe('google_calendar');
    // A v1 app reading a v2 body would fail: the server must never send one without `?catalog=2`.
    expect(IntegrationsResponse.safeParse({ ...response, catalog: [v2] }).success).toBe(false);
    expect(AuthSummary.safeParse({ kind: 'oauth' }).success).toBe(false);
  });

  it('carries per-provider managed availability; older apps simply ignore it', () => {
    const response = baseline['response']!.input as Record<string, unknown>;
    expect(IntegrationsResponse.parse({ ...response, managed: { google: false } }).managed).toEqual({
      google: false,
    });
    expect(IntegrationsResponse.safeParse({ ...response, managed: { slack: true } }).success).toBe(false);
  });

  it('describes bound completion: start hash, launch or legacy URL, completion, refusals', () => {
    const key = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    expect(
      SignInStartRequest.parse({ idempotencyKey: key, completionHash: 'a'.repeat(64) }).completionHash,
    ).toBe('a'.repeat(64));
    expect(
      SignInStartRequest.safeParse({ idempotencyKey: key, completionHash: 'A'.repeat(64) }).success,
    ).toBe(false);
    expect(SignInStartRequest.parse({ idempotencyKey: key })).toEqual({ idempotencyKey: key });
    const at = '2026-12-10T10:00:00.000Z';
    expect(
      SignInStartResponse.safeParse({ launchUrl: 'https://api.example/l?t=x', expiresAt: at }).success,
    ).toBe(true);
    expect(
      SignInStartResponse.safeParse({ authUrl: 'https://accounts.google.com/x', expiresAt: at }).success,
    ).toBe(true);
    expect(
      SignInStartResponse.safeParse({ launchUrl: 'https://a/x', authUrl: 'https://b/x', expiresAt: at })
        .success,
    ).toBe(false);
    expect(SignInStartResponse.safeParse({ expiresAt: at }).success).toBe(false);
    expect(SignInStartResponse.safeParse({ launchUrl: 'http://api.example/l', expiresAt: at }).success).toBe(
      false,
    );
    const r = 'A'.repeat(43);
    expect(OAuthCompleteRequest.parse({ handle: r, completionSecret: r })).toEqual({
      handle: r,
      completionSecret: r,
    });
    expect(OAuthCompleteRequest.safeParse({ handle: r }).success).toBe(false);
    expect(OAuthCompleteRequest.safeParse({ handle: 'short', completionSecret: r }).success).toBe(false);
    expect(BindingErrorCode.options).toEqual([
      'app_outdated',
      'browser_mismatch',
      'signin_expired',
      'signin_refused',
    ]);
  });

  it('defines the conversion action schema for M8.2', () => {
    expect(
      ConvertToConnectorAction.parse({
        action: 'convert_to_connector',
        integrationId: 'google_calendar',
        connector: 'google-calendar',
      }),
    ).toMatchObject({ connector: 'google-calendar' });
    expect(
      ConvertToConnectorAction.safeParse({
        action: 'convert_to_connector',
        integrationId: 'x_y',
        connector: 'BAD',
      }).success,
    ).toBe(false);
  });

  it('keeps one secure-storage rule for every managed provider', () => {
    expect(managedOAuthSupported).toBe(managedGoogleSupported);
    expect(managedOAuthSupported('windows')).toBe(true);
    expect(managedOAuthSupported('macos')).toBe(false);
  });
});
