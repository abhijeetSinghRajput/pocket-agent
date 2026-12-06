import { integrationErrorMessage } from '@pocket-agent/core';
import type { SealReadiness } from '@pocket-agent/core/seal-guard';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useState } from 'react';
import { View } from 'react-native';
import { Button, T, buzz } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { Sheet } from '@/ui/sheet';

/**
 * Set or replace a token (plan §3, §9.5). The value exists only in this sheet's input until it is
 * sealed on the phone to the PC's pinned key; it is cleared on send and on close, and never kept,
 * logged, cached or shown again.
 */
export function TokenSheet({
  target,
  readiness,
  onClose,
  onVerify,
  onSend,
}: {
  target: { integration: IntegrationMirror; name: string; replace: boolean } | null;
  readiness: SealReadiness | null;
  onClose: () => void;
  onVerify: () => void;
  onSend: (name: string, value: string) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(target);
  if (target && target !== shown) setShown(target);
  const close = () => {
    setValue('');
    setError(null);
    onClose();
  };
  const ready = readiness?.ok === true;
  const name = shown?.name ?? '';
  return (
    <Sheet
      open={!!target}
      onClose={close}
      dismissable={!pending}
      title={shown ? `${shown.replace ? 'Replace' : 'Set'} ${name} for ${shown.integration.name}` : ''}
      description="Encrypted on this phone so that only this PC can read it. It isn’t stored on the phone or the server."
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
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
              label={name === 'Authorization' ? 'Token' : name}
              value={value}
              onChangeText={setValue}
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
              disabled={!value.trim()}
              testID="token-send"
              onPress={async () => {
                setPending(true);
                setError(null);
                try {
                  await onSend(name, value.trim());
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
        <Button label="Cancel" variant="outline" size="lg" full disabled={pending} onPress={close} />
        <T variant="caption" tone="muted" center>
          Pocket Agent never shows a token again after it’s set.
        </T>
      </View>
    </Sheet>
  );
}
