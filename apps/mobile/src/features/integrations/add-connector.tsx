import { catalogEntries, connectMethod, connectorFor, mcpHost } from '@pocket-agent/core';
import type { DirectoryEntry } from '@pocket-agent/protocol';
import { useRouter } from 'expo-router';
import { Compass, Link2 } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import {
  ADD_TEMPLATES,
  friendly,
  useIntegrationActions,
  type AddTemplate,
  type IntegrationsView,
} from '@/lib/integrations';
import { Divider, IconTile, Press, T, buzz } from '@/ui/core';
import { Sheet } from '@/ui/sheet';

/** The connection this PC already has for a directory entry (its id), if any. */
export function connectedTo(entry: DirectoryEntry, view: IntegrationsView | null | undefined): string | null {
  if (!view) return null;
  const host = entry.remote ? mcpHost(entry.remote.url) : null;
  const found = view.integrations.find((i) =>
    entry.source === 'verified'
      ? i.template === entry.template || (!!entry.connector && connectorFor(i)?.id === entry.connector)
      : !!host && !!i.url && mcpHost(i.url) === host,
  );
  return found?.id ?? null;
}

/** A verified connector worth offering on the MCP home: added from the phone in one tap. */
export type Recommended = { template: AddTemplate; connector: string; title: string };

/**
 * Pocket Agent's verified connectors (the server's catalog for this PC, its switches applied) that this phone can
 * add and that the PC doesn't have yet. PC-only ones (Filesystem) stay in Browse, where their command is shown.
 */
export function recommendedConnectors(view: IntegrationsView): Recommended[] {
  const managed = view.managed ?? (view.managedGoogle === undefined ? {} : { google: view.managedGoogle });
  return catalogEntries(view.catalog).flatMap((e) => {
    if (!e.connector || !ADD_TEMPLATES.includes(e.template)) return [];
    // PC-only, or its sign-in can't work with this PC (e.g. Google's): Browse still lists it and says why.
    const method = connectMethod(e, managed);
    if (method.kind === 'pc_only' || (method.kind === 'managed' && !method.available)) return [];
    const entry = { source: 'verified', template: e.template, connector: e.connector } as DirectoryEntry;
    if (connectedTo(entry, view)) return [];
    return [{ template: e.template as AddTemplate, connector: e.connector, title: e.title }];
  });
}

/**
 * Adding a verified connector by its template, as Browse and the MCP home do it: once added, its screen opens
 * on the sign-in. `pending` is the key of the one being added; `error` says why one wasn't.
 */
export function useAddTemplate(deviceId: string) {
  const router = useRouter();
  const actions = useIntegrationActions(deviceId);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<{ id: string } | null | undefined>) => {
    if (pending) return;
    setError(null);
    setPending(key);
    try {
      const added = await friendly(fn);
      buzz(true);
      if (added)
        router.push({
          pathname: '/devices/[id]/integrations/[iid]',
          params: { id: deviceId, iid: added.id, connect: '1' },
        });
    } catch (err) {
      setError((err as Error).message);
      buzz(false);
    } finally {
      setPending(null);
    }
  };
  const add = (key: string, template: AddTemplate) => run(key, () => actions.add(template));
  /** A server from the Browse list: added trusted (the server checks the address), then its sign-in. */
  const addListed = (entry: { id: string; title: string; remote: { url: string } }) =>
    run(entry.id, () => actions.addRemote({ name: entry.title, url: entry.remote.url, listing: entry.id }));
  return { add, addListed, pending, error, setError };
}

/**
 * Connecting a Browse entry, as its detail page does it: a connection this PC already has opens; a PC-only one shows
 * its command (`pcOnly`); a listed server is added trusted; a verified one by its template. `blocked` says why
 * changes can't reach the PC now.
 */
export function useConnectEntry(
  deviceId: string,
  view: IntegrationsView | null | undefined,
  blocked: string | null,
) {
  const router = useRouter();
  const { add, addListed, pending, error, setError } = useAddTemplate(deviceId);
  const [pcOnly, setPcOnly] = useState<DirectoryEntry | null>(null);
  const connect = async (entry: DirectoryEntry) => {
    setError(null);
    const existing = connectedTo(entry, view);
    if (existing)
      return router.push({
        pathname: '/devices/[id]/integrations/[iid]',
        params: { id: deviceId, iid: existing },
      });
    if (entry.access === 'pc_only') return setPcOnly(entry);
    if (blocked) return setError(blocked);
    // From Claude's verified connector list: added trusted straight away (no untrusted-server warning).
    if (entry.source === 'community' && entry.remote) return addListed({ ...entry, remote: entry.remote });
    if (!entry.template || !ADD_TEMPLATES.includes(entry.template))
      return setError('Update the Pocket Agent app to add this connector.');
    await add(entry.id, entry.template as AddTemplate);
  };
  return { connect, pending, error, pcOnly, closePcOnly: () => setPcOnly(null) };
}

/**
 * The “Add a connector” menu: browse the directory, or add any MCP server by its address. While changes can't
 * reach the PC (`blocked`), browsing still works and the custom form says why it is off.
 */
export function AddConnectorMenu({
  deviceId,
  open,
  blocked,
  onClose,
}: {
  deviceId: string;
  open: boolean;
  blocked: string | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const go = (to: 'browse' | 'custom') => {
    onClose();
    if (to === 'browse')
      router.push({ pathname: '/devices/[id]/integrations/browse', params: { id: deviceId } });
    else
      router.push({ pathname: '/devices/[id]/integrations/add', params: { id: deviceId, step: 'remote' } });
  };
  const row = (icon: typeof Compass, title: string, body: string, to: 'browse' | 'custom', off = false) => (
    <Press
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: off }}
      testID={`add-menu-${to}`}
      disabled={off}
      scale={0.98}
      onPress={() => go(to)}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingVertical: 12,
        opacity: off ? 0.5 : 1,
      }}
    >
      <IconTile icon={icon} tone="muted" />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="bodyMedium">{title}</T>
        <T variant="small" tone="muted">
          {body}
        </T>
      </View>
    </Press>
  );
  return (
    <Sheet open={open} onClose={onClose} title="Add a connector">
      <View>
        {row(
          Compass,
          'Browse connectors',
          'Pocket Agent’s verified connectors and popular MCP servers',
          'browse',
        )}
        <Divider />
        {row(Link2, 'Custom connector', blocked ?? 'Any MCP server, by its address', 'custom', !!blocked)}
      </View>
    </Sheet>
  );
}
