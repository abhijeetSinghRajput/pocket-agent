import { deviceAuthHeader, ManagedGoogleResult, type ManagedGoogleRequest } from '@pocket-agent/protocol';
import { NeedsAuthError } from './google-oauth.js';

export type GoogleBroker = (request: ManagedGoogleRequest) => Promise<ManagedGoogleResult>;

/** Uses only the paired server; neither a provider nor a token can choose the destination. */
export function createGoogleBroker(
  apiUrl: string,
  deviceId: string,
  secret: string,
  fetchFn = fetch,
): GoogleBroker {
  const url = new URL('/integrations/google/token', apiUrl);
  return async (request) => {
    if (url.protocol !== 'https:') throw new Error('Managed Google sign-in requires an HTTPS server');
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(35_000),
        headers: { authorization: deviceAuthHeader(deviceId, secret), 'content-type': 'application/json' },
        body: JSON.stringify(request),
      });
    } catch {
      throw new Error('Google connection server is unavailable. Try again.');
    }
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (!response.ok) {
      if (data?.error === 'needs_auth')
        throw new NeedsAuthError('Google authorization expired. Reconnect this account.');
      if (data?.error === 'missing_scope')
        throw new Error('Gmail access was not granted. Connect again and allow Gmail access.');
      // Never propagate a server response that might echo credentials.
      throw new Error('Google connection could not be completed. Try again or reconnect the account.');
    }
    const result = ManagedGoogleResult.safeParse(data);
    if (!result.success) throw new Error('Google connection server returned an invalid response');
    return result.data;
  };
}
