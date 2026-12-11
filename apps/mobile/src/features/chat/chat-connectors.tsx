import { connectorIcon, type IconRef } from '@pocket-agent/core';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { View } from 'react-native';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { useIntegrations } from '@/lib/integrations';
import { useTheme } from '@/lib/theme';
import { T } from '@/ui/core';

/** A connection as a chat row needs it: its name and what its icon is drawn from. */
export type ChatConnector = { name: string; template: string; url: string | null; icons?: IconRef[] };

/** The chat's PC's connections by handle (the `<id>` of the agent server `pa_<id>`). */
const Connectors = createContext<ReadonlyMap<string, ChatConnector>>(new Map());

/** Reads the PC's connections once for the whole chat (the integrations screens share the cache). */
export function ChatConnectorsProvider({ deviceId, children }: { deviceId: string; children: ReactNode }) {
  const integrations = useIntegrations(deviceId);
  const list = integrations.state.data?.integrations;
  const map = useMemo(
    () =>
      new Map(
        (list ?? []).map((i) => [
          i.id,
          { name: i.name, template: i.template, url: i.url, icons: i.icons } satisfies ChatConnector,
        ]),
      ),
    [list],
  );
  return <Connectors.Provider value={map}>{children}</Connectors.Provider>;
}

/** A handle as words when its connection is unknown here: `gmail_hm5888xb` → "Gmail". */
function handleName(handle: string): string {
  const base =
    handle
      .replace(/_[a-z0-9]{6,}$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim() || handle;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** What a connection shows as: its icon when it has a real one, else its name. */
export function useConnector(handle: string): { name: string; icon: ChatConnector | null } {
  const map = useContext(Connectors);
  const { dark } = useTheme();
  const found = map.get(handle);
  if (!found) return { name: handleName(handle), icon: null };
  const view = connectorIcon(
    { template: found.template, url: found.url, icons: found.icons ?? [] },
    dark ? 'dark' : 'light',
  );
  return { name: found.name, icon: view.kind === 'generic' ? null : found };
}

function Mark({ handle, size }: { handle: string; size: number }) {
  const { name, icon } = useConnector(handle);
  if (icon) return <ConnectorIcon integration={icon} size={size} />;
  return (
    <T variant="smallMedium" numberOfLines={1} style={{ flexShrink: 1 }}>
      {name}
    </T>
  );
}

/** The connections a run of tool calls used: icons side by side, a name where there is no icon. */
export function ConnectorMarks({ handles, size = 18 }: { handles: readonly string[]; size?: number }) {
  if (!handles.length) return null;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 }}>
      {handles.slice(0, 4).map((h) => (
        <Mark key={h} handle={h} size={size} />
      ))}
    </View>
  );
}
