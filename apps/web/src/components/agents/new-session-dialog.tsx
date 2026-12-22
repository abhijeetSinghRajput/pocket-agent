'use client';

import { recentWorkspaces } from '@pocket-agent/core';
import {
  DeviceListResponse,
  FolderListResponse,
  isWithinFolder,
  SessionListResponse,
  type DeviceDto,
} from '@pocket-agent/protocol';
import { ArrowLeft, ChevronRight, FolderOpen, History, Info } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderIcon } from '@/components/agents/folder-icon';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/dialog';
import { TerminalGuide } from '@/components/ui/terminal-guide';
import { ApiClientError, apiRequest } from '@/lib/api';
import { routes } from '@/lib/nav';
import { useLiveRefresh } from '@/lib/live';
import { usePoll } from '@/lib/use-poll';
import { cn } from '@/lib/utils';

type Folder = { name: string; path: string };
/** A folder being browsed, on one PC. */
export type Place = Folder & { deviceId: string };
type Listing =
  { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: FolderListResponse };

/** Where a picked folder opens: a chat that has not started yet (the first message starts it). */
export const newChatHref = (place: Place) => routes.newChat(place);

/** The PCs, shared with every other screen that shows them (one cache entry). */
export function useDevices() {
  const fetcher = useCallback(
    (signal: AbortSignal) => apiRequest('/devices', DeviceListResponse, { signal }).then((r) => r.devices),
    [],
  );
  const poll = usePoll(['devices'], fetcher, 60_000);
  // Live, it doesn't poll: a PC going on or offline refreshes it.
  useLiveRefresh(
    () => void poll.refresh(),
    (e) => e.eventType === 'device.status.changed',
  );
  return poll;
}

function useAllSessions() {
  const fetcher = useCallback(
    (signal: AbortSignal) =>
      apiRequest('/sessions?scope=all', SessionListResponse, { signal }).then((r) => r.sessions),
    [],
  );
  const poll = usePoll(['sessions', 'all'], fetcher, 30_000);
  useLiveRefresh(
    () => void poll.refresh(),
    (e) =>
      e.eventType === 'agent.status.changed' ||
      e.eventType === 'device.status.changed' ||
      (e.eventType === 'agent.event.created' && e.payload.eventType.startsWith('agent.session.')),
  );
  return poll;
}

const backButton =
  'grid size-10 shrink-0 place-items-center rounded-full text-foreground outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50';

/** A PC's section title, with an (i) that says where its workspaces come from. */
function WorkspacesHeader({ device }: { device: DeviceDto }) {
  const [info, setInfo] = useState(false);
  return (
    <div className="mt-1 mb-1">
      <div className="flex items-center gap-0.5">
        <h3 className="truncate text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Folders on {device.name}
        </h3>
        <button
          type="button"
          aria-label="About these folders"
          aria-expanded={info}
          onClick={() => setInfo((v) => !v)}
          data-testid="workspaces-info"
          className="grid size-[30px] shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <Info className="size-4" aria-hidden />
        </button>
      </div>
      {info && (
        <p className="content-in mb-1.5 text-xs text-muted-foreground">
          Your home folder and drives. System and hidden folders aren’t shown. To allow only some folders, run
          pocket-agent folders restrict on the PC.
        </p>
      )}
    </div>
  );
}

const usableDevices = (all: DeviceDto[] | null) =>
  (all ?? []).filter((d) => d.status === 'Online' && d.projects.length > 0);

/**
 * The folders from a PC's top folder (home, a drive, an allowed project) down to `at`, outermost
 * first, so back walks up one parent at a time. Empty when `at` is under none of them.
 */
function trailTo(at: Place, devices: DeviceDto[] | null): Place[] {
  const device = usableDevices(devices).find((d) => d.id === at.deviceId);
  const root = device?.projects
    .filter((p) => isWithinFolder(at.path, p.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!root) return [];
  const sep = at.path.includes('\\') || root.path.includes('\\') ? '\\' : '/';
  const trail: Place[] = [{ name: root.name, path: root.path, deviceId: at.deviceId }];
  let cur = root.path;
  const parts = at.path.slice(root.path.length).split(/[\\/]+/).filter(Boolean);
  parts.forEach((name, i) => {
    cur = i === parts.length - 1 ? at.path : cur.endsWith(sep) ? cur + name : cur + sep + name;
    trail.push({ name, path: cur, deviceId: at.deviceId });
  });
  return trail;
}

/** Each row of a list rising in after the one above it. */
const rise = (index: number) => ({ animationDelay: `${Math.min(index, 10) * 40}ms` });

/**
 * New chat, like a file browser: each PC's home folder and drives (or, if its owner restricted
 * it, the folders they allowed). Clicking a folder
 * opens it (the folders inside it, asked of the PC live); "Open in chat" opens the folder named in
 * the header in a new chat, where the first message starts Claude Code. As in the app.
 */
export function NewSessionDialog({
  open,
  onOpenChange,
  start,
  at,
  onPick,
}: {
  /** Open inside this folder with its parents behind it (back goes up one at a time): the chat's folder. */
  at?: Place | undefined;
  /** Called with the folder picked, just before its new chat opens (to carry what was typed). */
  onPick?: ((place: Place) => void) | undefined;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Open inside this folder (a workspace picked on the Chats page) instead of at the top. */
  start?: Place | undefined;
}) {
  const { state, refresh } = useDevices();
  const sessions = useAllSessions().state.data;
  // Folders opened, deepest last. Empty: the PCs and their projects.
  const [trail, setTrail] = useState<Place[]>([]);
  const [listing, setListing] = useState<Listing>({ status: 'loading' });
  // What each folder held when it was last listed: going back shows it at once.
  const seen = useRef(new Map<string, FolderListResponse>());
  const here = trail.at(-1);

  const devices = state.data;
  // Set up once per opening (the PCs may still be loading when it opens at a folder).
  const placed = useRef(false);

  // Opening: the PCs as they are now, from the top (or inside the folder it was opened on).
  useEffect(() => {
    if (!open) {
      placed.current = false;
      return;
    }
    if (placed.current || (at && devices === null)) return;
    const t = setTimeout(() => {
      placed.current = true;
      setTrail(at ? trailTo(at, devices) : start ? [start] : []);
      seen.current.clear();
      void refresh();
    }, 0);
    return () => clearTimeout(t);
  }, [open, refresh, start, at, devices]);

  // Opening a folder: ask the PC what is inside it.
  useEffect(() => {
    if (!here) return;
    const key = `${here.deviceId}|${here.path}`;
    let live = true;
    const t = setTimeout(() => {
      const known = seen.current.get(key);
      setListing(known ? { status: 'ready', data: known } : { status: 'loading' });
      apiRequest(
        `/devices/${here.deviceId}/folders?path=${encodeURIComponent(here.path)}`,
        FolderListResponse,
      )
        .then((data) => {
          seen.current.set(key, data);
          if (live) setListing({ status: 'ready', data });
        })
        .catch((err: Error) => {
          if (!live) return;
          // Gone from the PC (deleted, renamed): show its parent instead, and so on up.
          if (err instanceof ApiClientError && err.code === 'folder_not_found') {
            seen.current.delete(key);
            setTrail((t) => (t.at(-1) === here ? t.slice(0, -1) : t));
            return;
          }
          if (!known) setListing({ status: 'error', error: err.message });
        });
    }, 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [here]);

  const usable = usableDevices(devices);
  // Where you chatted lately: one click starts a new chat there.
  const recent = recentWorkspaces(sessions ?? [], devices ?? []);
  const into = (deviceId: string, f: Folder) => setTrail((t) => [...t, { ...f, deviceId }]);
  const up = () => setTrail((t) => t.slice(0, -1));

  // A link (not a push after closing): on a phone, closing gives back the dialog's history step,
  // and a link keeps the step it navigates to.
  const close = () => onOpenChange(false);
  const pick = (place: Place) => {
    onPick?.(place);
    close();
  };

  const header = here ? (
    <div key={`head-${here.path}`} className="content-in -my-1.5 -ml-2 flex items-center gap-2">
      <button type="button" aria-label="Back" onClick={up} data-testid="folder-back" className={backButton}>
        <ArrowLeft className="size-5" aria-hidden />
      </button>
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-lg leading-tight font-semibold">{here.name}</h2>
        <p className="truncate font-mono text-xs text-muted-foreground">{here.path}</p>
      </div>
    </div>
  ) : undefined;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New chat"
      description="Pick a folder on your PC. Claude Code starts there."
      header={header}
    >
      <>
        <div className="relative -mx-1">
          <div
            key={here?.path ?? 'top'}
            className={cn(
              'overflow-y-auto px-1',
              here ? 'max-h-[min(58dvh,30rem)] pb-6' : 'max-h-[min(66dvh,34rem)] pb-2',
            )}
          >
            {here ? (
              listing.status === 'loading' ? (
                <div className="flex flex-col gap-2.5" aria-busy="true">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="h-11 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              ) : listing.status === 'error' ? (
                <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {listing.error}
                </p>
              ) : listing.data.folders.length === 0 ? (
                <div className="content-in flex flex-col items-center gap-2 px-4 py-8 text-center">
                  <FolderOpen className="size-8 text-muted-foreground" aria-hidden />
                  <p className="text-sm font-semibold">No folders inside</p>
                  <p className="text-sm text-muted-foreground">Open this folder in a chat, or go back.</p>
                </div>
              ) : (
                <>
                  {listing.data.folders.map((f, i) => (
                    <FolderRow
                      key={f.path}
                      folder={f}
                      index={i}
                      // Inside a folder: its path is in the header, so each row is just a name.
                      path={false}
                      chevron
                      onClick={() => into(here.deviceId, f)}
                    />
                  ))}
                  {listing.data.truncated && (
                    <p className="mt-2 text-center text-xs text-muted-foreground">
                      Only the first {listing.data.folders.length} folders are shown.
                    </p>
                  )}
                </>
              )
            ) : (
              <>
                {devices === null && !state.error && (
                  <div className="h-28 animate-pulse rounded-2xl bg-muted" aria-busy="true" />
                )}
                {devices === null && state.error && (
                  <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {state.error}
                  </p>
                )}

                {devices !== null && usable.length === 0 && (
                  <div className="flex flex-col gap-2.5 text-sm" data-testid="no-projects">
                    <p className="font-medium">
                      {devices.some((d) => d.status === 'Online')
                        ? 'Update Pocket Agent on your PC to open any folder from here:'
                        : 'Your PC is offline. Start Pocket Agent on it, then try again.'}
                    </p>
                    {devices.some((d) => d.status === 'Online') && (
                      <TerminalGuide steps={[{ command: 'pocket-agent update' }]} />
                    )}
                  </div>
                )}

                {recent.length > 0 && (
                  <section data-testid="recent-workspaces" className="mb-2">
                    <h3 className="mt-1 mb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Recent
                    </h3>
                    {recent.map((w, i) => (
                      <FolderRow
                        key={`${w.deviceId}|${w.path}`}
                        folder={w}
                        index={i}
                        icon="recent"
                        hint={`Starts a new chat here, on ${w.deviceName}`}
                        href={newChatHref(w)}
                        onClick={() => pick(w)}
                      />
                    ))}
                  </section>
                )}

                {usable.map((d) => (
                  <section key={d.id} className="mb-2">
                    <WorkspacesHeader device={d} />
                    {d.projects.map((p, i) => (
                      <FolderRow key={p.path} folder={p} index={i} chevron onClick={() => into(d.id, p)} />
                    ))}
                  </section>
                ))}
              </>
            )}
          </div>
          {here && (
            // The last folders fade out under the button.
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-popover to-transparent"
            />
          )}
        </div>
        {here && (
          <Button asChild size="lg" className="mt-2 w-full rounded-full">
            <Link href={newChatHref(here)} onClick={() => pick(here)} data-testid="open-in-chat">
              Open in chat
            </Link>
          </Button>
        )}
      </>
    </Modal>
  );
}

/** One folder, like a file browser's row: click to open it. */
export function FolderRow({
  folder,
  index,
  onClick,
  href,
  hint = 'Shows the folders inside it',
  icon = 'folder',
  path = true,
  chevron = false,
  subtitle,
}: {
  folder: Folder;
  index: number;
  onClick: () => void;
  /** Opens this address instead (a recent workspace opens straight in a new chat). */
  href?: string;
  hint?: string;
  /** Its full path under the name (left out where the path is already shown above). */
  path?: boolean;
  /** A recent workspace opens straight in a chat: it shows a clock on its folder. */
  icon?: 'folder' | 'recent';
  /** A chevron at the end: it opens to the folders inside. */
  chevron?: boolean;
  /** A line under the path (e.g. "Browse folders inside"). */
  subtitle?: string;
}) {
  const props = {
    'aria-label': icon === 'recent' ? `New chat in ${folder.name}` : `Open ${folder.name}`,
    title: hint,
    onClick,
    'data-testid': 'folder-row',
    style: rise(index),
    className:
      'rise-in flex w-full items-center gap-3.5 rounded-lg px-1 py-[9px] text-left outline-none transition-[background-color,scale] duration-150 hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 active:scale-[0.985]',
  };
  const body = (
    <>
      <span className="relative shrink-0" aria-hidden>
        <FolderIcon path={folder.path} />
        {icon === 'recent' && (
          <span className="absolute -right-[3px] bottom-px rounded-full bg-popover p-[1.5px]">
            <History className="size-[13px] text-foreground" strokeWidth={2.4} />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-medium">{folder.name}</span>
        {path && (
          <span className="block truncate font-mono text-xs text-muted-foreground">{folder.path}</span>
        )}
        {subtitle && <span className="block truncate text-xs text-primary">{subtitle}</span>}
      </span>
      {chevron && <ChevronRight className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />}
    </>
  );
  return href ? (
    <Link href={href} {...props}>
      {body}
    </Link>
  ) : (
    <button type="button" {...props}>
      {body}
    </button>
  );
}
