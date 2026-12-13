import { connectorHandleName } from '@pocket-agent/core';
import type { IntegrationMirror } from '@pocket-agent/protocol';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { View } from 'react-native';
import { ConnectorIcon } from '@/features/integrations/connector-icon';
import { useIntegrations } from '@/lib/integrations';
import { T } from '@/ui/core';

/** A connection as a chat row needs it: its name and what its icon is drawn from. */
type ChatConnector = Pick<IntegrationMirror, 'name' | 'template' | 'url' | 'icons' | 'registryIcon'>;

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
          {
            name: i.name,
            template: i.template,
            url: i.url,
            icons: i.icons,
            registryIcon: i.registryIcon,
          } satisfies ChatConnector,
        ]),
      ),
    [list],
  );
  return <Connectors.Provider value={map}>{children}</Connectors.Provider>;
}

function Mark({ handle, size }: { handle: string; size: number }) {
  const integration = useContext(Connectors).get(handle);
  const name = integration?.name ?? connectorHandleName(handle);
  return (
    <ConnectorIcon
      integration={integration ?? {}}
      alias={integration ? undefined : name}
      size={size}
      fallback={
        <T variant="smallMedium" numberOfLines={1} style={{ flexShrink: 1 }}>
          {name}
        </T>
      }
    />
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
