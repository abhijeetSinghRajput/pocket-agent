import { agentProduct, installErrorText, signInCommand } from '@pocket-agent/core';
import { CommandResponse, type ProviderId } from '@pocket-agent/protocol';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { newId } from '@/features/chat/upload';
import { ApiClientError, apiRequest } from '@/lib/api';
import { useLiveEvents, useLiveState } from '@/lib/live';
import { buzz, thud } from '@/ui/core';
import { useToast } from '@/ui/toast';

/**
 * Agents being installed on a PC from here: the command for each, followed until the PC says it
 * is done. Kept outside the screen, so leaving the Agents tab and coming back still shows it.
 */
const running = new Map<string, string>(); // `${deviceId}:${provider}` → command id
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

/** Install from the app: start one, and whether one is running for an agent on a PC. */
export function useInstalls() {
  useSyncExternalStore(subscribe, () => version);
  const toast = useToast();

  /** Asks the PC once whether a command finished, and tells how it went when it did. */
  const check = useCallback(
    async (key: string, commandId: string) => {
      if (commandId === 'pending') return;
      const { command: c } = await apiRequest(`/commands/${commandId}`, CommandResponse).catch(() => ({
        command: null,
      }));
      if (!c || !TERMINAL.has(c.status) || running.get(key) !== commandId) return;
      running.delete(key);
      emit();
      const provider = key.slice(key.indexOf(':') + 1) as ProviderId;
      const name = agentProduct(provider);
      buzz(c.status === 'Completed');
      toast(
        c.status === 'Completed'
          ? {
              key,
              title: `${name} installed`,
              body: `Sign in on the PC to chat with it: ${signInCommand(provider)}`,
              tone: 'success',
            }
          : {
              key,
              title: `${name} not installed`,
              body: installErrorText(provider, c.status === 'Expired' ? 'expired' : c.error),
              tone: 'warning',
            },
      );
    },
    [toast],
  );

  // Followed while it runs: the PC's word arrives live, and a slow poll catches a missed one.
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
      thud();
      // Shown at once; taken back if the server says no.
      running.set(key, 'pending');
      emit();
      try {
        const { command } = await apiRequest(`/devices/${deviceId}/agents/install`, CommandResponse, {
          method: 'POST',
          body: { provider, idempotencyKey: newId() },
        });
        running.set(key, command.id);
        emit();
        if (TERMINAL.has(command.status)) void check(key, command.id);
      } catch (err) {
        running.delete(key);
        emit();
        buzz(false);
        toast({
          key,
          title: `${agentProduct(provider)} not installed`,
          body: err instanceof ApiClientError ? err.message : installErrorText(provider, null),
          tone: 'warning',
        });
      }
    },
    [check, toast],
  );

  // Re-read on every render (the store above re-renders on each change).
  const isInstalling = (deviceId: string, provider: ProviderId) => running.has(keyOf(deviceId, provider));

  return { install, isInstalling };
}
