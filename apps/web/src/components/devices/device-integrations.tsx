'use client';

import {
  agentsSummary,
  connectionTitle,
  connectorIcon,
  groupConnections,
  integrationStatus,
  type IntegrationStatusView,
} from '@pocket-agent/core';
import { IntegrationsResponse, type DeviceDto, type IntegrationMirror } from '@pocket-agent/protocol';
import { ChevronDown, Plug } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useSmoothTheme } from '@/components/theme';
import { apiBaseUrl, apiRequest } from '@/lib/api';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/use-poll';
import { cn } from '@/lib/utils';

/**
 * A PC's integrations on the web dashboard (docs/mcp-integrations-m6-plan.md §10.4): connector icons and
 * sign-in status, read-only. Setup and changes happen in the app (web management comes later); the same
 * core rules decide the icon and the status as on Android.
 */

const TONE: Record<IntegrationStatusView['tone'], string> = {
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-500',
  muted: 'bg-muted-foreground/50',
};

export function ConnectorIcon({
  integration,
  alias,
  fallback,
  size = 36,
}: {
  integration: Partial<Pick<IntegrationMirror, 'template' | 'url' | 'icons' | 'registryIcon'>>;
  alias?: string | undefined;
  fallback?: ReactNode;
  size?: number;
}) {
  const { resolvedTheme } = useSmoothTheme();
  const [failedOfficial, setFailedOfficial] = useState<string>();
  const [failedServer, setFailedServer] = useState<string>();
  const theme = resolvedTheme === 'dark' ? 'dark' : 'light';
  const view = connectorIcon(integration, theme);
  const server = connectorIcon({ ...integration, registryIcon: null }, theme);
  const official =
    view.kind === 'registry'
      ? encodeURIComponent(view.id)
      : alias
        ? `alias/${encodeURIComponent(alias)}`
        : undefined;
  const box = { width: size, height: size };
  if (view.kind === 'brand') {
    return (
      <span
        className="grid shrink-0 place-items-center rounded-lg bg-muted"
        style={box}
        data-testid={`connector-icon-${view.connectorId}`}
      >
        <svg
          viewBox={view.viewBox}
          width={size * 0.56}
          height={size * 0.56}
          role="img"
          aria-label={`${view.name} icon`}
        >
          {view.paths.map((p, n) => (
            <path key={n} d={p.d} fill={p.fill} />
          ))}
        </svg>
      </span>
    );
  }
  if (official && official !== failedOfficial) {
    return (
      <span
        className="grid shrink-0 place-items-center overflow-hidden rounded-lg bg-white"
        style={box}
        data-testid="connector-icon-directory"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={`${apiBaseUrl()}/connector-icons/${official}.png`}
          alt=""
          width={size * 0.72}
          height={size * 0.72}
          className="object-contain"
          referrerPolicy="no-referrer"
          onError={() => setFailedOfficial(official)}
        />
      </span>
    );
  }
  if (server.kind === 'server' && server.sha256 !== failedServer) {
    return (
      <span
        className={cn(
          'grid shrink-0 place-items-center overflow-hidden rounded-lg',
          server.onTile && 'bg-muted',
        )}
        style={box}
      >
        {/* Our API serves only validated raster images, with the session cookie; never the server's host. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={`${apiBaseUrl()}/integration-icons/${server.sha256}`}
          alt=""
          width={server.onTile ? size * 0.56 : size}
          height={server.onTile ? size * 0.56 : size}
          className="object-contain"
          referrerPolicy="no-referrer"
          onError={() => setFailedServer(server.sha256)}
        />
      </span>
    );
  }
  return (
    fallback ?? (
      <span
        className="grid shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"
        style={box}
        data-testid="connector-icon-generic"
      >
        <Plug className="size-4" aria-hidden />
      </span>
    )
  );
}

function List({ device }: { device: DeviceDto }) {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest(`/devices/${device.id}/integrations`, IntegrationsResponse, { signal }),
    [device.id],
  );
  const poll = usePoll(['integrations', device.id], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'integrations.changed' && e.payload.deviceId === device.id,
  );
  const data = poll.state.data;
  if (poll.state.status === 'loading') return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (poll.state.status === 'error') return <p className="text-sm text-destructive">{poll.state.error}</p>;
  if (!data?.supported)
    return (
      <p className="text-sm text-muted-foreground">
        Update Pocket Agent on this PC to see its integrations here (needs 3.1.0 or newer).
      </p>
    );
  if (data.integrations.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        No integrations on this PC yet. Add them in the Pocket Agent app.
      </p>
    );
  return (
    <ul className="flex flex-col gap-2" data-testid="device-integrations">
      {/* One entry per service; several accounts of it are listed under it (Milestone 7). */}
      {groupConnections(data.integrations, {
        ...(data.providers ? { providers: data.providers } : {}),
        pcOnline: data.online,
      }).map((g) => {
        const single = g.connections.length === 1 ? g.connections[0]! : null;
        const line = (i: IntegrationMirror) => {
          const status = integrationStatus(i, { pcOnline: data.online });
          const account =
            i.identity?.display ??
            (i.connection?.signIn?.signedIn ? i.connection.signIn.account : i.google?.email);
          return { status, account };
        };
        if (single) {
          const { status, account } = line(single);
          return (
            <li key={g.provider} className="flex items-center gap-3">
              <ConnectorIcon integration={single} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{single.name}</p>
                <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                  <span
                    className={cn('inline-block size-2 shrink-0 rounded-full', TONE[status.tone])}
                    aria-hidden
                  />
                  <span data-testid="integration-status">{status.label}</span>
                  {account ? <span className="truncate">· {account}</span> : null}
                  <span>· {agentsSummary(single.agents)}</span>
                </p>
              </div>
            </li>
          );
        }
        return (
          <li key={g.provider} className="flex items-start gap-3" data-testid="integration-group">
            <ConnectorIcon integration={g.connections[0]!} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {g.name} <span className="font-normal text-muted-foreground">· {g.countText}</span>
              </p>
              <ul className="mt-1 flex flex-col gap-0.5">
                {g.connections.map((i) => {
                  const { status, account } = line(i);
                  const isDefault = Boolean(i.connectionId) && i.connectionId === g.defaultConnectionId;
                  return (
                    <li
                      key={i.id}
                      className="flex items-center gap-1.5 truncate text-xs text-muted-foreground"
                    >
                      <span
                        className={cn('inline-block size-2 shrink-0 rounded-full', TONE[status.tone])}
                        aria-hidden
                      />
                      <span className="font-medium text-foreground">{connectionTitle(i)}</span>
                      {i.label && account ? <span className="truncate">· {account}</span> : null}
                      <span data-testid="integration-status">· {status.label}</span>
                      {isDefault ? <span>· default for reading</span> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          </li>
        );
      })}
      <li className="pt-1 text-xs text-muted-foreground">
        Set up and change integrations in the Pocket Agent app.
      </li>
    </ul>
  );
}

/** Collapsed by default; loads only when opened. */
export function DeviceIntegrations({ device }: { device: DeviceDto }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 text-sm"
        aria-expanded={open}
        data-testid="device-integrations-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex items-center gap-2">
          <Plug className="size-4 text-muted-foreground" aria-hidden />
          Integrations
        </span>
        <ChevronDown
          className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')}
          aria-hidden
        />
      </button>
      {open && (
        <div className="pt-3">
          <List device={device} />
        </div>
      )}
    </div>
  );
}
