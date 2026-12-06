import {
  authFailureMessage,
  connectorFor,
  deviceVerificationAllowed,
  formatUserCode,
  mcpHost,
  resolveCredentialGuide,
  sharedSignInFor,
  type CredentialGuide,
} from '@pocket-agent/core';
import { versionBelow, type IntegrationMirror } from '@pocket-agent/protocol';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { CircleCheck, Copy, ExternalLink, KeyRound, RefreshCw, ShieldAlert } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Banner, Section } from '@/features/integrations/parts';
import type { DeviceStart } from '@/lib/integrations';
import { radius, useTheme } from '@/lib/theme';
import { Button, T, buzz, tap } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Sheet } from '@/ui/sheet';

/**
 * One setup card for any connector (docs/mcp-integrations-m6-plan.md §2.4–2.6): what the PC found out
 * (none / sign-in / manual / unknown), the one next step, and plain-language recovery. Never shows a raw
 * server message.
 */

export const M6_VERSION = '3.2.0';

export interface SetupActions {
  probe: () => void;
  signIn: () => void;
  signOut: () => void;
  /** Opens the credential sheet with a guide. */
  credential: (guide: CredentialGuide) => void;
}

export function ConnectionSetupCard({
  integration: i,
  agentVersion,
  busy,
  disabled,
  actions,
}: {
  integration: IntegrationMirror;
  agentVersion: string | undefined;
  busy: string | null;
  disabled: boolean;
  actions: SetupActions;
}) {
  const { c } = useTheme();
  if (i.transport === 'stdio' || i.auth === 'google') return null;
  const conn = i.connection;
  const connector = connectorFor({ template: i.template, url: i.url });
  const service = connector?.name ?? i.name;
  const guide = resolveCredentialGuide({
    template: i.template,
    url: i.url,
    serverDocs: conn?.serverDocs ?? null,
  });
  const v2 = agentVersion !== undefined && !versionBelow(agentVersion, M6_VERSION);
  const tokenSet = i.secrets.some((s) => s.set);

  if (!conn) {
    if (!v2) return null; // older PC: the M5 token row below still works
    return (
      <Section title="CONNECTION">
        <T variant="small" tone="muted">
          Pocket Agent hasn’t checked how {service} signs in yet.
        </T>
        <Button
          label="Check how it connects"
          icon={RefreshCw}
          variant="outline"
          style={{ marginTop: 10 }}
          loading={busy === 'probe'}
          disabled={disabled}
          testID="connection-probe"
          onPress={actions.probe}
        />
      </Section>
    );
  }

  const signIn = conn.signIn;
  const shared = sharedSignInFor(connector?.id);
  const failure = conn.failure;
  const recovery = failure
    ? authFailureMessage(failure.kind, service, {
        signIn: Boolean(signIn?.signedIn) || (conn.kind === 'oauth' && !tokenSet),
        scopes: failure.scopes,
      })
    : null;

  return (
    <Section title="CONNECTION">
      <View style={{ gap: 10 }}>
        {recovery && (
          <Banner tone="danger">
            <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
              <ShieldAlert size={18} color={c.destructive} />
              <T variant="small" style={{ flex: 1, color: c.destructive }} testID="connection-recovery">
                {recovery.title}
              </T>
            </View>
            {recovery.action === 'sign_in' && signIn && !signIn.pending && (
              <Button
                label={`Sign in to ${service} again`}
                size="sm"
                disabled={disabled}
                onPress={actions.signIn}
              />
            )}
            {recovery.action === 'replace' && (
              <Button
                label="Paste a new key"
                size="sm"
                disabled={disabled}
                onPress={() => actions.credential(guide)}
              />
            )}
            {recovery.action === 'docs' && connector?.website && (
              <Button
                label={`Open ${service}`}
                icon={ExternalLink}
                variant="outline"
                size="sm"
                onPress={() => void WebBrowser.openBrowserAsync(connector.website)}
              />
            )}
          </Banner>
        )}

        {conn.kind === 'none' && (
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            <CircleCheck size={18} color={c.success} />
            <T variant="small">No sign-in needed: Pocket Agent connects to {service} directly.</T>
          </View>
        )}

        {conn.kind === 'oauth' && signIn?.signedIn && (
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
              <CircleCheck size={18} color={c.success} />
              <T variant="bodyMedium" testID="connection-account" style={{ flex: 1 }}>
                {signIn.account ? `Signed in as ${signIn.account}` : `Signed in to ${service}`}
              </T>
            </View>
            <T variant="caption" tone="muted">
              {`Signed in at ${signIn.host}. The sign-in is stored on this PC only.`}
            </T>
            <Button
              label="Sign out"
              variant="outline"
              size="sm"
              disabled={disabled}
              onPress={actions.signOut}
            />
          </View>
        )}

        {conn.kind === 'oauth' && signIn && !signIn.signedIn && !conn.signInUnavailable && (
          <View style={{ gap: 8 }}>
            <T variant="small">
              {signIn.pending
                ? `Waiting for you to approve Pocket Agent on ${signIn.host}.`
                : `${service} supports sign-in. You’ll sign in on ${signIn.host}, in your browser.`}
            </T>
            {shared?.scopeNote && !signIn.pending && (
              <T variant="caption" tone="muted">
                {shared.scopeNote}
              </T>
            )}
            <Button
              label={signIn.pending ? 'Get a new code' : `Sign in with ${service}`}
              size="lg"
              full
              loading={busy === 'signin'}
              disabled={disabled}
              testID="connection-sign-in"
              onPress={actions.signIn}
            />
            {shared?.limitedAlternative && (
              <Button
                label={shared.limitedAlternative}
                icon={KeyRound}
                variant="ghost"
                size="sm"
                disabled={disabled}
                testID="connection-limited"
                onPress={() => actions.credential(guide)}
              />
            )}
          </View>
        )}

        {conn.kind === 'oauth' && conn.signInUnavailable && !signIn?.signedIn && (
          <View style={{ gap: 8 }}>
            <T variant="small">{`${service} supports sign-in, but Pocket Agent can’t register with it yet.`}</T>
            <Button
              label="Use a key or token instead"
              icon={KeyRound}
              variant="outline"
              size="sm"
              disabled={disabled}
              onPress={() => actions.credential(guide)}
            />
          </View>
        )}

        {conn.kind === 'manual' && (
          <View style={{ gap: 8 }}>
            <T variant="small">
              {tokenSet
                ? `A key is set for ${service}.`
                : `${service} needs sign-in details it didn’t describe. Add the key or token its service gives you, or set it up on the PC.`}
            </T>
            <Button
              label={
                tokenSet
                  ? 'Replace the key'
                  : guide.source === 'registry'
                    ? 'Set up the key'
                    : 'Add a key or token'
              }
              icon={KeyRound}
              variant="outline"
              size="sm"
              disabled={disabled}
              testID="connection-credential"
              onPress={() => actions.credential(guide)}
            />
          </View>
        )}

        {conn.kind === 'unknown' && (
          <View style={{ gap: 8 }}>
            <T variant="small">{`Pocket Agent couldn’t check how ${service} signs in. It may be down or not an MCP server.`}</T>
            <Button
              label="Check again"
              icon={RefreshCw}
              variant="outline"
              size="sm"
              loading={busy === 'probe'}
              disabled={disabled}
              onPress={actions.probe}
            />
          </View>
        )}
      </View>
    </Section>
  );
}

const remaining = (iso: string, now: number) => Math.max(0, Math.floor((Date.parse(iso) - now) / 1000));
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/**
 * Device sign-in (plan §2.6.1): the code, where to enter it (a verified host only), anti-phishing text, the
 * PC's name, a countdown, and a new code when it expires. Closes itself once the PC reports signed in.
 */
export function DeviceSignInSheet({
  start,
  service,
  connectorId,
  pcName,
  signedIn,
  onCancel,
  onNewCode,
  onClose,
}: {
  start: DeviceStart | null;
  service: string;
  connectorId: string;
  pcName: string;
  signedIn: boolean;
  onCancel: () => void;
  onNewCode: () => void;
  onClose: () => void;
}) {
  const { c } = useTheme();
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!start) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [start]);
  useEffect(() => {
    if (start && signedIn) {
      buzz(true);
      onClose();
    }
  }, [start, signedIn, onClose]);

  const left = start ? remaining(start.expiresAt, now) : 0;
  const trusted = start ? deviceVerificationAllowed(connectorId, start.verificationUri) : false;
  const host = start ? mcpHost(start.verificationUri) : null;

  return (
    <Sheet open={!!start} onClose={onCancel} title={`Sign in to ${service}`}>
      {start && !trusted ? (
        <View style={{ gap: 12, paddingBottom: 8 }}>
          <Notice>
            The sign-in page is on an unexpected address, so Pocket Agent won’t show the code or open it.
            Nothing was sent.
          </Notice>
          <Button label="Close" variant="outline" size="lg" full onPress={onCancel} />
        </View>
      ) : start ? (
        <View style={{ gap: 14, paddingBottom: 8 }}>
          <T variant="small" tone="muted">
            {`Signing in for ${pcName}`}
          </T>
          <View style={{ alignItems: 'center', gap: 4 }}>
            <T variant="small">Enter this code at</T>
            <T variant="title" testID="device-host">
              {host}
            </T>
          </View>
          <View
            style={{
              backgroundColor: c.muted,
              borderRadius: radius.lg,
              paddingVertical: 16,
              alignItems: 'center',
              gap: 10,
            }}
          >
            <T
              variant="mono"
              selectable
              style={{ fontSize: 34, letterSpacing: 4, opacity: left > 0 ? 1 : 0.35 }}
              testID="device-code"
              accessibilityLabel={`Code ${formatUserCode(start.userCode).split('').join(' ')}`}
            >
              {formatUserCode(start.userCode)}
            </T>
            <Button
              label={copied ? 'Copied' : 'Copy code'}
              icon={Copy}
              variant="outline"
              size="sm"
              disabled={left === 0}
              onPress={async () => {
                tap();
                await Clipboard.setStringAsync(formatUserCode(start.userCode));
                setCopied(true);
              }}
            />
          </View>
          {left > 0 ? (
            <>
              <Button
                label={`Open ${host}`}
                icon={ExternalLink}
                size="lg"
                full
                testID="device-open"
                onPress={() => void WebBrowser.openBrowserAsync(start.verificationUri)}
              />
              <T variant="caption" tone="muted" center>
                {`Code expires in ${mmss(left)}. Waiting for you to approve…`}
              </T>
            </>
          ) : (
            <>
              <Notice tone="warning">This code expired.</Notice>
              <Button label="Get a new code" size="lg" full onPress={onNewCode} />
            </>
          )}
          <View style={{ backgroundColor: c.muted, borderRadius: radius.md, padding: 12 }}>
            <T variant="caption">
              {`Only enter this code on ${host}, in the page that opens from here. Pocket Agent never asks for it by email, chat or phone. If you didn’t start this sign-in, tap Cancel.`}
            </T>
          </View>
          <Button label="Cancel" variant="outline" size="lg" full onPress={onCancel} />
        </View>
      ) : null}
    </Sheet>
  );
}
