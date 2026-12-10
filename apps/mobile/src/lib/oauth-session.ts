import { handleFromReturn, isLaunchUrl, oauthReturnUrl } from '@pocket-agent/core';
import { toBase64Url } from '@pocket-agent/core/sealed-secret';
import type { SignInStartResponse } from '@pocket-agent/protocol';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { API_URL, ApiClientError } from '@/lib/api';
import { secureRandom } from '@/lib/crypto';

/**
 * Every browser sign-in from the phone (Milestone 8.5): managed Google, the PC's own Google client, and any MCP
 * server's OAuth. Bound completion (M8.1 addendum v3): the app makes a secret, sends only its SHA-256 when starting,
 * opens the one-time launch link the server returns, and finishes the sign-in with the handle the consent page
 * hands back to this app, plus the secret. The server checks all of it (C2, K1–K4); the app checks the links.
 *
 * The secret lives in memory only, for this one sign-in (owner decision D10): if Android closes the app while the
 * browser is open, the sign-in can't be finished and is simply started again.
 */

const scheme = (() => {
  const s = Constants.expoConfig?.scheme;
  return (Array.isArray(s) ? s[0] : s) ?? 'pocketagent';
})();
export const RETURN_URL = oauthReturnUrl(scheme);

/** How long to wait for the return link through the app's router after the browser closed without one. */
const LATE_RETURN_MS = 2000;

interface Pending {
  settle: (handle: string | null) => void;
}
let pending: Pending | null = null;
/** Handles this app run already received (the same return link can arrive twice on Android). */
const received = new Set<string>();

/**
 * The consent page's return link reached the app (the browser session or, on some Android browsers, the router).
 * The first delivery of a sign-in in progress wins; `stale`: nothing is waiting for it (e.g. the app was restarted).
 */
export function offerReturnUrl(url: string): 'claimed' | 'stale' | 'ignored' {
  const handle = handleFromReturn(url, scheme);
  if (!handle) return 'ignored';
  if (received.has(handle)) return 'claimed';
  if (!pending) return 'stale';
  pending.settle(handle);
  return 'claimed';
}

export type BrowserSignInResult<T> =
  /** Finished: the server's answer to the completion. */
  | { kind: 'done'; result: T }
  /** The owner closed the browser or cancelled on the consent page: nothing changed. */
  | { kind: 'cancelled' }
  /** An older server answered with the provider's page: opened as before; the PC finishes it. */
  | { kind: 'legacy' };

export async function browserSignIn<T>(opts: {
  /** Starts the sign-in on the server with the secret's hash. */
  start: (completionHash: string) => Promise<SignInStartResponse>;
  /** Hosts an older server's provider page may be on (e.g. accounts.google.com); null: any https page. */
  legacyHosts?: readonly string[] | null;
  complete: (handle: string, completionSecret: string) => Promise<T>;
}): Promise<BrowserSignInResult<T>> {
  if (pending) throw new ApiClientError(409, 'signin_in_progress', '');
  const secret = toBase64Url(secureRandom(32));
  const hash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, secret, {
    encoding: Crypto.CryptoEncoding.HEX,
  });
  const started = await opts.start(hash);

  if (!started.launchUrl) {
    // A server from before bound completion (it ignores the hash): its provider page, checked as before.
    const url = started.authUrl ? new URL(started.authUrl) : null;
    if (!url || url.protocol !== 'https:' || (opts.legacyHosts && !opts.legacyHosts.includes(url.host)))
      throw new ApiClientError(200, 'bad_response', '');
    await WebBrowser.openBrowserAsync(url.toString(), { showTitle: true });
    return { kind: 'legacy' };
  }
  if (!isLaunchUrl(started.launchUrl, API_URL)) throw new ApiClientError(200, 'bad_response', '');

  const handle = await new Promise<string | null>((resolve) => {
    let done = false;
    const settle = (h: string | null) => {
      if (done) return;
      done = true;
      if (h) received.add(h);
      resolve(h);
    };
    pending = { settle };
    WebBrowser.openAuthSessionAsync(started.launchUrl!, RETURN_URL, { showTitle: true }).then(
      (res) => {
        if (res.type === 'success') return settle(handleFromReturn(res.url, scheme));
        // Closed without a return link: it may still be arriving through the router (offerReturnUrl).
        setTimeout(() => settle(null), LATE_RETURN_MS);
      },
      () => settle(null),
    );
  }).finally(() => {
    pending = null;
  });
  if (!handle) return { kind: 'cancelled' };
  return { kind: 'done', result: await opts.complete(handle, secret) };
}
