import {
  authFailureMessage,
  connectorFor,
  deviceVerificationAllowed,
  formatUserCode,
  mcpHost,
  refusedBeforeSignIn,
  resolveCredentialGuide,
  sharedSignInFor,
  type CredentialGuide,
} from '@pocket-agent/core';
import { versionBelow, type IntegrationMirror } from '@pocket-agent/protocol';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import {
  Check,
  CircleCheck,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { Banner, Section } from '@/features/integrations/parts';
import type { DeviceStart } from '@/lib/integrations';
import { ease } from '@/lib/motion';
import { fonts, radius, useTheme } from '@/lib/theme';
import { Button, Press, T, buzz, tap } from '@/ui/core';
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
  /** This server is really a registry connector the owner can switch to, in place (Milestone 8.5). */
  switchTo?: { title: string; run: () => void };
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
  // No error while signing in, nor for the first check of a connection never signed in (that 401 is expected).
  const failure = busy === 'signin' || signIn?.pending || refusedBeforeSignIn(i) ? null : conn.failure;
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

        {conn.kind === 'oauth' && conn.signInUnavailable && !signIn?.signedIn && actions.switchTo && (
          <View style={{ gap: 8 }}>
            <T variant="small">
              {`This is ${actions.switchTo.title}. Switch to Pocket Agent’s ${actions.switchTo.title} connector to sign in with Google. Its name, tools and their settings stay as they are.`}
            </T>
            <Button
              label={`Switch to ${actions.switchTo.title}`}
              size="sm"
              loading={busy === 'convert'}
              disabled={disabled}
              testID="switch-connector"
              onPress={actions.switchTo.run}
            />
          </View>
        )}

        {conn.kind === 'oauth' && conn.signInUnavailable && !signIn?.signedIn && !actions.switchTo && (
          <View style={{ gap: 8 }}>
            <T variant="small">
              {conn.suggestedConnector
                ? conn.signInUnavailable
                : `${service} supports sign-in, but Pocket Agent can’t register with it yet.`}
            </T>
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

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const left = start ? remaining(start.expiresAt, now) : 0;
  const copy = async () => {
    if (!start || left === 0) return;
    tap();
    await Clipboard.setStringAsync(formatUserCode(start.userCode));
    setCopied(true);
  };
  const trusted = start ? deviceVerificationAllowed(connectorId, start.verificationUri) : false;
  const host = start ? mcpHost(start.verificationUri) : null;

  return (
    <Sheet
      open={!!start}
      onClose={onCancel}
      title={`Sign in to ${service}`}
      description={start && trusted ? `For ${pcName}` : undefined}
    >
      {start && !trusted ? (
        <View style={{ gap: 12, paddingBottom: 8 }}>
          <Notice>
            The sign-in page is on an unexpected address, so Pocket Agent won’t show the code or open it.
            Nothing was sent.
          </Notice>
          <Button label="Close" variant="outline" size="lg" full onPress={onCancel} />
        </View>
      ) : start ? (
        <View style={{ gap: 16, paddingBottom: 8 }}>
          <View style={{ alignItems: 'center', gap: 6 }}>
            <T variant="small" tone="muted" center>
              Enter this code at{' '}
              <T variant="smallMedium" testID="device-host">
                {host}
              </T>
            </T>
            <Press
              accessibilityRole="button"
              accessibilityLabel={`Code ${formatUserCode(start.userCode).split('').join(' ')}. Tap to copy`}
              disabled={left === 0}
              onPress={() => void copy()}
              scale={0.98}
              testID="device-code"
              style={{ alignItems: 'center', gap: 10, paddingVertical: 8 }}
            >
              <CodeTiles code={formatUserCode(start.userCode)} faded={left === 0} />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 20 }}>
                {copied ? (
                  <Check size={14} color={c.success} strokeWidth={2.6} />
                ) : (
                  <Copy size={14} color={c.mutedForeground} strokeWidth={2.2} />
                )}
                <T variant="caption" tone={copied ? 'success' : 'muted'}>
                  {copied ? 'Copied' : 'Tap to copy'}
                </T>
              </View>
            </Press>
          </View>
          {left > 0 ? (
            <>
              <Button
                label={`Copy & open ${host}`}
                icon={ExternalLink}
                size="lg"
                full
                testID="device-open"
                style={{ borderRadius: radius.full }}
                onPress={async () => {
                  await copy();
                  void WebBrowser.openBrowserAsync(start.verificationUri);
                }}
              />
              <View
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}
                accessibilityLiveRegion="polite"
              >
                <PulseDot />
                <T variant="caption" tone="muted">
                  {`Waiting for you to approve · ${mmss(left)}`}
                </T>
              </View>
            </>
          ) : (
            <>
              <Notice tone="warning">This code expired.</Notice>
              <Button
                label="Get a new code"
                size="lg"
                full
                style={{ borderRadius: radius.full }}
                onPress={onNewCode}
              />
            </>
          )}
          <View
            style={{
              flexDirection: 'row',
              gap: 10,
              padding: 12,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: c.border,
            }}
          >
            <ShieldCheck size={16} color={c.mutedForeground} strokeWidth={2.2} style={{ marginTop: 1 }} />
            <T variant="caption" tone="muted" style={{ flex: 1 }}>
              {`Only enter it on ${host}. Pocket Agent never asks for this code by email, chat or phone. Didn’t start this? Tap Cancel.`}
            </T>
          </View>
          <Button label="Cancel" variant="ghost" size="lg" full onPress={onCancel} />
        </View>
      ) : null}
    </Sheet>
  );
}

/** The code as one tile per character (the dash stays a plain dash), like a one-time-code field. */
function CodeTiles({ code, faded }: { code: string; faded: boolean }) {
  const { c } = useTheme();
  // Long codes wouldn't fit as tiles on a phone: show them as plain text.
  if (code.replace(/[-\s]/g, '').length > 9) {
    return (
      <T variant="mono" selectable style={{ fontSize: 28, letterSpacing: 3, opacity: faded ? 0.35 : 1 }}>
        {code}
      </T>
    );
  }
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, opacity: faded ? 0.35 : 1 }}>
      {code.split('').map((ch, n) =>
        ch === '-' || ch === ' ' ? (
          <View
            key={n}
            style={{ width: 10, height: 3, borderRadius: 2, backgroundColor: c.mutedForeground }}
          />
        ) : (
          <View
            key={n}
            style={{
              width: 32,
              height: 44,
              borderRadius: radius.md,
              backgroundColor: c.muted,
              borderWidth: 1,
              borderColor: c.border,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <T style={{ fontFamily: fonts.monoMedium, fontSize: 22, color: c.foreground }}>{ch}</T>
          </View>
        ),
      )}
    </View>
  );
}

/** Breathes while the phone waits for the approval. */
function PulseDot() {
  const { c } = useTheme();
  const o = useSharedValue(1);
  useEffect(() => {
    o.set(withRepeat(withTiming(0.3, { duration: 800, easing: ease.move }), -1, true));
  }, [o]);
  const style = useAnimatedStyle(() => ({ opacity: o.value }));
  return (
    <Animated.View style={[{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.primary }, style]} />
  );
}
