'use client';

import {
  ArrowLeft,
  ArrowUp,
  Bell,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleUser,
  ClipboardCheck,
  Clock,
  Copy,
  Laptop,
  Lock,
  Mail,
  MessageCircle,
  Mic,
  MonitorSmartphone,
  Plug,
  Plus,
  Search,
  Send,
  Sparkles,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { ProviderId } from '@pocket-agent/protocol';
import Image from 'next/image';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AgentLogo } from '@/components/agents/agent-logos';
import { Pip } from '@/components/ui/pip';
import { cn } from '@/lib/utils';
import { brandMarks } from './kit/brands';
import './app-screens.css';

// The Android app's screens, drawn in code and acting out what they do (made-up data; the app's own
// layout, colours and words, from apps/mobile/src/features). Each is a 360 × 763 picture; whoever
// shows it scales it. A screen plays only while `active`; otherwise it holds one still step.

export type ScreenProps = { active: boolean };

// ───────────── Playing ─────────────

const REDUCED = '(prefers-reduced-motion: reduce)';
const onReduced = (cb: () => void) => {
  const m = window.matchMedia(REDUCED);
  m.addEventListener('change', cb);
  return () => m.removeEventListener('change', cb);
};
const useReducedMotion = () =>
  useSyncExternalStore(
    onReduced,
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );

/**
 * The step a screen is at: each holds for its duration (ms), then the next, round and round. Not
 * playing (or with reduced motion): `rest`, the step that tells the story in one still picture.
 */
export function useSteps(active: boolean, durations: readonly number[], rest = durations.length - 1) {
  const reduced = useReducedMotion();
  const [step, setStep] = useState(0);
  const playing = active && !reduced;
  useEffect(() => {
    if (!playing) return;
    const t = setTimeout(() => setStep((s) => (s + 1) % durations.length), durations[step]);
    return () => clearTimeout(t);
  }, [playing, step, durations]);
  // From the top the next time it plays.
  useEffect(() => {
    if (!playing) return;
    return () => setStep(0);
  }, [playing]);
  return { step: playing ? step : rest, playing };
}

/** `text` typed letter by letter while `on`; whole otherwise. */
function Typed({ text, on }: { text: string; on: boolean }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setN((x) => Math.min(text.length, x + 1)), 32);
    return () => {
      clearInterval(t);
      setN(0);
    };
  }, [on, text]);
  return (
    <>
      {on ? text.slice(0, n) : text}
      {on && <i className="am-caret" />}
    </>
  );
}

// ───────────── Pieces ─────────────

type Tone = 'primary' | 'success' | 'warning' | 'muted';

/** Opens to its content's height, or folds away. */
function Show({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <div className="am-show" data-on={on || undefined}>
      <div>{children}</div>
    </div>
  );
}

const Spin = ({ tone = 'primary' }: { tone?: Tone }) => <i className={`am-spin am-${tone}`} />;
const Dot = ({ tone, size = 8 }: { tone: Tone; size?: number }) => (
  <i className={`am-dot am-${tone}`} style={{ width: size, height: size }} />
);

const BRANDS = {
  gmail: brandMarks.gmail.light,
  calendar: brandMarks['google-calendar'].light,
  notion: brandMarks.notion.light,
  github: brandMarks.github.light,
  vercel: brandMarks.vercel.light,
};
type BrandId = keyof typeof BRANDS;
function Brand({ id, size = 24 }: { id: BrandId; size?: number }) {
  return (
    <span className="am-brand" style={{ width: size, height: size, borderRadius: size * 0.28 }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a small local SVG */}
      <img src={BRANDS[id]} alt="" draggable={false} />
    </span>
  );
}

/** The account's photo. */
const Me = ({ size = 24 }: { size?: number }) => (
  <Image
    src="/people/abhijeet.webp"
    alt=""
    width={size}
    height={size}
    className="am-avatar"
    draggable={false}
  />
);

function Agent({ id, size }: { id: ProviderId; size: number }) {
  return (
    <span className={`am-agent am-agent--${id}`} style={{ width: size, height: size }}>
      <span style={{ width: size * 0.54, height: size * 0.54 }}>
        <AgentLogo provider={id} className="size-full" />
      </span>
    </span>
  );
}

const TABS: [string, LucideIcon | null][] = [
  ['Chats', MessageCircle],
  ['Agents', null],
  ['MCP', Plug],
  ['Devices', MonitorSmartphone],
];
function TabBar({ at }: { at: string }) {
  return (
    <div className="am-tabs">
      {TABS.map(([label, Icon]) => (
        <span key={label} data-on={label === at || undefined}>
          <b>{Icon ? <Icon size={22} /> : <i className="am-bot" />}</b>
          {label}
        </span>
      ))}
      <span data-on={at === 'Profile' || undefined}>
        <b>
          <Me />
        </b>
        Profile
      </span>
    </div>
  );
}

function Nav({
  title,
  sub,
  icon,
  right,
}: {
  title: string;
  sub?: ReactNode;
  icon?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <div className="am-nav">
      <span className="am-round">
        <ArrowLeft size={20} />
      </span>
      {icon}
      <div className="am-grow">
        <div className="am-h3">{title}</div>
        {sub && <div className="am-cap">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

function Frame({ children, chat = false }: { children: ReactNode; chat?: boolean }) {
  return (
    <div className={cn('am dark', chat && 'am--chat')}>
      <div className="am-status">
        <span>9:41</span>
        <i className="am-hole" />
        <i className="am-battery" />
      </div>
      {children}
    </div>
  );
}

function Btn({
  children,
  icon: Icon,
  kind = 'primary',
  press = false,
  off = false,
  className,
}: {
  children: ReactNode;
  icon?: LucideIcon;
  kind?: 'primary' | 'secondary' | 'text';
  press?: boolean;
  off?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn('am-btn am-tap', `am-btn--${kind}`, className)}
      data-press={press || undefined}
      data-off={off || undefined}
    >
      {Icon && <Icon size={18} />}
      {children}
    </span>
  );
}

function Composer({ children, send = false }: { children?: ReactNode; send?: boolean }) {
  return (
    <div className="am-composer">
      <div className={cn('am-composer-text', !children && 'am-mute')}>
        {children ?? 'Continue this session…'}
      </div>
      <div className="am-composer-row">
        <span className="am-sq">
          <Plus size={20} />
        </span>
        <span className="am-composer-opt">
          <Zap size={14} /> Mode
        </span>
        <span className="am-composer-opt">
          Model <ChevronDown size={14} />
        </span>
        <span className="am-grow" />
        <span className="am-sq">
          <Mic size={18} />
        </span>
        <span
          className="am-sq am-sq--send am-tap"
          data-off={!children || undefined}
          data-press={send || undefined}
        >
          <ArrowUp size={18} strokeWidth={2.5} />
        </span>
      </div>
    </div>
  );
}

function ChatNav({ name, sub }: { name: string; sub: string }) {
  return (
    <Nav
      title={name}
      sub={sub}
      icon={<Agent id="claude-code" size={38} />}
      right={
        <span className="am-pill">
          <Dot tone="success" size={7} /> Week 24%
        </span>
      }
    />
  );
}

const Bubble = ({ children }: { children: ReactNode }) => (
  <div className="am-bubble-row">
    <div className="am-bubble">{children}</div>
    <div className="am-sent">
      9:41 AM <CheckCheck size={14} />
    </div>
  </div>
);

/** A line of the agent's work: a spinner while it runs, then a tick. */
function Work({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <div className="am-work">
      {busy ? <Spin /> : <Check size={16} className="am-c-success" />}
      <span>{children}</span>
      {!busy && <ChevronRight size={15} />}
    </div>
  );
}

// ───────────── Chats ─────────────

const CHATS = [2200, 2000, 2200, 2600];
const CHAT_LINES = [
  'Editing login.tsx…',
  'Running the tests…',
  'Asks: push to main?',
  'Done. All 42 tests pass.',
];
export function ChatsScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, CHATS);
  const asks = s === 2;
  const drafting = s < 2;
  const rows: [ProviderId, string, string, string][] = [
    [
      'codex',
      'release-notes',
      drafting ? 'Reading the last 30 commits…' : 'Draft is ready to review',
      drafting ? 'Now' : '1 min',
    ],
    ['cursor', 'landing-page', 'Hero image is 60% smaller now', '9:12 AM'],
    ['claude-code', 'api-server', 'Added rate limits to /login', '8:47 AM'],
    ['opencode', 'dotfiles', 'Session ended', 'Yesterday'],
    ['copilot', 'mobile-app', 'Fixed the crash on rotate', 'Yesterday'],
    ['antigravity', 'data-import', 'CSV parser handles quotes', 'Yesterday'],
  ];
  return (
    <Frame>
      <div className="am-head">
        <Image src="/icons/logo-64.png" alt="" width={32} height={32} />
        <span className="am-h1 am-grow">Pocket Agent</span>
        <span className="am-round am-badge-host">
          <Bell size={20} />
          <i className="am-count" data-on={asks || undefined}>
            1
          </i>
        </span>
      </div>
      <div className="am-pad am-stack" style={{ gap: 10 }}>
        <div className="am-seg">
          <span>Active</span>
          <span data-on>All</span>
          <span>Archived</span>
        </div>
        <div className="am-search">
          <Search size={17} /> Search
        </div>
        <div className="am-card am-list">
          <div className="am-row" data-lit={asks || undefined}>
            <Agent id="claude-code" size={44} />
            <div className="am-grow">
              <div className="am-line">
                <b>my-app</b>
                <span
                  className={cn('am-when', asks ? 'am-c-warning' : drafting ? 'am-c-primary' : 'am-mute')}
                >
                  Now
                </span>
              </div>
              <div className="am-line">
                <span key={s} className="am-small am-ellipsis am-swap">
                  {CHAT_LINES[s]}
                </span>
                <i className="am-count am-count--warn" data-on={asks || undefined}>
                  1
                </i>
              </div>
            </div>
          </div>
          {rows.map(([id, name, text, at]) => (
            <div className="am-row" key={name}>
              <Agent id={id} size={44} />
              <div className="am-grow">
                <div className="am-line">
                  <b>{name}</b>
                  <span className={cn('am-when', at === 'Now' ? 'am-c-primary' : 'am-mute')}>{at}</span>
                </div>
                <div key={text} className="am-small am-mute am-ellipsis am-swap">
                  {text}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      <span className="am-fab">
        <Plus size={26} />
      </span>
      <TabBar at="Chats" />
    </Frame>
  );
}

// ───────────── A question ─────────────

const QUESTION = [1300, 1900, 900, 700, 1700, 2600];
const OPTIONS = [
  ['Publish it (Recommended)', 'Tests pass. A crash at start rolls back by itself.'],
  ['Not yet', 'Keep it on main for the next release.'],
  ['Other', 'Type your own answer'],
] as const;
export function QuestionScreen({ active }: ScreenProps) {
  const { step: s, playing } = useSteps(active, QUESTION, 1);
  const open = s >= 1 && s <= 3;
  const picked = s >= 2;
  return (
    <Frame chat>
      <ChatNav name="my-app" sub="84k tokens" />
      <div className="am-thread">
        <Bubble>Fix the photo viewer flicker and ship it</Bubble>
        <Work busy={false}>Edited 2 files</Work>
        <Work busy={s === 0}>{s === 0 ? 'Running the tests…' : 'Ran the tests · 42 passed'}</Work>
        <p>The flicker came from measuring the image twice. It’s fixed and the tests pass.</p>
        <Show on={s >= 4}>
          <div className="am-answer">
            <span className="am-cap">Publish the update to phones?</span>
            <b>Publish it</b>
          </div>
          <Work busy={s === 4}>{s === 4 ? 'Publishing…' : 'Published 2.8.1'}</Work>
        </Show>
        <Show on={s >= 5}>
          <p>Version 2.8.1 is live.</p>
        </Show>
      </div>
      <Composer />
      <div className="am-sheet" data-on={open || undefined}>
        <div className="am-line am-ask">
          <Pip size={32} face="curious" live={playing && open} />
          <span className="am-over am-c-primary am-grow">Publish</span>
          <Clock size={15} className="am-c-primary" />
          <span className="am-small">
            <b>9:{58 - Math.min(s, 3)}</b> <span className="am-mute">left</span>
          </span>
        </div>
        <div className="am-h3">Publish the update to phones?</div>
        <div className="am-card am-list">
          {OPTIONS.map(([title, detail], i) => (
            <div className="am-row am-tap" key={title} data-press={(i === 0 && s === 2) || undefined}>
              <div className="am-grow">
                <b>{title}</b>
                <div className="am-cap">{detail}</div>
              </div>
              <i className="am-radio" data-on={(i === 0 && picked) || undefined} />
            </div>
          ))}
        </div>
        <div className="am-btns">
          <Btn kind="secondary">Skip</Btn>
          <Btn className="am-grow" icon={Send} off={!picked} press={s === 3}>
            {picked ? 'Send answer' : 'Choose an answer'}
          </Btn>
        </div>
      </div>
    </Frame>
  );
}

// ───────────── Workflows ─────────────

/** The run line on a workflow's card: the last run, now, and the next one (as run-timeline.tsx). */
function RunLine({
  at,
  tone,
  spin = false,
  last,
  when,
  next,
}: {
  at: number;
  tone: Tone;
  spin?: boolean;
  last: string;
  when: string;
  next: string;
}) {
  return (
    <div>
      <div className="am-run">
        <i className={`am-run-fill am-${tone}`} style={{ transform: `scaleX(${at})` }} />
        <span className="am-run-now" style={{ transform: `translateX(${at * 100}%)` }}>
          <i />
        </span>
        <span className="am-run-start">{spin ? <Spin tone={tone} /> : <Dot tone={tone} size={14} />}</span>
        <i className="am-run-end" />
      </div>
      <div className="am-line am-run-words">
        <div>
          <b className={`am-small am-c-${tone}`}>{last}</b>
          <div className="am-small am-mute">{when}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <b className="am-small">Next run</b>
          <div className="am-small am-mute">{next}</div>
        </div>
      </div>
    </div>
  );
}

function WorkflowCard({
  name,
  rev,
  running,
  children,
}: {
  name: string;
  rev: number;
  running: boolean;
  children: ReactNode;
}) {
  return (
    <div className="am-card am-flow">
      <div className="am-h3 am-flow-name">{name}</div>
      <div className="am-line">
        <span className="am-small am-mute am-line" style={{ gap: 6 }}>
          <AgentLogo provider="claude-code" className="size-4" /> Claude · Revision {rev}
        </span>
        <span className={`am-small am-line am-c-${running ? 'primary' : 'success'}`} style={{ gap: 6 }}>
          {running ? <Spin /> : <Dot tone="success" size={7} />}
          <b>{running ? 'Running' : 'Active'}</b>
        </span>
      </div>
      <hr />
      {children}
    </div>
  );
}

const WorkflowFoot = () => (
  <div className="am-foot">
    <Btn icon={Sparkles}>Create with AI</Btn>
    <Btn kind="text">Build manually</Btn>
  </div>
);

const PcLine = () => (
  <div className="am-line am-small">
    <span className="am-line" style={{ gap: 8 }}>
      <Dot tone="success" /> <b>Studio-PC online</b>
    </span>
    <span className="am-mute">Synced just now</span>
  </div>
);

const Asks = () => (
  <span className="am-round">
    <ClipboardCheck size={20} />
  </span>
);

const FLOWS = [1500, 1300, 3200, 3400];
export function WorkflowsScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, FLOWS, 2);
  const running = s === 2;
  return (
    <Frame>
      <Nav title="Workflows" right={<Asks />} />
      <div className="am-pad am-stack" style={{ gap: 12, paddingTop: 16 }}>
        <PcLine />
        <WorkflowCard name="Morning inbox" rev={2} running={running}>
          <RunLine
            at={s === 0 ? 0.86 : s === 1 ? 0.95 : 0.06}
            tone={running ? 'primary' : 'success'}
            spin={running}
            last={running ? 'Running' : 'Succeeded'}
            when={running ? 'Started just now' : s === 3 ? 'Just now' : '23 hours ago'}
            next={s === 0 ? 'In 1 minute' : s === 1 ? 'Now' : 'In 24 hours'}
          />
        </WorkflowCard>
        <WorkflowCard name="Weekly release notes" rev={4} running={false}>
          <RunLine at={0.42} tone="success" last="Succeeded" when="3 days ago" next="In 4 days" />
        </WorkflowCard>
        <WorkflowCard name="Overdue invoices" rev={1} running={false}>
          <RunLine at={0.66} tone="success" last="Succeeded" when="16 hours ago" next="In 8 hours" />
        </WorkflowCard>
      </div>
      <WorkflowFoot />
    </Frame>
  );
}

// ───────────── A run ─────────────

const RUN = [900, 1300, 1300, 1300, 1200, 3200];
const RUN_APPS: [BrandId | null, string, string[]][] = [
  ['gmail', 'Gmail', ['Search threads', 'Read thread  ×6', 'Label thread  ×4']],
  ['calendar', 'Google Calendar', ['Create event  ×2']],
  ['notion', 'Notion', ['Create page']],
  [null, 'Claude', ['Reported its result']],
];
export function RunScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, RUN);
  const done = s === 5;
  return (
    <Frame>
      <Nav title="Morning inbox" />
      <div className="am-pad am-stack" style={{ gap: 16, paddingTop: 16 }}>
        <div className="am-card am-flow">
          <div
            className={`am-h2 am-line am-c-${done ? 'success' : 'primary'}`}
            style={{ justifyContent: 'flex-start' }}
          >
            {!done && <Spin />}
            {done ? 'Succeeded' : 'Running'}
          </div>
          <hr />
          <div className="am-line am-small">
            <span className="am-mute">Started</span> 9:00 AM
          </div>
          <div className="am-line am-small">
            <span className="am-mute">Trigger</span> Schedule
          </div>
          <div className="am-line am-small">
            <span className="am-mute">Agent</span>
            <span className="am-line" style={{ gap: 6 }}>
              <AgentLogo provider="claude-code" className="size-4" /> Claude
            </span>
          </div>
        </div>
        <div className="am-over">What happened</div>
        <div className="am-card am-flow am-log">
          <div className="am-point">
            <span>
              <Check size={17} className="am-mute" />
            </span>
            <div className="am-line am-mute">
              Run started <span className="am-cap">9:00 AM</span>
            </div>
          </div>
          {RUN_APPS.map(([brand, name, items], i) => (
            <Show key={name} on={s > i}>
              <div className="am-point">
                <span>
                  {brand ? <Brand id={brand} /> : <AgentLogo provider="claude-code" className="size-6" />}
                </span>
                <div>
                  <b>{name}</b>
                  {items.map((x) => (
                    <div key={x} className="am-small am-point-item">
                      <Check size={14} className="am-mute" /> {x}
                    </div>
                  ))}
                </div>
              </div>
            </Show>
          ))}
          <Show on={done}>
            <div className="am-point">
              <span>
                <CircleCheck size={20} className="am-c-success" />
              </span>
              <div className="am-line">
                <b>Run complete</b> <span className="am-cap">9:01 AM</span>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </Frame>
  );
}

// ───────────── Email ─────────────

const EMAIL = [1200, 1300, 2000, 700, 1300, 2600];
export function EmailScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, EMAIL, 2);
  const sent = s === 5;
  return (
    <Frame chat>
      <ChatNav name="my-app" sub="112k tokens" />
      <div className="am-thread">
        <Bubble>Write a mail about today’s update from the git history</Bubble>
        <Work busy={s === 0}>{s === 0 ? 'Reading the git history…' : 'Ran 2 commands'}</Work>
        <Show on={s >= 1}>
          <p>Here’s a draft from today’s 8 commits.</p>
        </Show>
        <Show on={s >= 2}>
          <div className="am-card am-flow am-email">
            <div className="am-line">
              <span className="am-line" style={{ gap: 8 }}>
                <Mail size={18} className="am-mute" /> <b className="am-small">Email</b>
              </span>
              <span className={cn('am-small am-line', sent ? 'am-c-success' : 'am-mute')} style={{ gap: 6 }}>
                {s === 4 && <Spin />}
                {sent && <Check size={15} />}
                {sent ? 'Sent' : s === 4 ? 'Sending…' : 'Draft'}
              </span>
            </div>
            <div className="am-field">
              <span>To</span> team@example.com
            </div>
            <div className="am-field">
              <span>Subject</span> Today’s update
            </div>
            <hr />
            <p className="am-small">Hi all,</p>
            <p className="am-small">
              Dark mode is live, and the photo viewer no longer flickers. Next up: offline mode.
            </p>
            <div className="am-btns">
              <Btn kind="secondary" icon={Copy} className="am-grow">
                Copy
              </Btn>
              {s < 4 && (
                <Btn icon={Send} className="am-grow" press={s === 3}>
                  Send email
                </Btn>
              )}
            </div>
          </div>
        </Show>
      </div>
      <Composer />
    </Frame>
  );
}

// ───────────── Agents ─────────────

const AGENTS = [1900, 1200, 3000];
const ALL: ProviderId[] = ['claude-code', 'codex', 'antigravity', 'opencode', 'copilot', 'cursor'];
export function AgentsScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, AGENTS, 0);
  const back = s === 2;
  const pcs = [
    { name: 'Studio-PC', on: true, agents: ALL, text: 'Online · 6 of 6 ready' },
    {
      name: 'MacBook',
      on: back,
      agents: ALL.slice(0, 4),
      text: back ? 'Online · 4 of 4 ready' : s === 1 ? 'Connecting…' : 'Offline · last seen 2 hours ago',
    },
    { name: 'Home server', on: true, agents: ALL.slice(0, 2), text: 'Online · 2 of 2 ready' },
  ];
  return (
    <Frame>
      <div className="am-head">
        <div className="am-grow">
          <div className="am-h1">Agents</div>
          <div className="am-cap">7 finished today</div>
        </div>
        <Btn icon={Plus} className="am-btn--sm">
          New chat
        </Btn>
      </div>
      <div className="am-pad am-stack" style={{ gap: 14 }}>
        <div className="am-seg">
          <span data-on>Connected</span>
          <span>Sub-agents</span>
          <span>Finished · 7</span>
        </div>
        {pcs.map((pc) => (
          <div className="am-card am-pc" key={pc.name}>
            <span className="am-tile">
              <Laptop size={20} />
            </span>
            <div className="am-grow">
              <div className="am-line">
                <b className="am-h3">{pc.name}</b>
                <ChevronDown size={18} className="am-mute" />
              </div>
              <div className="am-small am-mute am-line" style={{ gap: 7, justifyContent: 'flex-start' }}>
                {pc.text === 'Connecting…' ? <Spin /> : <Dot tone={pc.on ? 'success' : 'warning'} />}
                {pc.text}
              </div>
              <div className="am-agents" data-on={pc.on || undefined}>
                {pc.agents.map((a, i) => (
                  <span key={a} style={{ transitionDelay: `${i * 60}ms` }}>
                    <Agent id={a} size={32} />
                  </span>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
      <TabBar at="Agents" />
    </Frame>
  );
}

// ───────────── Usage ─────────────

const USAGE = [700, 2800, 700, 2800];
export function UsageScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, USAGE, 1);
  const codex = s >= 2;
  const full = s === 1 || s === 3;
  const bars: [string, number, string][] = codex
    ? [
        ['Session (5hr)', 12, 'Resets at 4:30 PM'],
        ['Weekly (7 day)', 48, 'Resets Monday at 9:00 AM'],
      ]
    : [
        ['Session (5hr)', 31, 'Resets at 2:00 PM'],
        ['Weekly (7 day)', 24, 'Resets Friday at 1:30 AM'],
      ];
  return (
    <Frame>
      <div className="am-head">
        <span className="am-h1">Profile</span>
      </div>
      <div className="am-pad am-stack" style={{ gap: 14 }}>
        <div className="am-card am-pc" style={{ alignItems: 'center' }}>
          <Me size={48} />
          <div>
            <b className="am-h3">Abhijeet Singh Rajput</b>
            <div className="am-cap">abhijeet@example.com</div>
          </div>
        </div>
        <div className="am-card am-flow">
          <div className="am-over">Usage</div>
          <div className="am-btns">
            <span className="am-chip" data-on={!codex || undefined}>
              <AgentLogo provider="claude-code" className="size-5" /> Claude
            </span>
            <span className="am-chip am-tap" data-on={codex || undefined} data-press={s === 2 || undefined}>
              <AgentLogo provider="codex" className="size-5" /> Codex
            </span>
          </div>
          {bars.map(([label, pct, reset]) => (
            <div key={label}>
              <div className="am-line">
                <b className="am-small">{label}</b>
                <span className="am-small">{pct}%</span>
              </div>
              <div className="am-bar">
                <i style={{ transform: `scaleX(${full ? pct / 100 : 0})` }} />
              </div>
              <div className="am-cap">{reset}</div>
            </div>
          ))}
          <div className="am-cap">Studio-PC · Updated 10 seconds ago</div>
        </div>
        <div className="am-card am-flow">
          <div className="am-over">Appearance</div>
          <div className="am-seg">
            <span data-on>System</span>
            <span>Light</span>
            <span>Dark</span>
          </div>
          <div className="am-cap">Follows your phone’s setting.</div>
        </div>
      </div>
      <TabBar at="Profile" />
    </Frame>
  );
}

// ───────────── MCP ─────────────

// Adding Gmail as the app does it: a tap adds it on the PC, Google's sign-in opens in a browser tab, Pocket
// Agent's own page asks before connecting, and the connector's screen opens with its tools.
/** 0 list, 1 tap, 2 Adding…, 3 accounts, 4 tap, 5 access, 6 Continue, 7 confirm, 8 Connect, 9 tools, 10 list. */
const MCP = [1700, 500, 1000, 1700, 600, 2200, 600, 1900, 600, 3000, 3000];
const CONNECTED: [BrandId, string, string, number][] = [
  ['calendar', 'Google Calendar', '1 account', 8],
  ['notion', 'Notion', '1 account', 14],
  ['vercel', 'Vercel', '1 server', 11],
];
const GMAIL_TOOLS = ['Search threads', 'Get thread', 'Create draft', 'Send message', 'Label thread'];

function Connector({
  id,
  name,
  press = false,
  tools,
  children,
}: {
  id: BrandId;
  name: string;
  press?: boolean;
  /** Connected: how many tools it has. */
  tools?: number;
  children: ReactNode;
}) {
  return (
    <div className="am-row am-tap" data-press={press || undefined}>
      <Brand id={id} size={tools ? 34 : 40} />
      <div className="am-grow">
        <b className="am-h3">{name}</b>
        <div className="am-small am-mute am-line" style={{ gap: 7, justifyContent: 'flex-start' }}>
          {children}
        </div>
      </div>
      {tools ? <span className="am-tools">{tools}</span> : <ChevronRight size={18} className="am-mute" />}
    </div>
  );
}

const GoogleMark = () => (
  <svg viewBox="0 0 48 48" width="26" height="26" aria-hidden>
    <path
      fill="#EA4335"
      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
    />
    <path
      fill="#4285F4"
      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
    />
    <path
      fill="#FBBC05"
      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
    />
    <path
      fill="#34A853"
      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
    />
  </svg>
);

/** The browser tab over the app: Google's account list and access page, then Pocket Agent's confirm page. */
function SignInTab({ step: s }: { step: number }) {
  const google = s < 7;
  return (
    <div className="am-tab" data-on={(s >= 3 && s <= 8) || undefined}>
      <div className="am-tab-bar">
        <X size={20} />
        <Lock size={13} className="am-mute" />
        <span className="am-small am-grow">{google ? 'accounts.google.com' : 'Pocket Agent'}</span>
      </div>
      {s <= 4 ? (
        <div className="am-web" key="accounts">
          <GoogleMark />
          <div className="am-web-h">Choose an account</div>
          <p className="am-small">
            to continue to <span className="am-web-link">Pocket Agent</span>
          </p>
          <div className="am-web-list">
            <div className="am-row am-tap" data-press={s === 4 || undefined}>
              <Me size={34} />
              <div>
                <b className="am-small">Abhijeet Singh Rajput</b>
                <div className="am-cap">abhijeet@example.com</div>
              </div>
            </div>
            <div className="am-row">
              <CircleUser size={34} strokeWidth={1.3} className="am-mute" />
              <b className="am-small">Use another account</b>
            </div>
          </div>
        </div>
      ) : google ? (
        <div className="am-web am-swap" key="access">
          <GoogleMark />
          <div className="am-web-h">Pocket Agent wants to access your Google Account</div>
          <span className="am-web-chip">
            <Me /> abhijeet@example.com
          </span>
          <p className="am-small">This will allow Pocket Agent to:</p>
          <div className="am-line am-small" style={{ justifyContent: 'flex-start', gap: 12 }}>
            <Brand id="gmail" size={28} />
            Read, compose and send emails from your Gmail account
          </div>
          <span className="am-grow" />
          <div className="am-btns am-web-btns">
            <span className="am-btn am-web-link">Cancel</span>
            <span className="am-btn am-tap am-web-go" data-press={s === 6 || undefined}>
              Continue
            </span>
          </div>
        </div>
      ) : (
        <div className="am-web am-web--pa am-swap" key="confirm">
          <div className="am-h1">Connect to your PC?</div>
          <p>
            You signed in to <b>Gmail</b>. Pocket Agent will connect it to:
          </p>
          <div className="am-block">
            <div>
              <div className="am-cap">Pocket Agent account</div>
              abhijeet@example.com
            </div>
            <div>
              <div className="am-cap">PC</div>
              Studio-PC
            </div>
          </div>
          <div className="am-btns" style={{ justifyContent: 'center' }}>
            <Btn press={s === 8}>Connect</Btn>
            <Btn kind="secondary">Cancel</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

export function McpScreen({ active }: ScreenProps) {
  const { step: s } = useSteps(active, MCP, 0);
  // Added on the PC, and signed in: its own screen, then back on the list.
  const own = s >= 3 && s <= 9;
  const added = s === 10;
  return (
    <Frame>
      {own ? (
        <div className="am-page am-swap" key="gmail">
          <Nav title="Gmail" sub="Studio-PC" icon={<Brand id="gmail" size={34} />} />
          {s === 9 && (
            <div className="am-pad am-stack am-swap" style={{ gap: 12, paddingTop: 16 }}>
              <div className="am-card am-pc" style={{ alignItems: 'center' }}>
                <Me size={44} />
                <div className="am-grow">
                  <b className="am-h3">Abhijeet Singh Rajput</b>
                  <div className="am-cap">abhijeet@example.com</div>
                </div>
                <span className="am-pill">
                  <Dot tone="success" size={6} /> Connected
                </span>
              </div>
              <div className="am-card am-row" style={{ padding: 15 }}>
                <span className="am-grow">Set all tools</span>
                <span className="am-mute">Ask</span>
                <ChevronRight size={18} className="am-mute" />
              </div>
              <div className="am-card am-list">
                {GMAIL_TOOLS.map((t) => (
                  <div className="am-row" key={t}>
                    <Brand id="gmail" size={30} />
                    <span className="am-grow">{t}</span>
                    <span className="am-c-primary">Ask</span>
                    <ChevronRight size={18} className="am-mute" />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="am-page am-swap" key="list">
          <Nav
            title="MCP"
            sub="Studio-PC"
            right={
              <span className="am-round">
                <Plus size={20} />
              </span>
            }
          />
          <div className="am-pad am-stack" style={{ gap: 10, paddingTop: 16 }}>
            <div className="am-line">
              <span className="am-over">Connected</span>
              <span className="am-cap">{added ? 4 : 3} connectors</span>
            </div>
            <div className="am-card am-list">
              {added && (
                <Connector id="gmail" name="Gmail" tools={12}>
                  <Dot tone="success" /> Connected · 1 account
                </Connector>
              )}
              {CONNECTED.map(([id, name, sub, tools]) => (
                <Connector key={id} id={id} name={name} tools={tools}>
                  <Dot tone="success" /> Connected · {sub}
                </Connector>
              ))}
            </div>
            <div className="am-over" style={{ marginTop: 8 }}>
              Recommended
            </div>
            <div className="am-card am-list">
              {!added && (
                <Connector id="gmail" name="Gmail" press={s === 1}>
                  {s === 2 ? 'Adding…' : 'Verified · tap to connect'}
                </Connector>
              )}
              <Connector id="github" name="GitHub">
                Verified · tap to connect
              </Connector>
            </div>
          </div>
        </div>
      )}
      <SignInTab step={s} />
      <div className="am-note am-note--toast" data-on={s === 9 || undefined}>
        <CircleCheck size={20} className="am-c-success" /> <b className="am-small">Connected to Gmail</b>
      </div>
    </Frame>
  );
}

// ───────────── Making a workflow (the landing page's Workflows section) ─────────────

const ASK =
  'Every day at 9:00 AM, read my Gmail, label what’s important, add dates to Calendar and write a summary in Notion.';
/** 0 typing, 1 Send, 2 Claude sets it up, 3 the review, 4 Approve, 5 scheduled, 6 running, 7 done. */
export const MAKE = [4900, 600, 1900, 2800, 700, 2200, 2400, 3800] as const;

const MAY_DO: [BrandId, string][] = [
  ['gmail', 'Read and label emails'],
  ['calendar', 'Create events'],
  ['notion', 'Create pages'],
];

export function MakeWorkflowScreen({ step: s, playing }: { step: number; playing: boolean }) {
  if (s >= 5)
    return (
      <Frame>
        <div className="am-swap am-page">
          <Nav title="Workflows" right={<Asks />} />
          <div className="am-pad am-stack" style={{ gap: 12, paddingTop: 16 }}>
            <PcLine />
            <WorkflowCard name="Morning inbox" rev={1} running={s === 6}>
              <RunLine
                at={s === 5 ? 0.9 : 0.06}
                tone={s === 5 ? 'muted' : s === 6 ? 'primary' : 'success'}
                spin={s === 6}
                last={s === 5 ? 'Not run yet' : s === 6 ? 'Running' : 'Succeeded'}
                when={s === 5 ? '—' : s === 6 ? 'Started just now' : 'Just now'}
                next={s === 5 ? 'In 1 minute' : 'In 24 hours'}
              />
            </WorkflowCard>
          </div>
          <WorkflowFoot />
          <div className="am-note" data-on={s === 7 || undefined}>
            <Image src="/icons/logo-64.png" alt="" width={36} height={36} />
            <div className="am-grow">
              <b className="am-small">Morning inbox</b>
              <div className="am-small">4 emails labelled, 2 dates added. The summary is in Notion.</div>
            </div>
          </div>
        </div>
      </Frame>
    );
  return (
    <Frame chat>
      <ChatNav name="Home" sub="Studio-PC" />
      <div className="am-thread">
        {s >= 2 && (
          <div className="am-swap am-stack" style={{ gap: 14 }}>
            <Bubble>{ASK}</Bubble>
            <Work busy={s === 2}>{s === 2 ? 'Setting up the workflow…' : 'Created a workflow'}</Work>
          </div>
        )}
      </div>
      <Composer send={s === 1}>{s < 2 ? <Typed text={ASK} on={playing && s === 0} /> : undefined}</Composer>
      <div className="am-sheet" data-on={s >= 3 || undefined}>
        <div className="am-h2">Approve revision 1?</div>
        <div className="am-small am-mute">
          Nothing runs until you approve. Check what it does and what it may do.
        </div>
        <div className="am-block">
          <span className="am-cap">When it runs</span>
          <b className="am-small">Every day at 9:00 AM</b>
        </div>
        <div className="am-block">
          <span className="am-cap">What it may do</span>
          {MAY_DO.map(([id, text]) => (
            <span key={id} className="am-small am-line" style={{ gap: 10, justifyContent: 'flex-start' }}>
              <Brand id={id} size={22} /> {text}
            </span>
          ))}
        </div>
        <Btn press={s === 4}>Approve revision 1</Btn>
        <div className="am-btns">
          <Btn kind="secondary" className="am-grow">
            Reject
          </Btn>
          <Btn kind="secondary" className="am-grow">
            Discard
          </Btn>
        </div>
      </div>
    </Frame>
  );
}
