import {
  capabilitiesFor,
  googleSignInMode,
  integrationErrorMessage,
  integrationStatus,
  isPendingSetup,
  mcpHost,
  neverConnected,
  providerOf,
  setupExpired,
} from '@pocket-agent/core';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { useCallback } from 'react';
import {
  beginConnectIntent,
  clearConnectIntent,
  updateConnectIntent,
  type ConnectIntent,
  type ConnectTarget,
} from '@/lib/connect-intents';
import {
  fetchIntegrations,
  friendly,
  useIntegrationActions,
  useIntegrations,
  type AddTemplate,
} from '@/lib/integrations';
import { browserSignIn, type BrowserSignInResult } from '@/lib/oauth-session';

/**
 * The PC's connection for a target: a usable one first, else one waiting for its (first) sign-in, else one that
 * needs signing in again (reconnected rather than added twice). Unfinished "add account" setups are left to their
 * own screen.
 */
export function connectionFor(
  target: ConnectTarget,
  integrations: readonly IntegrationMirror[] | undefined,
): IntegrationMirror | undefined {
  const host = target.kind === 'listing' ? mcpHost(target.url) : null;
  const matches = (integrations ?? []).filter(
    (i) =>
      !isPendingSetup(i) &&
      !setupExpired(i) &&
      (target.kind === 'template' ? i.template === target.template : !!host && mcpHost(i.url) === host),
  );
  return (
    matches.find((i) => signedInNow(i)) ??
    matches.find((i) => neverConnected(i)) ??
    matches.find((i) => i.enabled)
  );
}

/**
 * Signed in and usable as far as the PC has said: Google or the server's own sign-in done (and not asking again),
 * or, for a connection without a sign-in, reported connected. A new account still finishing its setup is not.
 */
export function signedInNow(i: IntegrationMirror): boolean {
  if (isPendingSetup(i) || !i.enabled || i.status.state === 'needs_auth') return false;
  if (i.auth === 'google') return !!i.google?.signedIn;
  const signIn = i.connection?.kind === 'oauth' ? i.connection.signIn : undefined;
  if (signIn) return signIn.signedIn;
  return integrationStatus(i).tone === 'success';
}

export type ConnectRequest = Pick<ConnectIntent, 'key' | 'chatId' | 'target' | 'focusKey'> & {
  /** A listed server's name (what it is added as). */
  title: string;
  /** Called before the connector's own screen opens (a drawer, a Modal, must make way for it). */
  onLeave?: () => void;
  /** Sign in again on this existing connection (one that needs it): nothing new is added. */
  reuse?: string;
  /** Always a new connection ("Connect another account"), never one already on the PC. */
  fresh?: boolean;
};

/** The PC refused the sign-in because that account is already connected there (as another connection). */
function isDuplicate(err: unknown, mirror: IntegrationMirror | undefined): boolean {
  const code = typeof err === 'object' && err ? (err as { code?: unknown }).code : undefined;
  return (
    code === 'duplicate_account' ||
    (err instanceof Error && err.message === integrationErrorMessage('duplicate_account')) ||
    mirror?.accountError === 'duplicate_account'
  );
}

/** A verified email, lowercased (Google addresses compare without case). */
const verifiedEmail = (i: IntegrationMirror | undefined) =>
  i?.identity?.verified && i.identity.kind === 'email' && i.identity.email
    ? i.identity.email.toLowerCase()
    : null;

/**
 * Connecting from a chat, on the chat's PC, with the same calls as the connector screens: added (or the one already
 * there reused), then its sign-in in a browser tab over the chat, so nothing navigates and the chat stays as it was.
 * What a tab can't do (a key to paste, a device code, a developer's own Google client, a new account's setup) opens
 * that connector's own screen, which comes straight back to the chat once connected. The record in
 * `connect-intents` says how far it got, even across an app restart.
 */
export function useConnect(deviceId: string) {
  const router = useRouter();
  const actions = useIntegrationActions(deviceId);
  const integrations = useIntegrations(deviceId);
  const view = integrations.state.data;

  const connect = useCallback(
    async (req: ConnectRequest) => {
      const { key, target } = req;
      beginConnectIntent({ key, chatId: req.chatId, deviceId, target, focusKey: req.focusKey });
      let added: IntegrationMirror | null = null;
      try {
        const current = view ?? (await fetchIntegrations(deviceId));
        let i = req.reuse
          ? current.integrations.find((x) => x.id === req.reuse)
          : req.fresh
            ? undefined
            : connectionFor(target, current.integrations);
        if (req.reuse && !i) throw new Error('That connection is no longer on this PC.');
        if (i && signedInNow(i)) {
          updateConnectIntent(key, { stage: 'connected', integrationId: i.id });
          return;
        }
        if (!i) {
          added =
            (await friendly(() =>
              target.kind === 'template'
                ? actions.add(target.template as AddTemplate)
                : actions.addRemote({ name: req.title, url: target.url, listing: target.id }),
            )) ?? null;
          i = added ?? undefined;
        }
        if (!i) throw new Error('Your PC didn’t add it. Try again.');
        const id = i.id;
        updateConnectIntent(key, { integrationId: id });

        let result: BrowserSignInResult<unknown> | null = null;
        if (i.auth === 'google') {
          const mode = googleSignInMode({
            saved: i.google?.mode ?? null,
            managedAvailable: current.managedGoogle,
            defaultMode: capabilitiesFor(providerOf(i)).authentication?.defaultMode,
          });
          if (mode === 'managed')
            result = await browserSignIn({
              start: (hash) => actions.googleStart(id, 'managed', hash),
              legacyHosts: ['accounts.google.com'],
              complete: (handle, secret) => actions.completeSignIn(handle, secret),
            });
        } else {
          const c = i.connection;
          if (
            c?.kind === 'oauth' &&
            c.signIn &&
            !c.signIn.signedIn &&
            !c.signInUnavailable &&
            c.signIn.method !== 'device'
          )
            result = await browserSignIn({
              start: (hash) => actions.oauthStart(id, hash),
              complete: (handle, secret) => actions.completeSignIn(handle, secret),
            });
        }

        if (!result) {
          // Its own screen asks for what a browser tab can't; it comes back here once connected.
          updateConnectIntent(key, { stage: 'finishing' });
          req.onLeave?.();
          router.push({
            pathname: '/devices/[id]/integrations/[iid]',
            params: { id: deviceId, iid: id, connect: '1', back: '1' },
          });
          return;
        }
        if (result.kind === 'cancelled') {
          // Nothing half-made is left behind: one added just now that never signed in goes again. A provider's
          // refusal (Supabase's oauth_failed, phone test 2026-12-15) comes back as no sign-in, like a cancel.
          if (added) await failedRemoved(added);
          clearConnectIntent(key);
          return;
        }
        // The PC may refuse the account a moment after the sign-in (it checks who signed in): look once.
        if (result.kind === 'done' && added) {
          const after = (await fetchIntegrations(deviceId)).integrations.find((x) => x.id === id);
          if (isDuplicate(null, after))
            throw Object.assign(new Error('duplicate'), { code: 'duplicate_account' });
        }
        // An older server's page: the PC finishes it, and the card follows the connection when it does.
        updateConnectIntent(key, { stage: result.kind === 'done' ? 'connected' : 'finishing' });
        void integrations.refresh();
      } catch (err) {
        if (added && isDuplicate(err, undefined)) {
          await duplicateRefused(key, added);
          return;
        }
        let message = (err as Error).message;
        try {
          await friendly(() => Promise.reject(err));
        } catch (shown) {
          message = (shown as Error).message;
        }
        if (added) await failedRemoved(added);
        updateConnectIntent(key, { stage: 'failed', error: message });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [actions, deviceId, integrations, router, view],
  );

  /**
   * The sign-in failed or was cancelled: the connection THIS attempt added goes again if it is still not signed in (as the PC says
   * now), so a retry starts clean and no half-made connection is left in MCP. Never any other connection; when the
   * PC can't be asked, it is left as it is.
   */
  async function failedRemoved(added: IntegrationMirror) {
    const fresh = await fetchIntegrations(deviceId).catch(() => null);
    const now = fresh?.integrations.find((x) => x.id === added.id);
    // Never worked: not signed in, no tools listed, never reached (a remote server's sign-in may only be known
    // after it was added, so the answer at add time isn't enough).
    if (!now || isPendingSetup(now) || signedInNow(now) || now.tools.length > 0 || now.lastOkAt) return;
    await friendly(() => actions.remove(added.id)).catch((err) =>
      console.warn(`connect: couldn't remove the connection added for a failed sign-in (${added.id})`, err),
    );
  }

  /**
   * The account signed in is already on this PC as another connection. The connection THIS attempt added is
   * removed (never any other); if that fails, it is said so. "Turn on" is offered only when the account's verified
   * email matches exactly one turned-off connection of the same kind; otherwise a plain duplicate message.
   */
  async function duplicateRefused(key: string, added: IntegrationMirror) {
    const fresh = await fetchIntegrations(deviceId).catch(() => null);
    const tried = fresh?.integrations.find((x) => x.id === added.id);
    const email = verifiedEmail(tried);
    const matches = email
      ? (fresh?.integrations ?? []).filter(
          (x) =>
            x.id !== added.id && x.template === added.template && !x.enabled && verifiedEmail(x) === email,
        )
      : [];
    let cleanup: string | null = null;
    try {
      await friendly(() => actions.remove(added.id));
    } catch (err) {
      cleanup = (err as Error).message;
      console.warn(
        `connect: couldn't remove the connection added for a duplicate sign-in (${added.id})`,
        err,
      );
    }
    const match = matches.length === 1 ? matches[0]! : null;
    updateConnectIntent(key, {
      stage: 'failed',
      error:
        (match
          ? `${email} is already on this PC, turned off.`
          : 'This account is already connected on this PC. If it is turned off, turn it on; or connect a different account.') +
        (cleanup
          ? ` The new connection made for this sign-in couldn’t be removed (${cleanup}); remove it in MCP.`
          : ''),
      ...(match ? { turnOn: match.id } : {}),
    });
  }

  return { connect, view, refresh: integrations.refresh };
}
