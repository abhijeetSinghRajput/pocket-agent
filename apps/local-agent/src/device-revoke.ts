import { deviceAuthHeader } from '@pocket-agent/protocol';

/** The API endpoint a PC uses to remove itself from its owner's account (uninstall --revoke). */
export const SELF_REVOKE_PATH = '/agent/revoke';

export type SelfRevokeResult =
  | { ok: true; alreadyRevoked: boolean }
  | { ok: false; reason: 'unreachable' | 'refused'; detail: string };

/**
 * Removes this PC from its owner's account, with the PC's own credentials: exactly what "Remove" in
 * the app does. Only ever called after the person at the PC asked for it (uninstall --revoke, or a
 * confirmed prompt): a device is never revoked silently. Never throws.
 */
export async function revokeThisDevice(opts: {
  apiUrl: string;
  deviceId: string;
  secret: string;
  fetchFn?: typeof fetch;
}): Promise<SelfRevokeResult> {
  let res: Response;
  try {
    res = await (opts.fetchFn ?? fetch)(new URL(SELF_REVOKE_PATH, opts.apiUrl), {
      method: 'POST',
      headers: { authorization: deviceAuthHeader(opts.deviceId, opts.secret) },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { ok: false, reason: 'unreachable', detail: (e as Error).message };
  }
  if (res.status === 204) return { ok: true, alreadyRevoked: false };
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  // Revoked already (in the app, or by an earlier try whose answer was lost): the goal is reached.
  if (res.status === 401 && body?.error === 'device_revoked') return { ok: true, alreadyRevoked: true };
  return { ok: false, reason: 'refused', detail: `HTTP ${res.status}${typeof body?.error === 'string' ? ` ${body.error}` : ''}` };
}

/**
 * Whether uninstall also revokes the device. `--revoke` says yes without asking; otherwise the
 * person is asked (default No) when someone can answer. `--yes` alone never revokes.
 */
export async function decideRevoke(opts: {
  revoke?: boolean;
  yes?: boolean;
  interactive: boolean;
  ask: (question: string, def: boolean) => Promise<boolean>;
}): Promise<boolean> {
  if (opts.revoke) return true;
  if (opts.yes || !opts.interactive) return false;
  return opts.ask(
    'Also remove this PC from your Pocket Agent account? It then has to be paired again to be used.',
    false,
  );
}
