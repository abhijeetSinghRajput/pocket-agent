'use client';

import { deviceList } from '@pocket-agent/core';
import type { DeviceDto } from '@pocket-agent/protocol';
import { Laptop, Monitor, Server } from 'lucide-react';
import { useState } from 'react';
import { FolderRow, NewSessionDialog, type Place } from '@/components/agents/new-session-dialog';
import { TerminalGuide } from '@/components/ui/terminal-guide';
import { useDevices } from '@/lib/use-workers';
import { cn } from '@/lib/utils';

const PLATFORM = {
  windows: { icon: Monitor, label: 'Windows' },
  macos: { icon: Laptop, label: 'macOS' },
  linux: { icon: Server, label: 'Linux' },
} as const;

/** One PC in the strip: click to show only its workspaces, again to show all. As in the app. */
function DeviceCard({
  device: d,
  index,
  selected,
  onClick,
}: {
  device: DeviceDto;
  index: number;
  selected: boolean;
  onClick: () => void;
}) {
  const { icon: Icon, label } = PLATFORM[d.platform];
  const online = d.status === 'Online';
  const count = d.projects.length;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      aria-label={`${d.name}, ${d.status}, ${count} workspaces`}
      data-testid="workspace-device"
      style={{ animationDelay: `${index * 40}ms` }}
      className={cn(
        'rise-in flex w-[150px] shrink-0 flex-col gap-2.5 rounded-2xl border-[1.5px] p-3 text-left outline-none transition-[background-color,border-color,scale] duration-150 focus-visible:ring-[3px] focus-visible:ring-ring/50 active:scale-[0.96]',
        selected ? 'border-primary bg-primary/8' : 'border-border bg-card',
      )}
    >
      <span
        className={cn(
          'grid size-9 place-items-center rounded-[11px]',
          online ? 'bg-primary/13 text-primary' : 'bg-muted text-muted-foreground',
        )}
      >
        <Icon className="size-[18px]" aria-hidden />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-[15px] font-medium">{d.name}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            className={cn('size-1.5 shrink-0 rounded-full', online ? 'bg-success' : 'bg-muted-foreground/50')}
            aria-hidden
          />
          <span className="truncate">
            {online ? 'Online' : 'Offline'} · {label}
          </span>
        </span>
        <span className="text-xs text-muted-foreground">
          {count === 1 ? '1 workspace' : `${count} workspaces`}
        </span>
      </span>
    </button>
  );
}

/**
 * No active chats, as in the app (apps/mobile/src/features/sessions/workspaces.tsx): every paired
 * PC in a strip, and the workspaces (the folders allowed on each PC) below; clicking a workspace
 * opens New chat inside it.
 */
export function Workspaces() {
  const { state } = useDevices();
  const [picked, setPicked] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState<Place | null>(null);
  if (!state.data) return null;
  const devices = deviceList(state.data);
  const selected = devices.find((d) => d.id === picked) ?? null;
  const shown = selected ? [selected] : devices;
  const total = shown.reduce((n, d) => n + d.projects.length, 0);
  let row = 0;
  return (
    <div className="flex flex-col gap-3" data-testid="workspaces">
      <h3 className="px-1 text-xs font-semibold tracking-wider text-muted-foreground uppercase">Devices</h3>
      {/* Edge to edge: the strip scrolls under the page's margins (only when the cards don't fit). */}
      <div
        className="-mx-2.5 flex gap-2.5 overflow-x-auto px-2.5 pb-1 [scrollbar-width:none]"
        data-testid="workspace-devices"
      >
        {devices.map((d, i) => (
          <DeviceCard
            key={d.id}
            device={d}
            index={i}
            selected={selected?.id === d.id}
            onClick={() => setPicked((p) => (p === d.id ? null : d.id))}
          />
        ))}
      </div>
      <h3 className="mt-2 px-1 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
        {selected ? `Workspaces on ${selected.name}` : 'Workspaces'}
      </h3>
      {total === 0 ? (
        <div className="flex flex-col gap-2.5" data-testid="no-workspaces">
          <p className="px-1 text-sm text-muted-foreground">
            No workspaces yet. Allow a project folder on your PC, then start a chat in it here:
          </p>
          <TerminalGuide
            steps={[
              {
                command: String.raw`pocket-agent projects add C:\work\my-app`,
                output: String.raw`Allowed: C:\work\my-app`,
              },
            ]}
          />
        </div>
      ) : (
        <div className="flex flex-col">
          {shown.map((d) =>
            d.projects.length === 0 ? null : (
              <div key={d.id} className="mb-1.5">
                {!selected && devices.length > 1 && (
                  <p className="mb-0.5 ml-1 text-xs text-muted-foreground">{d.name}</p>
                )}
                {d.projects.map((p) => (
                  <FolderRow
                    key={p.path}
                    folder={p}
                    index={row++}
                    hint="Shows the folders inside it, or opens it in a new chat"
                    onClick={() => setBrowsing({ ...p, deviceId: d.id })}
                  />
                ))}
              </div>
            ),
          )}
        </div>
      )}
      <NewSessionDialog
        open={!!browsing}
        onOpenChange={(o) => !o && setBrowsing(null)}
        start={browsing ?? undefined}
      />
    </div>
  );
}
