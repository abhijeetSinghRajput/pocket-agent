'use client';

import { installErrorText } from '@pocket-agent/core';
import { CommandResponse, type ProviderId } from '@pocket-agent/protocol';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ApiClientError, apiRequest } from '@/lib/api';
import { useLiveEvents, useLiveState } from '@/lib/live';

/**
 * As in the app (apps/mobile/src/features/agents/installs.ts): agents being installed on a PC from
 * here, followed until the PC says it is done. Outside the page, so it survives leaving it. A
 * failed one keeps its reason, shown on the agent's row until it is tried again.
 */
const running = new Map<string, string>(); // `${deviceId}:${provider}` → command id
const failed = new Map<string, string>(); // same key → what went wrong, in words
const listeners = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const keyOf = (deviceId: string, provider: ProviderId) => `${deviceId}:${provider}`;

const TERMINAL = new Set(['Completed', 'Failed', 'Expired', 'Cancelled']);
const POLL_MS = 2_500;

export function useInstalls() {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );

  const check = useCallback(async (key: string, commandId: string) => {
    if (commandId === 'pending') return;
    const c = await apiRequest(`/commands/${commandId}`, CommandResponse)
      .then((r) => r.command)
      .catch(() => null);
    if (!c || !TERMINAL.has(c.status) || running.get(key) !== commandId) return;
    running.delete(key);
    const provider = key.slice(key.indexOf(':') + 1) as ProviderId;
    if (c.status !== 'Completed')
      failed.set(key, installErrorText(provider, c.status === 'Expired' ? 'expired' : c.error));
    emit();
  }, []);

  useLiveEvents((e) => {
    if (e.eventType !== 'command.status.changed') return;
    for (const [key, id] of running) if (id === e.payload.commandId) void check(key, id);
  });
  const busy = running.size > 0;
  // Live command events say when an install moves on; polling only covers a dropped connection.
  const live = useLiveState() === 'live';
  useEffect(() => {
    if (!busy) return;
    // Back to live: one look catches a step missed while the connection was down.
    if (live) {
      const t = setTimeout(() => {
        for (const [key, id] of running) void check(key, id);
      }, 0);
      return () => clearTimeout(t);
    }
    const t = setInterval(() => {
      for (const [key, id] of running) void check(key, id);
    }, POLL_MS);
    return () => clearInterval(t);
  }, [busy, live, check]);

  const install = useCallback(
    async (deviceId: string, provider: ProviderId) => {
      const key = keyOf(deviceId, provider);
      if (running.has(key)) return;
      failed.delete(key);
      running.set(key, 'pending');
      emit();
      try {
        const { command } = await apiRequest(`/devices/${deviceId}/agents/install`, CommandResponse, {
          method: 'POST',
          body: { provider, idempotencyKey: crypto.randomUUID() },
        });
        running.set(key, command.id);
        emit();
        if (TERMINAL.has(command.status)) void check(key, command.id);
      } catch (err) {
        running.delete(key);
        failed.set(key, err instanceof ApiClientError ? err.message : installErrorText(provider, null));
        emit();
      }
    },
    [check],
  );

  return {
    install,
    isInstalling: (deviceId: string, provider: ProviderId) => running.has(keyOf(deviceId, provider)),
    error: (deviceId: string, provider: ProviderId) => failed.get(keyOf(deviceId, provider)),
  };
}
