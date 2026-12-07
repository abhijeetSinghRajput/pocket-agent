'use client';

import { ArrowLeft, Bot, ChevronRight, Folder, Info, Plus, Search } from 'lucide-react';
import { Camera, Caret, Collapse, Phone, Prompt, Stage, States, Window, type Act, type Rect } from './kit';
import type { ProviderId } from '@pocket-agent/protocol';
import type { ReactNode } from 'react';
import { AgentLogo, AGENT_LOGOS } from '@/components/agents/agent-logos';
import { useStageLook } from './look';
import './home.css';

// Starting a chat in any folder, as it is done: the PC says which folders the phone may open
// (`pocket-agent folders`: home and every drive, not system or hidden folders), and on the phone
// New chat lists Home and the drives; tapping goes into a drive, then a folder, and "Open in chat"
// starts there. Words as the app and the CLI say them
// (apps/mobile/src/features/sessions/new-chat-sheet.tsx, apps/local-agent/src/cli.ts).

const COMMAND = 'pocket-agent folders';

type View = 'top' | 'drive' | 'work';

type F = {
  /** New chat was tapped: its sheet is up over the chats. */
  sheet: boolean;
  /** Where the phone's sheet is: the PC's folders, inside D:, or inside D:\work. */
  view: View;
  cmd: string;
  /** The command ran: the PC's answer. */
  ran: boolean;
  /** Where the eye belongs now: that device shows in full, the other steps back. */
  focus: 'pc' | 'phone' | 'both';
  /** The camera: pushed in on this (New chat, as it is tapped), or null for the whole scene. */
  zoom: Rect | null;
};

const START: F = { sheet: false, view: 'top', cmd: '', ran: false, focus: 'pc', zoom: null };
const POSTER: F = { sheet: true, view: 'work', cmd: COMMAND, ran: true, focus: 'both', zoom: null };

/** Where the finger rests when a loop starts (and ends). */
const REST = { wide: { x: 600, y: 560 }, compact: { x: 320, y: 500 } };

/** How long the camera takes to move in or back out. */
const CAMERA = 1000;

async function script(a: Act<F>) {
  await a.wait(600);
  // On the PC: which folders the phone may open
  await a.type('cmd', COMMAND, { interval: 45 });
  await a.wait(300);
  await a.set({ ran: true });
  await a.wait(1400);
  // On the phone: the camera moves in on New chat, it is tapped, its sheet rises, the camera pulls back
  await a.set({ focus: 'phone' });
  await a.wait(300);
  await a.set({ zoom: a.rect('new-chat', { layout: true }) });
  await a.wait(CAMERA + 100);
  await a.click({ at: 'new-chat', x: 0.5, y: 0.5 });
  await a.set({ sheet: true });
  await a.wait(500);
  await a.set({ zoom: null });
  await a.wait(CAMERA);
  // Into the D: drive, then a folder on it
  await a.click({ at: 'row-d', x: 0.4, y: 0.5 });
  await a.set({ view: 'drive' });
  await a.wait(1100);
  await a.click({ at: 'row-work', x: 0.4, y: 0.5 });
  await a.set({ view: 'work' });
  await a.wait(1300);
  await a.click({ at: 'open-in-chat', x: 0.5, y: 0.5 });
  await a.wait(1600);
  // Back the way it came: the sheet closes over the chats, the terminal erases its command.
  await a.set({ sheet: false });
  await a.wait(500);
  await a.snap({ view: 'top' });
  await a.set({ ran: false, focus: 'pc' });
  await a.wait(350);
  for (let n = COMMAND.length - 2; n > 0; n -= 2) {
    a.put({ cmd: COMMAND.slice(0, n) });
    await a.wait(14);
  }
  await a.set({ cmd: '' });
  // The finger goes back where each loop starts.
  await a.move(REST, { duration: 600 });
  await a.wait(300);
}

function Terminal({ s }: { s: F }) {
  return (
    <Window
      chrome="terminal"
      lights="grey"
      title="PowerShell — Studio-PC"
      className="pa-f-term pa-dimmable"
      data-dim={s.focus === 'phone' || undefined}
    >
      <Prompt path="~">pocket-agent status</Prompt>
      <div>
        <span className="ok">✓</span> Online <span className="dim">· Studio-PC</span>
      </div>
      <Prompt path="~" className="pa-f-the-cmd">
        {s.cmd}
        {!s.ran && <Caret still={s.cmd.length > 0 && s.cmd.length < COMMAND.length} />}
      </Prompt>
      <Collapse open={s.ran}>
        <div>
          <span className="pa-f-allowed">All folders</span>: home and every drive, except system folders
          (Windows, Program Files, AppData) and hidden ones.
        </div>
      </Collapse>
      <Collapse open={s.ran}>
        <Prompt path="~">
          <Caret />
        </Prompt>
      </Collapse>
    </Window>
  );
}

function FolderRow({
  name,
  path,
  sub,
  target,
}: {
  name: string;
  path?: string;
  sub?: string;
  target?: string;
}) {
  return (
    <div className="pa-f-row" data-target={target}>
      <Folder className="pa-f-folder" size={34} strokeWidth={1.2} aria-hidden />
      <div className="pa-f-text">
        <div className="pa-f-name">{name}</div>
        {path && <div className="pa-f-path">{path}</div>}
        {sub && <div className="pa-f-sub">{sub}</div>}
      </div>
      <ChevronRight size={18} className="pa-f-chev" aria-hidden />
    </div>
  );
}

function TopView() {
  return (
    <div className="pa-f-view">
      <div className="pa-f-title">New chat</div>
      <div className="pa-f-desc">Pick a folder on your PC. Claude Code starts there.</div>
      <div className="pa-f-over">
        Folders on Studio-PC <Info size={14} strokeWidth={2.2} aria-hidden />
      </div>
      <FolderRow name="Home" path={String.raw`C:\Users\you`} sub="Browse folders inside" />
      <FolderRow name="C:" path={'C:\\'} sub="Browse folders inside" />
      <FolderRow name="D:" path={'D:\\'} sub="Browse folders inside" target="row-d" />
    </div>
  );
}

function Inside({ name, path, children }: { name: string; path: string; children: ReactNode }) {
  return (
    <div className="pa-f-view">
      <div className="pa-f-head">
        <ArrowLeft size={22} strokeWidth={2.2} aria-hidden />
        <div className="pa-f-text">
          <div className="pa-f-title pa-f-title-sm">{name}</div>
          <div className="pa-f-path">{path}</div>
        </div>
      </div>
      <div className="pa-f-list">{children}</div>
      <div className="pa-f-primary" data-target="open-in-chat">
        Open in chat
      </div>
    </div>
  );
}

/**
 * The chats already on the phone, behind the sheet: one per agent Pocket Agent connects to, some
 * working, some waiting on you, some finished (the states the app's chat list shows).
 */
// Words and colours from the app's chat list (apps/mobile/src/features/sessions/badges.tsx).
type ChatState = 'running' | 'permission' | 'input' | 'ended';
const CHATS: { agent: ProviderId; folder: string; last: string; time: string; state: ChatState }[] = [
  {
    agent: 'antigravity',
    folder: 'my-app',
    last: 'Use the logo from the brand kit',
    time: '1:16 AM',
    state: 'running',
  },
  {
    agent: 'claude-code',
    folder: 'my-app',
    last: 'Fix the failing login test',
    time: '1:15 AM',
    state: 'permission',
  },
  {
    agent: 'codex',
    folder: 'projects',
    last: 'Add rate limits to the API',
    time: '12:58 AM',
    state: 'input',
  },
  {
    agent: 'cursor',
    folder: 'projects',
    last: 'Refactor the settings page',
    time: '12:40 AM',
    state: 'running',
  },
  { agent: 'copilot', folder: 'my-app', last: 'Tests for the CSV parser', time: 'Yesterday', state: 'ended' },
  { agent: 'opencode', folder: 'projects', last: 'Update the README', time: 'Yesterday', state: 'ended' },
];
const STATE_LABEL: Record<ChatState, string> = {
  running: 'Running',
  permission: 'Needs permission',
  input: 'Waiting for input',
  ended: 'Ended',
};

/** The phone: the chats, and New chat's sheet rising over them (the chats dim under it). */
function Screen({ s }: { s: F }) {
  return (
    <div className="pa-f-screen" data-sheet={s.sheet || undefined}>
      <div className="pa-f-behind" aria-hidden>
        <div className="pa-f-behind-head">
          <span className="pa-f-behind-title">Chats</span>
          <span className="pa-f-newchat" data-target="new-chat">
            <Plus size={16} strokeWidth={2.6} aria-hidden /> New chat
          </span>
        </div>
        <div className="pa-f-tabs">
          <span>Active</span>
          <span data-on="">All</span>
          <span>Archived</span>
        </div>
        <div className="pa-f-search">
          <Search size={15} strokeWidth={2.2} aria-hidden /> Search
        </div>
        {CHATS.map((chat) => (
          <div key={chat.agent} className="pa-f-chat" data-state={chat.state}>
            <span
              className="pa-f-chat-avatar"
              style={{
                background:
                  AGENT_LOGOS[chat.agent].tile ??
                  `color-mix(in srgb, ${AGENT_LOGOS[chat.agent].hex} 16%, #f4efe9)`,
              }}
            >
              <AgentLogo provider={chat.agent} className="pa-f-chat-logo" />
              <span className="pa-f-chat-dot" />
            </span>
            <span className="pa-f-chat-text">
              <span className="pa-f-chat-line">
                <span className="pa-f-chat-title">{chat.folder}</span>
                <span className="pa-f-chat-time">{chat.time}</span>
              </span>
              <span className="pa-f-chat-last">{chat.last}</span>
              <span className="pa-f-chat-line pa-f-chat-meta">
                <span className="pa-f-chat-state">{STATE_LABEL[chat.state]}</span>
                <span className="pa-f-chat-pc">
                  <Bot size={11} strokeWidth={2.4} aria-hidden />
                </span>
                Studio-PC
              </span>
            </span>
          </div>
        ))}
      </div>
      <div className="pa-f-sheet">
        <span className="pa-f-handle" />
        <States
          align="start"
          value={s.view}
          states={{
            top: <TopView />,
            drive: (
              <Inside name="D:" path={'D:\\'}>
                <FolderRow name="games" />
                <FolderRow name="photos" />
                <FolderRow name="work" target="row-work" />
              </Inside>
            ),
            work: (
              <Inside name="work" path={String.raw`D:\work`}>
                <FolderRow name="api" />
                <FolderRow name="my-app" />
                <FolderRow name="website" />
              </Inside>
            ),
          }}
          className="pa-f-views"
        />
      </div>
    </div>
  );
}

export function FolderDemo() {
  const look = useStageLook();
  return (
    <Stage
      width={660}
      height={600}
      compact={{ below: 560, width: 358, height: 530 }}
      initial={START}
      poster={POSTER}
      script={script}
      cursor={{ style: 'touch', at: REST }}
      className="pa-folders"
      {...look}
    >
      {(s, _rect, layout) => (
        <Camera focus={s.zoom} max={1.9} duration={CAMERA} feather={0} className="pa-f-camera">
          <div className="pa-f-stage" data-layout={layout}>
            <Terminal s={s} />
            <Phone
              width={layout === 'compact' ? 250 : 290}
              screenHeight={820}
              frame="android"
              className="pa-f-phone pa-dimmable"
              data-dim={s.focus === 'pc' || undefined}
            >
              <Screen s={s} />
            </Phone>
          </div>
        </Camera>
      )}
    </Stage>
  );
}
