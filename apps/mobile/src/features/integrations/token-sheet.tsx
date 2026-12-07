import { checkCredentialFormat, integrationErrorMessage, type CredentialGuide } from '@pocket-agent/core';
import type { SealReadiness } from '@pocket-agent/core/seal-guard';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import * as WebBrowser from 'expo-web-browser';
import { ExternalLink } from 'lucide-react-native';
import { useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { Chip } from '@/features/integrations/parts';
import { radius, useTheme } from '@/lib/theme';
import { Button, Divider, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { Sheet, SheetScrollView } from '@/ui/sheet';

const KIND_TITLE: Record<CredentialGuide['kind'], string> = {
  personal_access_token: 'Personal access token',
  api_key: 'API key',
  bearer_token: 'Key or token',
  custom_header: 'Header value',
};

/** What the credential is, where to get it and which permissions (docs/mcp-integrations-m6-plan.md §2.2). */
function GuideBody({ guide }: { guide: CredentialGuide }) {
  const { c } = useTheme();
  return (
    <View style={{ gap: 12 }}>
      <View style={{ gap: 4 }}>
        <T variant="overline" tone="muted">
          {KIND_TITLE[guide.kind].toUpperCase()}
        </T>
        <T variant="small">{guide.what}</T>
        <T variant="small" tone="muted">
          {guide.why}
        </T>
      </View>
      <View style={{ backgroundColor: c.muted, borderRadius: radius.md, padding: 12, gap: 6 }}>
        <T variant="smallMedium">Where to get it</T>
        {guide.where.steps.map((step, n) => (
          <T key={n} variant="small">
            {`${n + 1}. ${step}`}
          </T>
        ))}
        {guide.where.url ? (
          <Button
            label={guide.where.label}
            icon={ExternalLink}
            variant="outline"
            size="sm"
            testID="guide-open-link"
            onPress={() => void WebBrowser.openBrowserAsync(guide.where.url)}
          />
        ) : null}
        {guide.source === 'server' && guide.providedBy && (
          <T variant="caption" tone="muted">
            {`This link comes from ${guide.providedBy}, not from Pocket Agent. Check that you trust it.`}
          </T>
        )}
      </View>
      {guide.permissions.length > 0 && (
        <View style={{ gap: 2 }}>
          <T variant="smallMedium">Permissions to give it</T>
          {guide.permissions.map((p, n) => (
            <View key={p.name}>
              {n > 0 && <Divider />}
              <View style={{ paddingVertical: 8, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <T variant="smallMedium">{p.name}</T>
                  <T variant="small" tone="muted">
                    {p.level}
                  </T>
                  {p.required && <Chip label="Needed" />}
                </View>
                <T variant="caption" tone="muted">
                  {p.why}
                </T>
              </View>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

/**
 * Set or replace a token (plan §3, §9.5; M6 §2.2). The value exists only in this sheet's input until it is
 * sealed on the phone to the PC's pinned key; it is cleared on send and on close, and never kept, logged,
 * cached or shown again. With a guide, the sheet explains the credential and checks its format first.
 */
export function TokenSheet({
  target,
  readiness,
  onClose,
  onVerify,
  onSend,
}: {
  target: { integration: IntegrationMirror; name: string; replace: boolean; guide?: CredentialGuide } | null;
  readiness: SealReadiness | null;
  onClose: () => void;
  onVerify: () => void;
  onSend: (name: string, value: string) => Promise<void>;
}) {
  const { height } = useWindowDimensions();
  const [value, setValue] = useState('');
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(target);
  if (target && target !== shown) setShown(target);
  const close = () => {
    setValue('');
    setTouched(false);
    setError(null);
    onClose();
  };
  const ready = readiness?.ok === true;
  const name = shown?.name ?? '';
  const guide = shown?.guide;
  const check = guide ? checkCredentialFormat(guide, value) : null;
  const formatProblem = check && !check.ok && touched && value.length > 0 ? check.message : null;
  return (
    <Sheet
      open={!!target}
      onClose={close}
      dismissable={!pending}
      title={
        shown
          ? `${shown.replace ? 'Replace' : 'Set'} ${guide ? KIND_TITLE[guide.kind].toLowerCase() : name} for ${shown.integration.name}`
          : ''
      }
      description="Encrypted on this phone so that only this PC can read it. It isn’t stored on the phone or the server."
    >
      <SheetScrollView style={{ maxHeight: height * 0.62 }} keyboardShouldPersistTaps="handled">
        <View style={{ gap: 12, paddingTop: 4, paddingBottom: 4 }}>
          {guide && <GuideBody guide={guide} />}
          {!ready ? (
            <>
              <Notice tone="warning">
                {readiness && !readiness.ok
                  ? integrationErrorMessage(readiness.reason === 'not_verified' ? 'no_pin' : readiness.reason)
                  : 'Checking this PC…'}
              </Notice>
              {readiness && !readiness.ok && readiness.reason !== 'self_test_failed' && (
                <Button label="Verify this PC" size="lg" full onPress={onVerify} />
              )}
            </>
          ) : (
            <>
              <Field
                label={
                  guide
                    ? `Paste the ${KIND_TITLE[guide.kind].toLowerCase()}`
                    : name === 'Authorization'
                      ? 'Token'
                      : name
                }
                value={value}
                onChangeText={(v) => {
                  setValue(v);
                  setTouched(true);
                }}
                error={formatProblem}
                placeholder={guide?.format?.example}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                textContentType="none"
                spellCheck={false}
                contextMenuHidden={false}
                maxLength={8192}
                testID="token-input"
              />
              {error && <Notice>{error}</Notice>}
              <Button
                label={pending ? 'Sending…' : 'Encrypt and send'}
                size="lg"
                full
                loading={pending}
                disabled={!value.trim() || (check !== null && !check.ok)}
                testID="token-send"
                onPress={async () => {
                  setPending(true);
                  setError(null);
                  try {
                    await onSend(name, check?.ok ? check.value : value.trim());
                    buzz(true);
                    close();
                  } catch (err) {
                    buzz(false);
                    setError((err as Error).message);
                  } finally {
                    setPending(false);
                  }
                }}
              />
            </>
          )}
        </View>
      </SheetScrollView>
      <View style={{ gap: 8, paddingTop: 12 }}>
        <Button label="Cancel" variant="outline" size="lg" full disabled={pending} onPress={close} />
        <T variant="caption" tone="muted" center>
          Pocket Agent never shows a token again after it’s set.
        </T>
      </View>
    </Sheet>
  );
}
