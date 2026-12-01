'use client';

import Image from 'next/image';
import { Check, ChevronDown, RotateCw } from 'lucide-react';
import { AgentLogo, agentBackdrop, agentInk } from '@/components/agents/agent-logos';
import { Count, Phone, Stage, type Act } from './kit';
import { useStageLook } from './look';
import './home.css';

// The Android usage widget, as the app draws it (apps/mobile/src/widget/usage-widget.tsx): the
// agent shown as a select (its mark, its name, a chevron), a refresh button, then what that agent
// reports: Claude Code's and Codex's limits as meters with when they reset (past 75% amber, past
// 90% red), OpenCode's week of cost and tokens; an agent that shares nothing says so. The loop
// opens on Claude Code, taps the select, picks Codex, then OpenCode, then Claude Code again, so it
// ends on the picture it began with.

type AgentId = 'claude-code' | 'codex' | 'opencode' | 'cursor' | 'copilot' | 'antigravity';

type W = {
  agent: AgentId;
  open: boolean;
  refreshing: boolean;
};

const START: W = { agent: 'claude-code', open: false, refreshing: false };
const POSTER: W = START;

type Meter = { label: string; value: number; reset: string };
type AgentView = {
  id: AgentId;
  name: string;
  plan?: string;
  meters?: Meter[];
  stats?: { label: string; value: string }[];
};

// Every agent Pocket Agent runs, in the widget's order (Claude Code first, then the others found).
const AGENTS: AgentView[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    plan: 'Max 5x',
    meters: [
      { label: 'Session (5hr)', value: 81, reset: 'Resets at 11:09 PM' },
      { label: 'Weekly (7 day)', value: 34, reset: 'Resets Fri, Nov 27 at 1:29 AM' },
      { label: 'Opus limit', value: 19, reset: 'Resets Mon, Nov 30 at 9:00 AM' },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    plan: 'ChatGPT Plus',
    meters: [
      { label: '5-hour', value: 46, reset: 'Resets at 10:40 PM' },
      { label: 'Weekly', value: 92, reset: 'Resets Sat, Nov 28 at 8:15 AM' },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    stats: [
      { label: 'Cost (7 days)', value: '$4.12' },
      { label: 'Tokens (7 days)', value: '1.2M in · 310K out' },
      { label: 'Sessions (7 days)', value: '18' },
    ],
  },
  { id: 'cursor', name: 'Cursor' },
  { id: 'copilot', name: 'GitHub Copilot' },
  { id: 'antigravity', name: 'Antigravity' },
];
const byId = (id: AgentId) => AGENTS.find((a) => a.id === id)!;

/** What an agent reports, in a few words, for its line in the open select. */
function summary(a: AgentView): string {
  const m = a.meters?.[0];
  if (m) return `${m.label} · ${m.value}%`;
  const s = a.stats?.[0];
  if (s) return `${s.label} · ${s.value}`;
  return 'No usage reported';
}

/** Opens the select, then picks an agent from it: the widget refreshes into that agent. */
async function pick(a: Act<W>, id: AgentId) {
  await a.click({ at: 'agent-select', x: 0.5, y: 0.5 });
  await a.set({ open: true });
  await a.wait(900);
  await a.click({ at: `agent-${id}`, x: 0.4, y: 0.5 });
  await a.set({ open: false, agent: id, refreshing: true });
  await a.wait(450);
  await a.set({ refreshing: false });
}

async function script(a: Act<W>) {
  await a.wait(1800);
  await pick(a, 'codex');
  await a.wait(2200);
  await pick(a, 'opencode');
  await a.wait(2200);
  await pick(a, 'claude-code');
  await a.wait(1600);
}

function tone(v: number) {
  return v >= 90 ? 'danger' : v >= 75 ? 'warning' : 'primary';
}

function MeterRow({ m, loaded }: { m: Meter; loaded: boolean }) {
  const value = loaded ? m.value : 0;
  return (
    <div className="pa-w-meter">
      <div className="pa-w-row">
        <span className="pa-w-label">{m.label}</span>
        <span className="pa-w-value">
          <Count value={value} format={(n) => `${Math.round(n)}%`} />
        </span>
      </div>
      <div className="pa-w-track">
        <div
          className="pa-w-fill"
          data-tone={tone(m.value)}
          style={{ transform: `scaleX(${value / 100})` }}
        />
      </div>
      <div className="pa-w-reset">{m.reset}</div>
    </div>
  );
}

/** An agent's mark on its round backdrop, as the widget draws it. */
function Mark({ id, size }: { id: AgentId; size: number }) {
  return (
    <span
      className="pa-w-mark agent-ink"
      style={{ ...agentInk(id), backgroundColor: agentBackdrop(id), width: size, height: size }}
    >
      <AgentLogo provider={id} className="pa-w-mark-logo" />
    </span>
  );
}

/** The widget as the app draws it, showing `s.agent`; with `s.open`, the select's list instead. */
function UsageWidget({ dark, s }: { dark: boolean; s: W }) {
  const agent = byId(s.agent);
  const loaded = !s.refreshing;
  const empty = !agent.meters?.length && !agent.stats?.length;
  return (
    <div className="pa-w" data-dark={dark || undefined}>
      <div className="pa-w-head">
        <span className="pa-w-select" data-target="agent-select" data-open={s.open || undefined}>
          <Mark id={agent.id} size={26} />
          <span className="pa-w-select-name">{agent.name}</span>
          <ChevronDown className="pa-w-chev" size={16} strokeWidth={2.4} aria-hidden />
        </span>
        <span className="pa-w-refresh" data-spinning={s.refreshing || undefined}>
          <RotateCw size={18} strokeWidth={2.2} aria-hidden />
        </span>
      </div>
      {s.open ? (
        <ul className="pa-w-list">
          {AGENTS.map((a) => (
            <li
              key={a.id}
              className="pa-w-item"
              data-on={a.id === s.agent || undefined}
              data-target={`agent-${a.id}`}
            >
              <Mark id={a.id} size={28} />
              <span className="pa-w-item-text">
                <span className="pa-w-item-name">{a.name}</span>
                <span className="pa-w-item-sub">{summary(a)}</span>
              </span>
              {a.id === s.agent && <Check className="pa-w-item-check" size={18} strokeWidth={2.6} />}
            </li>
          ))}
        </ul>
      ) : (
        <div key={agent.id} className="pa-w-body">
          {agent.plan && <div className="pa-w-plan-line">{agent.plan}</div>}
          {agent.meters?.map((m) => (
            <MeterRow key={m.label} m={m} loaded={loaded} />
          ))}
          {agent.stats?.map((st) => (
            <div key={st.label} className="pa-w-stat">
              <span>{st.label}</span>
              <span>{st.value}</span>
            </div>
          ))}
          {empty && (
            <div className="pa-w-empty">
              <div>No usage reported</div>
              <span>{agent.name} doesn’t share its usage with Pocket Agent.</span>
            </div>
          )}
        </div>
      )}
      <div className="pa-w-foot">
        <span>Studio-PC</span>
        <span className="pa-w-updated" data-fresh={loaded || undefined}>
          <span className="pa-w-upd pa-w-upd--old">Updating…</span>
          <span className="pa-w-upd pa-w-upd--new">Updated just now</span>
        </span>
      </div>
    </div>
  );
}

export function WidgetDemo() {
  const look = useStageLook();
  const dark = look.theme === 'dark';
  return (
    <Stage
      width={380}
      height={700}
      initial={START}
      poster={POSTER}
      script={script}
      cursor={{ style: 'touch', at: { x: 220, y: 620 } }}
      className="pa-feat pa-feat--widget"
      {...look}
    >
      {(s) => (
        <Phone
          width={344}
          screenHeight={820}
          frame="android"
          dark
          wallpaper="linear-gradient(160deg, #f2a36f 0%, #c8562a 55%, #6d2a1a 100%)"
          className="pa-phone"
        >
          <div className="pa-home">
            <div className="pa-glance">
              <div className="pa-glance-day">Thu, Nov 26</div>
              <div className="pa-glance-sub">24°C · Clear</div>
            </div>

            {/* Pocket Agent on the home screen */}
            <div className="pa-appicon">
              <Image src="/icons/icon-192.png" alt="" width={60} height={60} />
              <span>Pocket Agent</span>
            </div>

            {/* The widget in place */}
            <div className="pa-spot" style={{ top: 118, left: 20 }}>
              <div className="pa-spot-widget" data-placed>
                <UsageWidget dark={dark} s={s} />
              </div>
            </div>
          </div>
        </Phone>
      )}
    </Stage>
  );
}
