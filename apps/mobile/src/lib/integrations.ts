import { integrationErrorMessage, newestRevision } from '@pocket-agent/core';
import { pinFor, sealForPc, sealReadiness, SealGuardError } from '@pocket-agent/core/seal-guard';
import {
  IntegrationChangeResponse,
  IntegrationsResponse,
  type IntegrationMirror,
  type ProviderId,
  type ToolPolicyValue,
} from '@pocket-agent/protocol';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import * as Crypto from 'expo-crypto';
import { useCallback } from 'react';
import { z } from 'zod';
import { ApiClientError, apiRequest } from '@/lib/api';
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

/** The mirror plus the newest revision any answer has reported. */
export type IntegrationsView = IntegrationsResponse & { knownRevision: number };

export function fetchIntegrations(deviceId: string, signal?: AbortSignal) {
  return apiRequest(base(deviceId), IntegrationsResponse, signal ? { signal } : {});
}

export function useIntegrations(deviceId: string) {
  const client = useQueryClient();
  const fetcher = useCallback(
    async (signal: AbortSignal): Promise<IntegrationsView> => {
      const fresh = await fetchIntegrations(deviceId, signal);
      const known = client.getQueryData<IntegrationsView>(key(deviceId))?.knownRevision;
      return { ...fresh, knownRevision: newestRevision(fresh.revision, known) };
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
    return { ...old, integrations, knownRevision: newestRevision(old.knownRevision, r.revision) };
  });
  void client.invalidateQueries({ queryKey: key(deviceId), exact: true }, { cancelRefetch: false });
}

/** The revision to send as `ifRevision`: the newest the app has seen. */
async function currentRevision(client: QueryClient, deviceId: string): Promise<number> {
  const cached = client.getQueryData<IntegrationsView>(key(deviceId));
  const fresh = await fetchIntegrations(deviceId);
  return newestRevision(fresh.revision, cached?.knownRevision);
}

/** A sentence for any error from these calls (never a raw server text, never a secret). */
export function integrationErrorText(err: unknown): string {
  if (err instanceof SealGuardError) return integrationErrorMessage(err.code);
  if (err instanceof ApiClientError) return integrationErrorMessage(err.code);
  if (err instanceof Error && err.message === 'pin_unavailable')
    return integrationErrorMessage('pin_unavailable');
  return integrationErrorMessage('failed');
}

const ChangeResponse = IntegrationChangeResponse;
const VerifyResponse = z.object({ verified: z.boolean() });

export function useIntegrationActions(deviceId: string) {
  const client = useQueryClient();
  return {
    async add(template: 'gmail' | 'github') {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), template },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    /** Only from the untrusted-server warning's confirm button. */
    async addRemote(input: { name: string; url: string; agents?: 'all' | ProviderId[] }) {
      const r = await apiRequest(base(deviceId), ChangeResponse, {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          template: 'remote',
          name: input.name.trim(),
          url: input.url.trim(),
          ...(input.agents ? { agents: input.agents } : {}),
          acknowledgedUntrusted: true,
        },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    async update(
      integrationId: string,
      change: { enabled?: boolean; agents?: 'all' | ProviderId[]; tools?: Record<string, ToolPolicyValue> },
    ) {
      const r = await apiRequest(`${base(deviceId)}/${integrationId}`, ChangeResponse, {
        method: 'PATCH',
        body: { idempotencyKey: newKey(), ...change },
      });
      applyChange(client, deviceId, r);
      return r.integration;
    },

    async remove(integrationId: string) {
      const ifRevision = await currentRevision(client, deviceId);
      const r = await apiRequest(
        `${base(deviceId)}/${integrationId}?idempotencyKey=${newKey()}&ifRevision=${ifRevision}`,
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

    /** The Google consent page for this PC's sign-in (opened in the browser by the screen). */
    async googleStart(integrationId: string): Promise<string> {
      const r = await apiRequest(
        `${base(deviceId)}/${integrationId}/google/start`,
        z.object({ authUrl: z.url(), expiresAt: z.string() }),
        { method: 'POST', body: { idempotencyKey: newKey() } },
      );
      if (!/^https:\/\/accounts\.google\.com\//.test(r.authUrl))
        throw new ApiClientError(200, 'bad_response', '');
      return r.authUrl;
    },

    async googleSignOut(integrationId: string) {
      const ifRevision = await currentRevision(client, deviceId);
      const r = await apiRequest(`${base(deviceId)}/${integrationId}/google/signout`, ChangeResponse, {
        method: 'POST',
        body: { idempotencyKey: newKey(), ifRevision },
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
      const ifRevision = newestRevision(fresh.revision, cached?.knownRevision);
      const r = await apiRequest(
        `${base(deviceId)}/${integrationId}/secrets/${encodeURIComponent(secretName)}`,
        ChangeResponse,
        { method: 'PUT', body: { idempotencyKey: requestId, ifRevision, sealed } },
      );
      applyChange(client, deviceId, r);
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
