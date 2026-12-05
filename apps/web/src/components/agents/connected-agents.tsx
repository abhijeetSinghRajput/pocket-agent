'use client';

import { agentProduct, deviceList, installGuide, pcAgents, timeAgo, type PcAgent } from '@pocket-agent/core';
import {
  INSTALL_AGENT_VERSION,
  isInstallable,
  versionBelow,
  type DeviceDto,
  type ProviderId,
} from '@pocket-agent/protocol';
import {
  ChevronDown,
  Download,
  ExternalLink,
  Laptop,
  LoaderCircle,
  MonitorOff,
  UserRound,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { AgentLogo, agentBackdrop, agentInk } from '@/components/agents/agent-logos';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CommandLine } from '@/components/ui/command-line';
import { CopyButton } from '@/components/ui/copy-button';
import { Sheet } from '@/components/ui/sheet';
import { useInstalls } from '@/lib/use-installs';
import { cn } from '@/lib/utils';

// As in the app (apps/mobile/src/features/agents/connected-agents.tsx): only a state that needs
// something gets a pill; ready says nothing, and "Not installed" is the separator above those agents,
// each with an Install button (the steps are in a sheet, not repeated down the list).
const TONE: Partial<Record<PcAgent['state'], 'warning'>> = { 'signed-out': 'warning', update: 'warning' };
// Ready ones first, then the ones a sign-in or update away.
const ORDER: Record<PcAgent['state'], number> = { ready: 0, 'signed-out': 1, update: 2, missing: 3 };

/** A label between two wavy hairlines, like a chat's "Today". */
export function LabelSeparator({ label }: { label: string }) {
  return (
    <div role="heading" aria-level={3} className="flex items-center gap-3 py-1">
      <span aria-hidden className="wavy-rule flex-1" />
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span aria-hidden className="wavy-rule flex-1" />
    </div>
  );
}

/**
 * Installing an agent the PC doesn't have. Where the PC can do it (an agent with a command-line
 * installer, a PC agent new enough): what it will run, and the button that runs it there.
 * Otherwise (Antigravity's download page, an older PC agent): the steps to do it on the PC.
 */
function InstallSheet({
  provider,
  device: d,
  onClose,
  onInstall,
}: {
  provider: ProviderId | null;
  device: DeviceDto;
  onClose: () => void;
  onInstall: (p: ProviderId) => void;
}) {
  // Kept through the closing animation, when `provider` is already null.
  const [shown, setShown] = useState(provider);
  if (provider && provider !== shown) setShown(provider);
  const p = provider ?? shown;
  if (!p) return null;
  const name = agentProduct(p);
  const g = installGuide(p, d.platform);
  const oldPc = versionBelow(d.agentVersion, INSTALL_AGENT_VERSION);
  const auto = isInstallable(p) && !oldPc && !!g.command;
  const guide = (
    <Button variant={auto ? 'ghost' : 'outline'} asChild>
      <a href={g.link} target="_blank" rel="noreferrer">
        <ExternalLink aria-hidden />
        Open install guide
      </a>
    </Button>
  );
  return (
    <Sheet
      open={!!provider}
      onOpenChange={(o) => !o && onClose()}
      title={`Install ${name}`}
      description={auto ? `On ${d.name}, with ${name}’s own installer.` : 'On your PC, then come back here.'}
      testId="install-sheet"
    >
      {auto ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Pocket Agent runs this on the PC</p>
            <CommandLine command={g.command!} />
          </div>
          <p className="text-xs text-muted-foreground">
            {`It takes a minute or two. ${name} shows up with your agents when it’s done; then sign in to it on the PC (${g.signIn}).`}
          </p>
          <Button
            data-testid="install-confirm"
            onClick={() => {
              onInstall(p);
              onClose();
            }}
          >
            <Download aria-hidden />
            Install on PC
          </Button>
          {guide}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {oldPc && isInstallable(p) && (
            <p className="text-xs text-muted-foreground">
              {`Update Pocket Agent on the PC (pocket-agent update) to install ${name} from here. Until then:`}
            </p>
          )}
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">
              {g.command ? '1. Run this in a terminal on the PC' : `1. Download ${name} on the PC`}
            </p>
            <CommandLine command={g.command ?? g.link} />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">2. Sign in</p>
            <CommandLine command={g.signIn} />
          </div>
          <p className="text-xs text-muted-foreground">
            It shows up here by itself once it’s installed. Installed it already and still not here? Run this
            on the PC to see why:
          </p>
          <CommandLine command="pocket-agent doctor" />
          {guide}
        </div>
      )}
    </Sheet>
  );
}

/** An agent the PC doesn't have: its mark and name, muted, and Install (Installing… while it runs). */
function MissingRow({
  agent: a,
  installing,
  offline,
  error,
  onInstall,
}: {
  agent: PcAgent;
  installing: boolean;
  offline: boolean;
  /** Why the last try didn't work. */
  error: string | undefined;
  onInstall: () => void;
}) {
  const name = agentProduct(a.provider);
  return (
    <li data-testid={`connected-${a.provider}`} className="flex flex-col gap-2 px-4 py-3">
      <div className="flex items-center gap-3">
        <div
          aria-label={`${name}: ${installing ? 'installing' : a.detail}.`}
          className="flex min-w-0 flex-1 items-center gap-3 opacity-50"
        >
          <span
            data-mark-big={a.provider}
            className="agent-ink grid size-10 shrink-0 place-items-center rounded-full"
            style={{ ...agentInk(a.provider), backgroundColor: agentBackdrop(a.provider) }}
          >
            <AgentLogo provider={a.provider} className="size-[22px]" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold">{name}</p>
            <p className="truncate text-xs text-muted-foreground">
              {installing ? 'Installing on this PC…' : a.detail}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={onInstall}
          disabled={offline || installing}
          aria-busy={installing}
          data-testid={`install-${a.provider}`}
        >
          {installing ? <LoaderCircle className="animate-spin" aria-hidden /> : <Download aria-hidden />}
          {installing ? 'Installing…' : 'Install'}
        </Button>
      </div>
      {error && !installing && (
        <p role="alert" className="ml-[52px] text-xs text-warning">
          {error}
        </p>
      )}
    </li>
  );
}

/** One agent on a PC: its mark, name, account, where it stands, and the command that fixes it. */
function AgentRow({ agent: a }: { agent: PcAgent }) {
  const name = agentProduct(a.provider);
  const tone = TONE[a.state];
  return (
    <li
      data-testid={`connected-${a.provider}`}
      aria-label={`${name}: ${a.label}.${a.account ? ` Signed in as ${a.account}.` : ''} ${a.detail}`}
      className="flex flex-col gap-2.5 px-4 py-3.5"
    >
      <div className="flex items-center gap-3">
        {/* An agent you can't chat with right now is muted; its pill and fix stay readable. */}
        <div className={cn('flex min-w-0 flex-1 items-center gap-3', a.state !== 'ready' && 'opacity-50')}>
          <span
            data-mark-big={a.provider}
            className="agent-ink grid size-10 shrink-0 place-items-center rounded-full"
            style={{ ...agentInk(a.provider), backgroundColor: agentBackdrop(a.provider) }}
          >
            <AgentLogo provider={a.provider} className="size-[22px]" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold">{name}</p>
            {a.account && (
              <p className="mt-px flex items-center gap-1.5 text-sm font-medium">
                <UserRound className="size-3 shrink-0 text-muted-foreground" strokeWidth={2.4} aria-hidden />
                <span className="truncate" data-testid={`account-${a.provider}`}>
                  {a.account}
                </span>
              </p>
            )}
            <p className="line-clamp-2 text-xs text-muted-foreground">{a.detail}</p>
          </div>
        </div>
        {tone && (
          <Badge variant={tone} className="border-0">
            {a.label}
          </Badge>
        )}
      </div>
      {a.command && (
        <div className="ml-[52px] flex items-center gap-2 rounded-lg bg-muted pl-3">
          <code className="flex-1 truncate text-xs">{a.command}</code>
          <CopyButton value={a.command} label={`Copy ${a.command}`} className="size-[34px]" />
        </div>
      )}
    </li>
  );
}

function AgentList({
  agents,
  missing,
  flat = false,
}: {
  agents: PcAgent[];
  /** Part of the card it sits in (the PC's open card): no card of its own. */
  flat?: boolean;
  /** These agents aren't on the PC: each gets Install. */
  missing?: {
    offline: boolean;
    installing: (p: ProviderId) => boolean;
    error: (p: ProviderId) => string | undefined;
    onInstall: (p: ProviderId) => void;
  };
}) {
  return (
    <ul className={cn('divide-y overflow-hidden', flat ? 'border-t' : 'rounded-2xl bg-card')}>
      {agents.map((a) =>
        missing ? (
          <MissingRow
            key={a.provider}
            agent={a}
            offline={missing.offline}
            installing={missing.installing(a.provider)}
            error={missing.error(a.provider)}
            onInstall={() => missing.onInstall(a.provider)}
          />
        ) : (
          <AgentRow key={a.provider} agent={a} />
        ),
      )}
    </ul>
  );
}

/**
 * One PC as an accordion, as in the app: closed, its name, whether it is online, how many agents
 * are ready and all of their marks (the ones it can't chat with yet muted); clicked, it slides open
 * on its agents, and under a separator the ones it doesn't have, each with Install.
 */
function PcCard({ device: d, startOpen }: { device: DeviceDto; startOpen: boolean }) {
  const online = d.status === 'Online';
  const all = pcAgents(d);
  const agents = all.filter((a) => a.state !== 'missing').sort((x, y) => ORDER[x.state] - ORDER[y.state]);
  const missing = all.filter((a) => a.state === 'missing');
  // The closed card shows the marks in the order the open one lists them (installed first, by state).
  const shownMarks = [...agents, ...missing];
  const ready = all.filter((a) => a.state === 'ready').length;
  const [asking, setAsking] = useState<ProviderId | null>(null);
  const installs = useInstalls();
  const [open, setOpen] = useState(startOpen);
  // The marks' morph: each small mark flies and grows into its agent's mark in the list when the
  // card opens, and back when it closes. Copies fly (outside the card, never clipped) while the
  // real marks they land on stay hidden.
  const card = useRef<HTMLElement>(null);
  const flight = useRef<{ from: Map<string, { box: DOMRect; opacity: number }>; to: 'big' | 'small' } | null>(
    null,
  );
  const marks = (kind: 'big' | 'small') =>
    [...(card.current?.querySelectorAll<HTMLElement>(`[data-mark-${kind}]`) ?? [])].map((el) => ({
      el,
      key: el.dataset[kind === 'big' ? 'markBig' : 'markSmall']!,
    }));
  /** How see-through a mark looks where it sits (its own and its parents' opacity). */
  const opacityOf = (el: HTMLElement) => {
    let o = 1;
    for (let n: HTMLElement | null = el; n && n !== card.current; n = n.parentElement)
      o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  const toggle = () => {
    if (card.current && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const kind = open ? 'big' : 'small';
      flight.current = {
        from: new Map(
          marks(kind).map(({ el, key }) => [
            key,
            { box: el.getBoundingClientRect(), opacity: opacityOf(el) },
          ]),
        ),
        to: open ? 'small' : 'big',
      };
    }
    setOpen((o) => !o);
  };
  useLayoutEffect(() => {
    const f = flight.current;
    flight.current = null;
    if (!f) return;
    for (const { el, key } of marks(f.to)) {
      const from = f.from.get(key);
      const to = el.getBoundingClientRect();
      if (!from || !to.width) continue;
      const fade = opacityOf(el);
      const copy = el.cloneNode(true) as HTMLElement;
      copy.removeAttribute(`data-mark-${f.to}`);
      Object.assign(copy.style, {
        position: 'fixed',
        left: `${to.left}px`,
        top: `${to.top}px`,
        width: `${to.width}px`,
        height: `${to.height}px`,
        margin: '0',
        zIndex: '60',
        pointerEvents: 'none',
        transformOrigin: 'top left',
      });
      document.body.appendChild(copy);
      el.style.visibility = 'hidden';
      const s = from.box.width / to.width;
      const run = copy.animate(
        [
          {
            transform: `translate(${from.box.left - to.left}px, ${from.box.top - to.top}px) scale(${s})`,
            opacity: from.opacity,
          },
          { transform: 'none', opacity: fade },
        ],
        { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
      const land = () => {
        copy.remove();
        el.style.visibility = '';
      };
      run.onfinish = land;
      run.oncancel = land;
    }
  }, [open]);
  const seen = d.lastHeartbeatAt ? `last seen ${timeAgo(d.lastHeartbeatAt)}` : 'never connected';
  const status = online ? `Online · ${ready} of ${all.length} ready` : `Offline · ${seen}`;
  const panel = `pc-${d.id}-agents`;
  return (
    <section
      ref={card}
      className="overflow-hidden rounded-2xl bg-card"
      aria-label={d.name}
      data-testid={`pc-${d.id}`}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        data-testid="pc-card-toggle"
        onClick={toggle}
        className="flex w-full flex-col gap-3 px-4 py-3.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        <span className="flex w-full items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Laptop className="size-5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold">{d.name}</span>
            <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {online ? (
                <span className="size-[7px] shrink-0 rounded-full bg-success" aria-hidden />
              ) : (
                <MonitorOff className="size-3.5 shrink-0 text-warning" aria-hidden />
              )}
              <span className="truncate">{status}</span>
            </span>
          </span>
          <ChevronDown
            className={cn(
              'size-5 shrink-0 text-muted-foreground transition-transform duration-300 ease-(--ease-out)',
              open && 'rotate-180',
            )}
            aria-hidden
          />
        </span>
        {/* Every agent at a glance: the ones it can chat with now in colour, the rest muted. */}
        {!open && (
          <span className="ml-[52px] flex flex-wrap gap-2" aria-hidden>
            {shownMarks.map((a) => (
              <span
                key={a.provider}
                data-mark-small={a.provider}
                className={cn(
                  'agent-ink grid size-[30px] place-items-center rounded-full transition-opacity',
                  !(a.state === 'ready' && online) && 'opacity-30',
                )}
                style={{ ...agentInk(a.provider), backgroundColor: agentBackdrop(a.provider) }}
              >
                <AgentLogo provider={a.provider} className="size-[17px]" />
              </span>
            ))}
          </span>
        )}
      </button>
      {/* Slides open and closed (its height eases between none and all of it). */}
      <div
        id={panel}
        className={cn(
          'grid transition-[grid-template-rows] duration-300 ease-(--ease-out)',
          open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
        inert={!open}
      >
        <div className="min-h-0 overflow-hidden">
          {agents.length > 0 && <AgentList agents={agents} flat />}
          {missing.length > 0 && (
            <div className="border-t bg-muted/30">
              <div className="px-4 pt-2.5">
                <LabelSeparator label="Not installed" />
              </div>
              <AgentList
                agents={missing}
                flat
                missing={{
                  offline: !online,
                  installing: (p) => installs.isInstalling(d.id, p),
                  error: (p) => installs.error(d.id, p),
                  onInstall: setAsking,
                }}
              />
              {!online && (
                <p className="px-4 pb-3.5 text-center text-xs text-muted-foreground">
                  PC is offline. Reconnect your PC to install agents.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      <InstallSheet
        provider={asking}
        device={d}
        onClose={() => setAsking(null)}
        onInstall={(p) => void installs.install(d.id, p)}
      />
    </section>
  );
}

/**
 * The coding agents on your PCs: which are ready to chat, which are signed out or need an update
 * (with the command that fixes it, to run on the PC), and which aren't installed.
 */
export function ConnectedAgents({
  devices,
  loading,
  error,
}: {
  devices: DeviceDto[] | null | undefined;
  loading: boolean;
  error: string | null;
}) {
  // Revoked PCs left out; online ones first (as on Devices).
  const pcs = deviceList(devices ?? []);
  if (loading)
    return (
      <div aria-busy="true" className="flex flex-col gap-2.5">
        <div className="h-3.5 w-30 animate-pulse rounded bg-muted" />
        <div className="h-80 animate-pulse rounded-2xl bg-muted" />
      </div>
    );
  return (
    <>
      {error && (
        <p role="alert" className="rounded-xl bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </p>
      )}
      {!error && !pcs.length && (
        <div data-testid="no-connected-pcs" className="flex flex-col items-center gap-2 py-12 text-center">
          <Laptop className="size-8 text-muted-foreground" aria-hidden />
          <p className="font-semibold">No PC connected</p>
          <p className="text-sm text-muted-foreground">
            Connect your PC in Devices, and the coding agents on it show up here.
          </p>
        </div>
      )}
      {/* One PC: open. Several: closed, each opens on a click (online ones first). */}
      {pcs.map((d) => (
        <PcCard key={d.id} device={d} startOpen={pcs.length === 1} />
      ))}
    </>
  );
}
