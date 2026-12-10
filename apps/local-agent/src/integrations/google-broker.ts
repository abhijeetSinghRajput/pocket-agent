import { deviceAuthHeader, ManagedGoogleResult, type ManagedOAuthRequest } from '@pocket-agent/protocol';
import { NeedsAuthError } from './google-oauth.js';

/** Every managed Google request (M8: it may name its connector; servers before M8.4 ignore that). */
export type GoogleBroker = (request: ManagedOAuthRequest) => Promise<ManagedGoogleResult>;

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
        throw new Error('Google did not grant the access this connection needs. Connect again and allow it.');
      if (data?.error === 'scope_not_allowed')
        throw new Error('Google granted more access than this connection allows. Connect again.');
      // Never propagate a server response that might echo credentials.
      throw new Error('Google connection could not be completed. Try again or reconnect the account.');
    }
    const result = ManagedGoogleResult.safeParse(data);
    if (!result.success) throw new Error('Google connection server returned an invalid response');
    return result.data;
  };
}
