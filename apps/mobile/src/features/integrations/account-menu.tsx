import { connectionTitle, isPendingSetup, managedOnPc } from '@pocket-agent/core';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { LogOut, Pencil, Power, PowerOff, Star, StarOff, Trash2, type LucideIcon } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import { canBeDefault, LabelSheet, siblingsOf } from '@/features/integrations/account-parts';
import { ConfirmSheet } from '@/features/integrations/parts';
import { friendly, useIntegrationActions } from '@/lib/integrations';
import { useTheme } from '@/lib/theme';
import { buzz, Divider, Press, T } from '@/ui/core';
import { Sheet } from '@/ui/sheet';
import { useToast } from '@/ui/toast';

/** Is it signed in, and how: Google's own sign-in, or a connector's (OAuth) sign-in. */
function signedInWith(i: IntegrationMirror): 'google' | 'oauth' | null {
  if (i.auth === 'google') return i.google?.signedIn ? 'google' : null;
  return i.connection?.signIn?.signedIn ? 'oauth' : null;
}

/**
 * What a long-press on an account offers, as on its own page: turn it on or off, its nickname,
 * default for reading, sign out and remove. Sign out and Remove ask first, with the same words.
 */
export function AccountMenu({
  deviceId,
  account,
  all,
  multiAccount,
  defaultConnectionId,
  provider,
  blocked,
  onClose,
}: {
  deviceId: string;
  /** The account long-pressed; null: closed. */
  account: IntegrationMirror | null;
  /** All the PC's connections (for the nickname's siblings). */
  all: IntegrationMirror[];
  multiAccount: boolean;
  defaultConnectionId: string | null | undefined;
  provider: string;
  /** Changes can't be made now (the PC is offline, or too old): why. */
  blocked: string | null;
  onClose: () => void;
}) {
  const { c } = useTheme();
  const toast = useToast();
  const actions = useIntegrationActions(deviceId);
  // The account stays in hand while its sheets are open, after the menu itself has closed.
  const [kept, setKept] = useState<IntegrationMirror | null>(account);
  if (account && account !== kept) setKept(account);
  const [rename, setRename] = useState<IntegrationMirror | null>(null);
  const [remove, setRemove] = useState<IntegrationMirror | null>(null);
  const [signOut, setSignOut] = useState<IntegrationMirror | null>(null);
  const i = kept;

  const act = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await friendly(fn);
      buzz(true);
    } catch (err) {
      buzz(false);
      toast({ title: (err as Error).message, tone: 'danger', key: `account-${what}` });
    }
  };
  /** Closes the menu, then does `then` (a sheet must not open under the closing menu). */
  const pick = (then: () => void) => {
    onClose();
    then();
  };

  const items: { key: string; label: string; icon: LucideIcon; danger?: boolean; run: () => void }[] = [];
  if (i) {
    const pending = isPendingSetup(i);
    const multi = multiAccount && Boolean(i.connectionId);
    const isDefault = Boolean(i.connectionId) && i.connectionId === defaultConnectionId;
    const signed = signedInWith(i);
    if (!pending) {
      items.push({
        key: 'enable',
        label: i.enabled ? 'Turn off' : 'Turn on',
        icon: i.enabled ? PowerOff : Power,
        run: () => pick(() => void act('enable', () => actions.update(i.id, { enabled: !i.enabled }))),
      });
      if (multi && !managedOnPc(i))
        items.push({ key: 'nickname', label: 'Nickname', icon: Pencil, run: () => pick(() => setRename(i)) });
      if (multi && canBeDefault(i, multiAccount))
        items.push({
          key: 'default',
          label: isDefault ? 'Not default for reading' : 'Default for reading',
          icon: isDefault ? StarOff : Star,
          run: () =>
            pick(
              () =>
                void act('default', () => actions.setDefault(provider, isDefault ? null : i.connectionId!)),
            ),
        });
      if (signed)
        items.push({
          key: 'signout',
          label: signed === 'google' ? 'Sign out of Google' : 'Sign out',
          icon: LogOut,
          run: () => pick(() => setSignOut(i)),
        });
    }
    items.push({
      key: 'remove',
      label: pending ? 'Cancel adding' : multi ? 'Remove account' : 'Remove',
      icon: Trash2,
      danger: true,
      run: () => pick(() => setRemove(i)),
    });
  }

  const siblings = i ? siblingsOf(i, all) : [];
  return (
    <>
      <Sheet open={!!account} onClose={onClose} title={i ? connectionTitle(i) : undefined}>
        {blocked ? (
          <T variant="small" tone="muted" style={{ paddingBottom: 8 }}>
            {blocked}
          </T>
        ) : (
          <View testID="account-menu" style={{ marginHorizontal: -20 }}>
            {items.map((item, n) => (
              <View key={item.key}>
                {n > 0 && <Divider inset={56} />}
                <Press
                  accessibilityRole="menuitem"
                  testID={`account-menu-${item.key}`}
                  onPress={item.run}
                  scale={1}
                  style={{
                    height: 52,
                    paddingHorizontal: 20,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 16,
                  }}
                >
                  <item.icon size={20} color={item.danger ? c.destructive : c.foreground} strokeWidth={2} />
                  <T variant="bodyMedium" tone={item.danger ? 'danger' : 'default'}>
                    {item.label}
                  </T>
                </Press>
              </View>
            ))}
          </View>
        )}
      </Sheet>
      <LabelSheet
        target={rename}
        siblings={siblings}
        onClose={() => setRename(null)}
        onSave={async (label) => {
          if (rename) await friendly(() => actions.setLabel(rename.id, label));
        }}
      />
      <ConfirmSheet
        subject={remove}
        onClose={() => setRemove(null)}
        title={(s) => (isPendingSetup(s) ? 'Cancel adding this account?' : `Remove “${connectionTitle(s)}”?`)}
        description={(s) =>
          (managedOnPc(s)
            ? 'It was added on the PC: adding it back needs the pocket-agent command there. Its sign-in and tokens are deleted from the PC.'
            : 'Its sign-in and tokens are deleted from the PC, and no agent can use it any more.') +
          (siblingsOf(s, all).length ? ' Your other accounts stay connected.' : '')
        }
        confirmLabel={() => 'Remove'}
        destructive
        onConfirm={(s) => friendly(() => actions.remove(s.id)).then(() => undefined)}
      />
      <ConfirmSheet
        subject={signOut}
        onClose={() => setSignOut(null)}
        title={(s) => (signedInWith(s) === 'google' ? 'Sign out of Google?' : `Sign out of ${s.name}?`)}
        description={(s) =>
          signedInWith(s) === 'google'
            ? `${s.google?.email ?? 'The account'} is signed out on the PC and its tokens are deleted there. Agents can’t use ${s.name} until you sign in again.`
            : `The sign-in is deleted from the PC at once and agents can’t use ${s.name} until you sign in again.`
        }
        confirmLabel={() => 'Sign out'}
        destructive
        onConfirm={(s) =>
          friendly(() =>
            signedInWith(s) === 'google' ? actions.googleSignOut(s.id) : actions.oauthSignOut(s.id),
          ).then(() => undefined)
        }
      />
    </>
  );
}
