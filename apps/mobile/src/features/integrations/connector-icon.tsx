import { connectorIcon, mcpHost, type IconRef } from '@pocket-agent/core';
import { Image } from 'expo-image';
import { Plug } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Path, Svg } from 'react-native-svg';
import { directoryHostIconSource } from '@/lib/connector-directory';
import { iconSource } from '@/lib/integrations';
import { palettes, radius, useTheme } from '@/lib/theme';

/**
 * A connector's icon (docs/mcp-integrations-m6-plan.md §3): the reviewed brand mark for verified
 * hosts/templates, else the server's own icon (validated on the PC, served by our API by hash, with this
 * session), else the generic one. The same rules as the web dashboard (core `connectorIcon`). In place of the
 * generic one, a server from Browse connectors shows its Browse icon (9.3; by host, from our API).
 */
/** Waits between tries of an icon that didn't load: the API may have been waking up, or offline. */
const RETRY_MS = [2_000, 5_000, 15_000, 45_000, 120_000];

/**
 * An icon that failed to load is tried again a few times (a cold API, no network for a moment) instead of
 * showing the generic mark for as long as the screen stays open. `key` starts over for another icon.
 */
function useRetry(key: string | null) {
  const [state, setState] = useState({ key, attempt: 0, failed: false });
  const current = state.key === key ? state : { key, attempt: 0, failed: false };
  useEffect(() => {
    if (!current.failed || current.attempt >= RETRY_MS.length) return;
    const t = setTimeout(
      () => setState({ key, attempt: current.attempt + 1, failed: false }),
      RETRY_MS[current.attempt],
    );
    return () => clearTimeout(t);
  }, [key, current.failed, current.attempt]);
  return {
    failed: current.failed,
    attempt: current.attempt,
    onError: () => setState({ key, attempt: current.attempt, failed: true }),
  };
}

export function ConnectorIcon({
  integration,
  size = 40,
}: {
  integration: { template: string; url: string | null; icons?: IconRef[] | undefined };
  size?: number;
}) {
  const { c, dark } = useTheme();
  const source = { template: integration.template, url: integration.url, icons: integration.icons };
  // Brand tiles are white in both themes, so their marks always use the light palette.
  const lightView = connectorIcon(source, 'light');
  const view = dark && lightView.kind !== 'brand' ? connectorIcon(source, 'dark') : lightView;
  const host = mcpHost(integration.url);
  const server = useRetry(view.kind === 'server' ? view.sha256 : null);
  const directory = useRetry(host);
  const tile = {
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.3),
    backgroundColor: c.muted,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    overflow: 'hidden' as const,
  };
  const whiteTile = { ...tile, backgroundColor: palettes.light.card };
  const inner = Math.round(size * 0.56);

  if (view.kind === 'brand') {
    return (
      <View
        style={whiteTile}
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
  if (view.kind === 'server' && !server.failed) {
    return (
      <View
        style={[tile, view.onTile ? null : { backgroundColor: 'transparent' }]}
        testID="connector-icon-server"
      >
        <Image
          key={server.attempt}
          source={iconSource(view.sha256)}
          style={{
            width: view.onTile ? inner : size,
            height: view.onTile ? inner : size,
            borderRadius: radius.sm,
          }}
          contentFit="contain"
          cachePolicy="disk"
          onError={server.onError}
          accessibilityIgnoresInvertColors
        />
      </View>
    );
  }
  if (host && !directory.failed) {
    // Publishers draw their marks for light backgrounds: a white tile keeps dark logos visible in dark mode.
    return (
      <View style={whiteTile} testID="connector-icon-directory">
        <Image
          key={directory.attempt}
          source={directoryHostIconSource(host)}
          style={{ width: Math.round(size * 0.72), height: Math.round(size * 0.72) }}
          contentFit="contain"
          cachePolicy="disk"
          onError={directory.onError}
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
