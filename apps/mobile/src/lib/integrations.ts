import { integrationErrorMessage, newestRevision } from '@pocket-agent/core';
import { pinFor, sealForPc, sealReadiness, SealGuardError } from '@pocket-agent/core/seal-guard';
import {
  IntegrationChangeResponse,
  IntegrationMirror,
  IntegrationsResponse,
  IntegrationsResponseV2,
  SignInStartResponse,
  AddIntegrationRequest,
  type AccountTemplate,
  type ProviderId,
  type ToolPolicyValue,
} from '@pocket-agent/protocol';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useCallback } from 'react';
import { z } from 'zod';
import { API_URL, ApiClientError, apiRequest, authHeaders } from '@/lib/api';
import { sealSelfTest, secureRandom } from '@/lib/crypto';
import { forgetPin, readPin, savePin } from '@/lib/key-pins';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/query';

/**
 * A PC's integrations (docs/mcp-integrations-m5-plan.md §5): the server's mirror, and changes sent
 * live to the PC. Every change carries a fresh idempotency key; the revision each answer returns is
 * kept in the cache (the mirror trails the PC by about a second), and remove / token / sign-out
 * send it as `ifRevision`. Nothing is queued while the PC is offline.
 */

const key = (deviceId: string) => ['integrations', deviceId] as const;
const base = (deviceId: string) => `/devices/${encodeURIComponent(deviceId)}/integrations`;
const newKey = () => Crypto.randomUUID();

/** Catalog v2 (Milestone 8: every registry connector this PC can add, and how it signs in), else v1. */
const IntegrationsReply = z.union([IntegrationsResponseV2, IntegrationsResponse]);

/**
 * The mirror plus the newest revision any answer has reported, and when this phone last changed something
 * (`changedAt`): the server's mirror trails the PC by about a second, so for a short while an older mirror must not
 * replace what the PC already answered (the switch would jump back, then forward again).
 */
export type IntegrationsView = z.infer<typeof IntegrationsReply> & {
  knownRevision: number;
  changedAt?: number;
};

/** How long a fresher local answer wins over an older mirror (the PC's snapshot normally arrives within ~1 s). */
const MIRROR_CATCH_UP_MS = 15_000;

/** Unfinished "add account" setups are included (Milestone 7; servers before that ignore the query). */
export function fetchIntegrations(deviceId: string, signal?: AbortSignal) {
  return apiRequest(
    `${base(deviceId)}?include=pending&catalog=2`,
    IntegrationsReply,
    signal ? { signal } : {},
  );
}

export function useIntegrations(deviceId: string) {
  const client = useQueryClient();
  const fetcher = useCallback(
    async (signal: AbortSignal): Promise<IntegrationsView> => {
      const fresh = await fetchIntegrations(deviceId, signal);
      const cached = client.getQueryData<IntegrationsView>(key(deviceId));
      // The mirror hasn't caught up with a change this phone just made: keep what the PC answered.
      if (
        cached?.changedAt !== undefined &&
        fresh.revision < cached.knownRevision &&
        Date.now() - cached.changedAt < MIRROR_CATCH_UP_MS
      )
        return cached;
      return { ...fresh, knownRevision: newestRevision(fresh.revision, cached?.knownRevision) };
    },
    [client, deviceId],
  );
  const poll = usePoll(key(deviceId), fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) =>
      (e.eventType === 'integrations.changed' && e.payload.deviceId === deviceId) ||
      e.eventType === 'device.status.changed',
  );
  return poll;
}

/** A connection as it will be after `change` (enabled, agents, tool policies), for an immediate screen. */
function withChange(
  i: IntegrationMirror,
  change: {
    enabled?: boolean;
    agents?: 'all' | ProviderId[];
    tools?: Record<string, ToolPolicyValue>;
    trusted?: true;
  },
): IntegrationMirror {
  return {
    ...i,
    ...(change.trusted ? { trust: 'trusted' as const } : {}),
    ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
    ...(change.agents !== undefined ? { agents: change.agents } : {}),
    ...(change.tools
      ? { tools: i.tools.map((t) => (change.tools![t.name] ? { ...t, policy: change.tools![t.name]! } : t)) }
      : {}),
  };
}

/** Puts a change's answer into the cache at once (the live refresh brings the rest). */
function applyChange(
  client: QueryClient,
  deviceId: string,
  r: IntegrationChangeResponse,
  removedId?: string,
) {
  client.setQueryData<IntegrationsView>(key(deviceId), (old) => {
    if (!old) return old;
    let integrations = old.integrations;
    if (removedId) integrations = integrations.filter((i) => i.id !== removedId);
    if (r.integration) {
      const next = r.integration;
      integrations = integrations.some((i) => i.id === next.id)
        ? integrations.map((i) => (i.id === next.id ? next : i))
        : [...integrations, next];
    }
    return {
      ...old,
      integrations,
      knownRevision: newestRevision(old.knownRevision, r.revision),
      changedAt: Date.now(),
    };
  });
  void client.invalidateQueries({ queryKey: key(deviceId), exact: true }, { cancelRefetch: false });
}

/**
 * What a change that must not race sends (Milestone 7): with a 3.4.0+ PC, that connection's own revision, so a
 * change to another account never makes it stale; with older PCs, the PC-wide revision as before.
 */
async function revisionsFor(
  client: QueryClient,
  deviceId: string,
  integrationId: string,
): Promise<{ ifRevision: number } | { ifConnectionRevision: number }> {
  const cached = client.getQueryData<IntegrationsView>(key(deviceId));
  const fresh = await fetchIntegrations(deviceId);
  const mine = fresh.integrations.find((i) => i.id === integrationId);
  if (fresh.multiAccount && mine?.connectionRevision !== undefined)
    return { ifConnectionRevision: mine.connectionRevision };
  return { ifRevision: newestRevision(fresh.revision, cached?.knownRevision) };
}

const revisionQuery = (r: { ifRevision: number } | { ifConnectionRevision: number }) =>
  'ifRevision' in r ? `ifRevision=${r.ifRevision}` : `ifConnectionRevision=${r.ifConnectionRevision}`;

/** A sentence for any error from these calls (never a raw server text, never a secret). */
export function integrationErrorText(err: unknown): string {
  if (err instanceof SealGuardError) return integrationErrorMessage(err.code);
  if (err instanceof ApiClientError) return integrationErrorMessage(err.code);
  if (err instanceof Error && err.message === 'pin_unavailable')
    return integrationErrorMessage('pin_unavailable');
  return integrationErrorMessage('failed');
}

const ChangeResponse = IntegrationChangeResponse;
/** The registry templates the phone can add (the custom remote server has its own call). */
export type AddTemplate = Exclude<z.infer<typeof AddIntegrationRequest>['template'], 'remote'>;
export const ADD_TEMPLATES: readonly string[] = AddIntegrationRequest.options[0].shape.template.options;
const DeviceStartResponse = z.object({
  revision: z.number().int(),
  integration: IntegrationMirror.nullable(),
  device: z.object({
    userCode: z.string().min(4).max(32),
    verificationUri: z.url(),
    expiresAt: z.string(),
    interval: z.number().int(),
  }),
});
export type DeviceStart = z.infer<typeof DeviceStartResponse>['device'];
const VerifyResponse = z.object({ verified: z.boolean() });

export function useIntegrationActions(deviceId: string) {
  const client = useQueryClient();
  return {
    /** A registry connector by its template (catalog v2 lists which ones this PC and server allow). */
    async add(template: AddTemplate) {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), template },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Only from the untrusted-server warning's confirm button. */
    /** `listing`: picked in Browse (`mcp:<id>`), added trusted once the server checked the address. */
    async addRemote(input: { name: string; url: string; agents?: 'all' | ProviderId[]; listing?: string }) {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          template: 'remote',
          name: input.name.trim(),
          url: input.url.trim(),
          ...(input.agents ? { agents: input.agents } : {}),
          // Still acknowledged: a server not yet updated ignores `listing` and adds it untrusted, as before.
          acknowledgedUntrusted: true,
          ...(input.listing ? { listing: input.listing } : {}),
        },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    async update(
      integrationId: string,
      change: {
        enabled?: boolean;
        agents?: 'all' | ProviderId[];
        tools?: Record<string, ToolPolicyValue>;
        trusted?: true;
      },
    ) {
      // Shown at once (a switch stays where the finger left it); put back if the PC refuses.
      const before = client.getQueryData<IntegrationsView>(key(deviceId));
      client.setQueryData<IntegrationsView>(key(deviceId), (old) =>
        old
          ? {
              ...old,
              changedAt: Date.now(),
              integrations: old.integrations.map((i) => (i.id === integrationId ? withChange(i, change) : i)),
            }
          : old,
      );
      let r: IntegrationChangeResponse;
      try {
        r = await apiRequest(`${base(deviceId)}/${integrationId}`, ChangeResponse, {
          method: 'PATCH',
          body: { idempotencyKey: newKey(), ...change },
        });
      } catch (err) {
        client.setQueryData(key(deviceId), before);
        throw err;
      }
      applyChange(client, deviceId, r);
      return r.integration;
    },

    async remove(integrationId: string) {
      const revisions = await revisionsFor(client, deviceId, integrationId);
      const r = await apiRequest(
        `${base(deviceId)}/${integrationId}?idempotencyKey=${newKey()}&${revisionQuery(revisions)}`,
        ChangeResponse,
        { method: 'DELETE' },
      );
      applyChange(client, deviceId, r, integrationId);
    },

    async test(integrationId: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/test`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey() },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Starts a Google sign-in for this PC (Milestone 8.5: bound, see `oauth-session`). */
    googleStart(
      integrationId: string,
      authMode: 'managed' | 'custom',
      completionHash: string,
    ): Promise<SignInStartResponse> {
      return apiRequest(`${base(deviceId)}/${integrationId}/google/start`, SignInStartResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), authMode, completionHash },
      });
    },

    /** Finishes a bound browser sign-in (the server checks the account, secret, handle and PC). */
    async completeSignIn(handle: string, completionSecret: string) {
      const r = await apiRequest('/integrations/oauth/complete', ChangeResponse, {
        method: 'POST',
        body: { handle, completionSecret },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Switches a custom server to its registry connector, in place (name, tools and their settings kept). */
    async convert(integrationId: string, connector: string) {
      const revisions = await revisionsFor(client, deviceId, integrationId);
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/convert`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), connector, ...revisions },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    // ------------------------------------------------ Milestone 6 (PCs from 3.2.0)

    /** Asks the PC to check again how the server signs in. */
    async probe(integrationId: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/probe`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey() },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Device sign-in (GitHub): the code to show, and where (the screen checks the host again). */
    async deviceSignIn(integrationId: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/oauth/device`, DeviceStartResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey() },
      });
      applyChange(client, deviceId, { revision: r.revision, integration: r.integration });
      return r.device;
    },

    /** Starts a browser sign-in with any provider (Milestone 8.5: bound, see `oauth-session`). */
    oauthStart(integrationId: string, completionHash: string): Promise<SignInStartResponse> {
      return apiRequest(`${base(deviceId)}/${integrationId}/oauth/start`, SignInStartResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), completionHash },
      });
    },

    async oauthCancel(integrationId: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/oauth/cancel`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey() },
      });
      applyChange(client, deviceId, r);
    },

    async oauthSignOut(integrationId: string) {
      const revisions = await revisionsFor(client, deviceId, integrationId);
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/oauth/signout`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), ...revisions },
      });
      applyChange(client, deviceId, r);
    },

    async googleSignOut(integrationId: string) {
      const revisions = await revisionsFor(client, deviceId, integrationId);
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/google/signout`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), ...revisions },
      });
      applyChange(client, deviceId, r);
    },

    /**
     * Seals `plaintext` to this PC's pinned key on the phone and sends only the envelope. Refuses
     * (SealGuardError) unless the encryption check passed, the server reports the key verified, and
     * it equals the key pinned on this phone.
     */
    async setSecret(integrationId: string, secretName: string, plaintext: string) {
      const selfTest = sealSelfTest();
      const fresh = await fetchIntegrations(deviceId);
      const pin = await readPin(deviceId);
      const readiness = sealReadiness({ deviceId, selfTestOk: selfTest.ok, serverKey: fresh.key, pin });
      const requestId = newKey();
      const sealed = sealForPc(readiness, { integrationId, secretName, requestId }, plaintext, secureRandom);
      const cached = client.getQueryData<IntegrationsView>(key(deviceId));
      const mine = fresh.integrations.find((i) => i.id === integrationId);
      const revisions =
        fresh.multiAccount && mine?.connectionRevision !== undefined
          ? { ifConnectionRevision: mine.connectionRevision }
          : { ifRevision: newestRevision(fresh.revision, cached?.knownRevision) };
      const r = await apiRequest(
        `${base(deviceId)}/${integrationId}/secrets/${encodeURIComponent(secretName)}`,
        ChangeResponse,
        { method: 'PUT', body: { idempotencyKey: requestId, ...revisions, sealed } },
      );
      applyChange(client, deviceId, r);
    },

    // ------------------------------------------------ Milestone 7 (PCs from 3.4.0): several accounts

    /** "Add another account": a new, unfinished connection (never usable by agents until finished). */
    async addAccount(template: AccountTemplate, label?: string) {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), template, connection: label ? { label } : {} },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Another connection to the same remote server (another account there). */
    async addRemoteAccount(input: { name: string; url: string; label?: string }) {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          template: 'remote',
          name: input.name,
          url: input.url,
          acknowledgedUntrusted: true,
          connection: input.label ? { label: input.label } : {},
        },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    async setLabel(integrationId: string, label: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}`, ChangeResponse, {
        method: 'PATCH',
        body: { idempotencyKey: newKey(), label },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** One-time copy of tool settings from another account, while this one is being added. */
    async copyPolicies(integrationId: string, fromConnectionId: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/copy-policies`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), from: fromConnectionId },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Finishes "add account": the PC checks the sign-in, the verified account and the name. */
    async completeSetup(integrationId: string, label: string) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/complete`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), label },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** A provider's default account for reading (null: none). */
    async setDefault(provider: string, connectionId: string | null) {
      const fresh = await fetchIntegrations(deviceId);
      await apiRequest(
        `/devices/${encodeURIComponent(deviceId)}/integration-defaults/${encodeURIComponent(provider)}`,
        ChangeResponse,
        {
          method: 'PUT',
          body: { idempotencyKey: newKey(), connectionId, ifDefaultsRevision: fresh.defaultsRevision ?? 0 },
        },
      );
      void client.invalidateQueries({ queryKey: key(deviceId), exact: true });
    },

    /**
     * The user compared the code with the PC's screen. "They match": the server marks the key
     * verified, then the key is pinned on this phone; if the pin can't be stored, the error says so
     * and sealing stays off. "They don't match": the server is told and any pin is dropped.
     */
    async verifyKey(pcKey: { keyId: string; publicKey: string; fingerprint: string }, matches: boolean) {
      const pin = pinFor(deviceId, pcKey); // refuses a key whose id/fingerprint isn't derived from it
      const r = await apiRequest(
        `/devices/${encodeURIComponent(deviceId)}/integration-key/verify`,
        VerifyResponse,
        {
          method: 'POST',
          body: { keyId: pcKey.keyId, fingerprint: pcKey.fingerprint, matches },
        },
      );
      if (matches && r.verified) await savePin(pin);
      else await forgetPin(deviceId).catch(() => undefined);
      void client.invalidateQueries({ queryKey: key(deviceId), exact: true });
      return r.verified;
    },
  };
}

/** The pin state for a PC, for the screens (sealing re-checks it every time). */
export async function pinStateFor(
  deviceId: string,
  serverKey: IntegrationsResponse['key'],
): Promise<ReturnType<typeof sealReadiness>> {
  const pin = await readPin(deviceId);
  return sealReadiness({ deviceId, selfTestOk: sealSelfTest().ok, serverKey, pin });
}

export type { IntegrationMirror };

/** Runs a change and turns any failure into an Error whose message is a sentence for the user. */
export async function friendly<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(integrationErrorText(err));
  }
}

/** A validated server icon from our API (never the server's own host), with this session's auth. */
export function iconSource(sha256: string): {
  uri: string;
  headers: Record<string, string>;
  cacheKey: string;
} {
  return {
    uri: `${API_URL}/integration-icons/${sha256}`,
    headers: authHeaders(),
    cacheKey: `integration-icon-${sha256}`,
  };
}
