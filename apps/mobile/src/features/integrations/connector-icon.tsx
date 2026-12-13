import { connectorIcon, mcpHost, type IconRef } from '@pocket-agent/core';
import { Image } from 'expo-image';
import { Plug } from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { Path, Svg } from 'react-native-svg';
import {
  directoryAliasIconSource,
  directoryHostIconSource,
  directoryIconSource,
} from '@/lib/connector-directory';
import { iconSource } from '@/lib/integrations';
import { palettes, radius, useTheme } from '@/lib/theme';

const RETRY_MS = [2_000, 5_000, 15_000, 45_000, 120_000];

function useImageRetry(key: string | undefined) {
  const [state, setState] = useState({ key, attempt: 0, failed: false });
  const { attempt, failed } = state.key === key ? state : { attempt: 0, failed: false };
  useEffect(() => {
    if (!key || !failed || attempt >= RETRY_MS.length) return;
    const timer = setTimeout(() => setState({ key, attempt: attempt + 1, failed: false }), RETRY_MS[attempt]);
    return () => clearTimeout(timer);
  }, [key, attempt, failed]);
  return { attempt, failed, onError: () => setState({ key, attempt, failed: true }) };
}

export function ConnectorIcon({
  integration,
  alias,
  fallback,
  size = 40,
}: {
  integration: {
    template?: string | null;
    url?: string | null;
    registryIcon?: string | undefined;
    icons?: IconRef[] | undefined;
  };
  alias?: string | undefined;
  fallback?: ReactNode;
  size?: number;
}) {
  const { c, dark } = useTheme();
  const light = connectorIcon(integration, 'light');
  const view = dark && light.kind !== 'brand' ? connectorIcon(integration, 'dark') : light;
  const server = connectorIcon({ ...integration, registryIcon: null }, dark ? 'dark' : 'light');
  const host = mcpHost(integration.url);
  const official =
    view.kind === 'registry'
      ? directoryIconSource(view.id)
      : host
        ? directoryHostIconSource(host)
        : alias
          ? directoryAliasIconSource(alias)
          : undefined;
  // Only known assets get timed retries. A host or old chat alias may have no directory match at all.
  const registry = useImageRetry(view.kind === 'registry' ? official?.cacheKey : undefined);
  const upstream = useImageRetry(server.kind === 'server' ? server.sha256 : undefined);
  const [miss, setMiss] = useState<string>();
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
          {view.paths.map((path, index) => (
            <Path key={index} d={path.d} fill={path.fill} />
          ))}
        </Svg>
      </View>
    );
  }
  if (official && !registry.failed && miss !== official.cacheKey) {
    const edge = Math.round(size * 0.72);
    return (
      <View style={whiteTile} testID="connector-icon-directory">
        <Image
          key={`${official.cacheKey}:${registry.attempt}`}
          source={official}
          style={{ width: edge, height: edge }}
          contentFit="contain"
          cachePolicy="disk"
          onError={view.kind === 'registry' ? registry.onError : () => setMiss(official.cacheKey)}
          accessibilityIgnoresInvertColors
        />
      </View>
    );
  }
  if (server.kind === 'server' && !upstream.failed) {
    const edge = server.onTile ? inner : size;
    return (
      <View
        style={[tile, !server.onTile && { backgroundColor: 'transparent' }]}
        testID="connector-icon-server"
      >
        <Image
          key={`${server.sha256}:${upstream.attempt}`}
          source={iconSource(server.sha256)}
          style={{ width: edge, height: edge, borderRadius: radius.sm }}
          contentFit="contain"
          cachePolicy="disk"
          onError={upstream.onError}
          accessibilityIgnoresInvertColors
        />
      </View>
    );
  }
  return (
    fallback ?? (
      <View style={tile} testID="connector-icon-generic">
        <Plug size={Math.round(size * 0.5)} color={c.mutedForeground} />
      </View>
    )
  );
}
