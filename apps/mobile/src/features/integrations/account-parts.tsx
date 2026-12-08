import {
  accountErrorText,
  capabilitiesFor,
  connectionTitle,
  isPendingSetup,
  labelProblem,
  managedOnPc,
  normalizeLabel,
  providerOf,
  setupTimeLeft,
  suggestLabel,
  timeAgo,
} from '@pocket-agent/core';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { useState } from 'react';
import { View } from 'react-native';
import { Chip, Command, Section } from '@/features/integrations/parts';
import { Button, Divider, Press, T } from '@/ui/core';
import { Notice } from '@/ui/feedback';
import { Field } from '@/ui/form';
import { Sheet } from '@/ui/sheet';
import { useTheme } from '@/lib/theme';

/**
 * Several accounts per integration (Milestone 7, docs/mcp-integrations-m7-multi-account-plan.md §6): the account
 * a connection belongs to, finishing "add account", naming it, and the provider's default account for reading.
 */

const LABEL_CHIPS = ['Personal', 'Work', 'College'];

/** Other connections of the same provider (for unique names and "copy settings from"). */
export function siblingsOf(i: IntegrationMirror, all: IntegrationMirror[]): IntegrationMirror[] {
  const provider = providerOf(i);
  return all.filter((x) => x.id !== i.id && providerOf(x) === provider);
}

/** The account a connection is signed in to, its name, and when it last worked. */
export function AccountSection({
  integration: i,
  isDefault,
  canDefault,
  disabled,
  onRename,
  onDefault,
}: {
  integration: IntegrationMirror;
  isDefault: boolean;
  /** The provider has a default account for reading, and this connection may be it. */
  canDefault: boolean;
  disabled: boolean;
  onRename: () => void;
  onDefault: (on: boolean) => void;
}) {
  const cli = managedOnPc(i);
  const identity = i.identity?.display ?? null;
  const error = accountErrorText(i.accountError ?? null);
  return (
    <Section title="ACCOUNT">
      <View style={{ gap: 4 }}>
        <T variant="bodyMedium" testID="account-label">
          {i.label ?? i.identity?.name ?? 'Account'}
        </T>
        <T variant="small" tone="muted" testID="account-identity">
          {identity
            ? `${identity}${i.identity?.verified ? '' : ' · not verified'}`
            : i.identity?.kind === 'none' || i.identity?.kind === 'server'
              ? 'This service doesn’t say which account a token belongs to.'
              : 'Not signed in'}
        </T>
        {i.lastOkAt && (
          <T variant="caption" tone="muted">
            Last worked {timeAgo(i.lastOkAt)}
          </T>
        )}
      </View>
      {error && (
        <View style={{ marginTop: 10 }}>
          <Notice tone="warning">{error}</Notice>
        </View>
      )}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
        {isDefault && <Chip label="Default for reading" />}
      </View>
      {cli ? (
        <View style={{ gap: 6, marginTop: 10 }}>
          <T variant="small" tone="muted">
            Added on the PC: rename it there.
          </T>
          <Command>{`pocket-agent mcp label ${i.id} <name>`}</Command>
        </View>
      ) : (
        <Button
          label={i.label ? 'Rename' : 'Name this account'}
          variant="outline"
          size="sm"
          style={{ marginTop: 10 }}
          disabled={disabled}
          testID="account-rename"
          onPress={onRename}
        />
      )}
      {canDefault && (
        <Button
          label={isDefault ? 'Stop using as default for reading' : 'Use as default for reading'}
          variant="outline"
          size="sm"
          style={{ marginTop: 8 }}
          disabled={disabled}
          testID="account-default"
          onPress={() => onDefault(!isDefault)}
        />
      )}
    </Section>
  );
}

/**
 * Finishing "add account" (plan §6.2): sign in (the screen's own sign-in sections below), the verified account,
 * a name, optionally a one-time copy of another account's tool settings, then Finish.
 */
export function SetupCard({
  integration: i,
  siblings,
  disabled,
  busy,
  copied,
  onCopy,
  onFinish,
}: {
  integration: IntegrationMirror;
  siblings: IntegrationMirror[];
  disabled: boolean;
  busy: string | null;
  /** The settings were copied in this session (the PC accepts it once). */
  copied: string | null;
  onCopy: (from: IntegrationMirror) => void;
  onFinish: (label: string) => void;
}) {
  const provider = providerOf(i);
  const finished = siblings.filter((s) => !isPendingSetup(s) && s.connectionId);
  const identity = i.identity?.display ?? null;
  const signedIn = Boolean(identity) || i.google?.signedIn || i.connection?.signIn?.signedIn;
  const taken = siblings.map((s) => s.label);
  const [label, setLabel] = useState(i.label ?? suggestLabel(identity) ?? '');
  const problem = label ? labelProblem(label, taken) : null;
  const error = accountErrorText(i.accountError ?? null);
  const left = setupTimeLeft(i);
  const hint =
    provider === 'gmail'
      ? 'Sign in below: Google lets you choose the account.'
      : provider === 'github'
        ? 'Sign in below. GitHub uses the account your browser is signed in to: switch there first if needed.'
        : 'Sign in or set its token below.';
  return (
    <Section title="FINISH ADDING THIS ACCOUNT">
      <View style={{ gap: 10 }} testID="setup-card">
        {left && (
          <T variant="caption" tone="muted">
            {`${left}. Until then no agent can use it.`}
          </T>
        )}
        <T variant="small">{`1. ${signedIn ? 'Signed in' : hint}`}</T>
        {identity && (
          <T variant="bodyMedium" testID="setup-identity">
            {`Signed in as ${identity}`}
          </T>
        )}
        {error && <Notice tone="warning">{error}</Notice>}
        <Divider />
        <T variant="small">2. Name it</T>
        <Field
          label="Name"
          value={label}
          onChangeText={setLabel}
          placeholder="Work"
          maxLength={40}
          autoCapitalize="words"
          error={problem}
          testID="setup-label"
        />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {LABEL_CHIPS.filter((x) => !labelProblem(x, taken)).map((x) => (
            <ChipButton key={x} label={x} onPress={() => setLabel(x)} />
          ))}
        </View>
        {finished.length > 0 && (
          <>
            <Divider />
            <T variant="small">3. Tool settings (optional)</T>
            <T variant="caption" tone="muted">
              New accounts start with safe defaults. You can copy another account’s settings once; they don’t
              stay linked. Actions that send or delete always ask you.
            </T>
            {copied ? (
              <Chip label={`Copied from ${copied}`} />
            ) : (
              finished.map((s) => (
                <Button
                  key={s.id}
                  label={`Copy settings from ${connectionTitle(s)}`}
                  variant="outline"
                  size="sm"
                  loading={busy === `copy-${s.id}`}
                  disabled={disabled}
                  onPress={() => onCopy(s)}
                />
              ))
            )}
          </>
        )}
        <Button
          label="Finish"
          size="lg"
          full
          loading={busy === 'finish'}
          disabled={disabled || !signedIn || !label || !!problem}
          testID="setup-finish"
          onPress={() => onFinish(normalizeLabel(label))}
        />
      </View>
    </Section>
  );
}

function ChipButton({ label, onPress }: { label: string; onPress: () => void }) {
  const { c } = useTheme();
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.card,
      }}
    >
      <T variant="small">{label}</T>
    </Press>
  );
}

/** Rename a connection (unique per provider; never an email). */
export function LabelSheet({
  target,
  siblings,
  onClose,
  onSave,
}: {
  target: IntegrationMirror | null;
  siblings: IntegrationMirror[];
  onClose: () => void;
  onSave: (label: string) => Promise<void>;
}) {
  const [label, setLabel] = useState('');
  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  if (target && target.id !== shown) {
    setShown(target.id);
    setLabel(target.label ?? suggestLabel(target.identity?.display) ?? '');
    setError(null);
  }
  const problem = label
    ? labelProblem(
        label,
        siblings.map((s) => s.label),
      )
    : null;
  return (
    <Sheet
      open={!!target}
      onClose={() => {
        setShown(null);
        onClose();
      }}
      dismissable={!pending}
      title="Name this account"
      description="Shown in the app and to agents (so “my work email” finds it). Never used as an id."
    >
      <View style={{ gap: 12, paddingTop: 4 }}>
        <Field
          label="Name"
          value={label}
          onChangeText={setLabel}
          maxLength={40}
          autoCapitalize="words"
          error={problem}
          testID="label-input"
        />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {LABEL_CHIPS.map((x) => (
            <ChipButton key={x} label={x} onPress={() => setLabel(x)} />
          ))}
        </View>
        {error && <Notice>{error}</Notice>}
        <Button
          label="Save"
          size="lg"
          full
          loading={pending}
          disabled={!label || !!problem}
          testID="label-save"
          onPress={async () => {
            setPending(true);
            setError(null);
            try {
              await onSave(normalizeLabel(label));
              setShown(null);
              onClose();
            } catch (err) {
              setError((err as Error).message);
            } finally {
              setPending(false);
            }
          }}
        />
      </View>
    </Sheet>
  );
}

/** Choose a provider's default account for reading (or none). */
export function DefaultSheet({
  open,
  providerName,
  accounts,
  current,
  onClose,
  onChoose,
}: {
  open: boolean;
  providerName: string;
  accounts: IntegrationMirror[];
  current: string | null;
  onClose: () => void;
  onChoose: (connectionId: string | null) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const choose = async (id: string | null) => {
    setPending(id ?? 'none');
    setError(null);
    try {
      await onChoose(id);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPending(null);
    }
  };
  return (
    <Sheet
      open={open}
      onClose={onClose}
      dismissable={!pending}
      title={`Default ${providerName} account for reading`}
      description="When you don’t say which account, agents may read from this one and tell you. Anything that sends or changes something always asks which account."
    >
      <View style={{ gap: 8, paddingTop: 4 }}>
        {accounts.map((a) => (
          <Button
            key={a.id}
            label={`${connectionTitle(a)}${a.connectionId === current ? ' ✓' : ''}`}
            variant={a.connectionId === current ? 'primary' : 'outline'}
            full
            loading={pending === a.connectionId}
            disabled={!!pending}
            onPress={() => void choose(a.connectionId ?? null)}
          />
        ))}
        <Button
          label={`No default${current === null ? ' ✓' : ''}`}
          variant={current === null ? 'primary' : 'outline'}
          full
          loading={pending === 'none'}
          disabled={!!pending}
          onPress={() => void choose(null)}
        />
        {error && <Notice>{error}</Notice>}
      </View>
    </Sheet>
  );
}

/** Whether a connection may be its provider's default account for reading. */
export const canBeDefault = (i: IntegrationMirror, multiAccount: boolean) =>
  multiAccount &&
  Boolean(i.connectionId) &&
  !isPendingSetup(i) &&
  capabilitiesFor(providerOf(i)).defaultForReading;
