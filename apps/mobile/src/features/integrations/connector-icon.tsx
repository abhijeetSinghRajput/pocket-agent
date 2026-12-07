import { connectorIcon, type IconRef } from '@pocket-agent/core';
import { Image } from 'expo-image';
import { Plug } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import { Path, Svg } from 'react-native-svg';
import { iconSource } from '@/lib/integrations';
import { radius, useTheme } from '@/lib/theme';

/**
 * A connector's icon (docs/mcp-integrations-m6-plan.md §3): the reviewed brand mark for verified
 * hosts/templates, else the server's own icon (validated on the PC, served by our API by hash, with this
 * session), else the generic one. The same rules as the web dashboard (core `connectorIcon`).
 */
export function ConnectorIcon({
  integration,
  size = 40,
}: {
  integration: { template: string; url: string | null; icons?: IconRef[] | undefined };
  size?: number;
}) {
  const { c, dark } = useTheme();
  const [failed, setFailed] = useState(false);
  const view = connectorIcon(
    { template: integration.template, url: integration.url, icons: integration.icons ?? [] },
    dark ? 'dark' : 'light',
  );
  const tile = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.3),
    backgroundColor: c.muted,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    overflow: 'hidden' as const,
  };
  const inner = Math.round(size * 0.56);

  if (view.kind === 'brand') {
    return (
      <View
        style={tile}
        accessibilityLabel={`${view.name} icon`}
        testID={`connector-icon-${view.connectorId}`}
      >
        <Svg width={inner} height={inner} viewBox={view.viewBox}>
          {view.paths.map((p, n) => (
            <Path key={n} d={p.d} fill={p.fill} />
          ))}
        </Svg>
      </View>
    );
  }
  if (view.kind === 'server' && !failed) {
    return (
      <View
        style={[tile, view.onTile ? null : { backgroundColor: 'transparent' }]}
        testID="connector-icon-server"
      >
        <Image
          source={iconSource(view.sha256)}
          style={{
            width: view.onTile ? inner : size,
            height: view.onTile ? inner : size,
            borderRadius: radius.sm,
          }}
          contentFit="contain"
          cachePolicy="disk"
          onError={() => setFailed(true)}
          accessibilityIgnoresInvertColors
        />
      </View>
    );
  }
  return (
    <View style={tile} testID="connector-icon-generic">
      <Plug size={Math.round(size * 0.5)} color={c.mutedForeground} />
    </View>
  );
}
