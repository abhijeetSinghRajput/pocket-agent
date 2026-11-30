'use client';

import { agentProduct, installGuide, pcAgents, timeAgo, type PcAgent } from '@pocket-agent/core';
import {
  INSTALL_AGENT_VERSION,
  isInstallable,
  versionBelow,
  type DeviceDto,
  type ProviderId,
} from '@pocket-agent/protocol';
import {
  ChevronRight,
  Download,
  ExternalLink,
  Laptop,
  LoaderCircle,
  MonitorOff,
  UserRound,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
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

/** The PC is offline: when it was last seen, and the way to its device page. Not an error. */
function OfflineCard({ device: d }: { device: DeviceDto }) {
  const seen = d.lastHeartbeatAt ? `Last seen ${timeAgo(d.lastHeartbeatAt)}` : 'Never connected';
  return (
    <Link
      href="/devices"
      data-testid="pc-offline"
      className="flex items-center gap-3 rounded-2xl bg-card p-4 transition-transform active:scale-[0.98]"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex items-center gap-2.5 text-[15px] font-semibold">
          <MonitorOff className="size-5 shrink-0 text-warning" aria-hidden />
          <span className="truncate">Your PC is offline</span>
        </p>
        <p className="truncate text-sm text-muted-foreground">{seen}</p>
      </div>
      <ChevronRight className="size-5 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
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
}: {
  agents: PcAgent[];
  /** These agents aren't on the PC: each gets Install. */
  missing?: {
    offline: boolean;
    installing: (p: ProviderId) => boolean;
    error: (p: ProviderId) => string | undefined;
    onInstall: (p: ProviderId) => void;
  };
}) {
  return (
    <ul className="divide-y overflow-hidden rounded-2xl bg-card">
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

/** One PC: its name, how many agents are ready, then its agents and, apart, the ones it doesn't have. */
function PcCard({ device: d }: { device: DeviceDto }) {
  const online = d.status === 'Online';
  const all = pcAgents(d);
  const agents = all.filter((a) => a.state !== 'missing').sort((x, y) => ORDER[x.state] - ORDER[y.state]);
  const missing = all.filter((a) => a.state === 'missing');
  const ready = all.filter((a) => a.state === 'ready').length;
  const [asking, setAsking] = useState<ProviderId | null>(null);
  const installs = useInstalls();
  return (
    <section className="flex flex-col gap-2.5" aria-label={d.name}>
      <div className="flex items-center gap-2 px-1">
        <Laptop className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="truncate text-xs font-semibold tracking-wider text-muted-foreground uppercase">
          {d.name}
        </h2>
        <span className="flex-1" />
        <span className="text-xs text-muted-foreground">
          {ready} of {all.length} ready
        </span>
      </div>
      {!online && <OfflineCard device={d} />}
      {agents.length > 0 && <AgentList agents={agents} />}
      {missing.length > 0 && (
        <>
          <div className="mt-1.5">
            <LabelSeparator label="Not installed" />
          </div>
          <AgentList
            agents={missing}
            missing={{
              offline: !online,
              installing: (p) => installs.isInstalling(d.id, p),
              error: (p) => installs.error(d.id, p),
              onInstall: setAsking,
            }}
          />
          {!online && (
            <p className="text-center text-xs text-muted-foreground">
              PC is offline. Reconnect your PC to install agents.
            </p>
          )}
          <InstallSheet
            provider={asking}
            device={d}
            onClose={() => setAsking(null)}
            onInstall={(p) => void installs.install(d.id, p)}
          />
        </>
      )}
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
  const pcs = (devices ?? []).filter((d) => d.status !== 'Revoked');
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
      {pcs.map((d) => (
        <PcCard key={d.id} device={d} />
      ))}
    </>
  );
}
