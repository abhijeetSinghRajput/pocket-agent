import AsyncStorage from '@react-native-async-storage/async-storage';
import { agentName } from '@pocket-agent/core';
import {
  ApprovalListResponse,
  DeviceListResponse,
  SessionListResponse,
  type AgentSessionDto,
  type ApprovalDto,
  type DeviceDto,
  type ProviderId,
} from '@pocket-agent/protocol';
import { API_URL } from '@/lib/api';
import { loadToken } from '@/lib/session';

// ── Usage ─────────────────────────────────────────────────────────────────────────────────────

/** One limit on the widget: its name, how much is used, when it resets. */
export interface UsageMeter {
  label: string;
  percent: number;
  resetsAt: string | null;
}

/** One agent's usage, as its PC reported it: limits (meters), plain figures (stats), or neither. */
export interface AgentUsageView {
  provider: ProviderId;
  name: string;
  /** "Max 5x", "ChatGPT Plus". */
  plan: string | null;
  meters: UsageMeter[];
  stats: { label: string; value: string }[];
  /** When the PC read it (null: the agent reports nothing). */
  updatedAt: string | null;
  /** Claude: when the PC's sign-in ends. */
  loginExpiresAt?: string | null;
}

/** What the usage widget shows. Kept on the phone so the widget can draw without the network. */
export type WidgetUsage =
  { state: 'signed-out' } | { state: 'none' } | { state: 'ok'; deviceName: string; agents: AgentUsageView[] };

export const USAGE_WIDGET = 'Usage';
const KEY = 'pocket-agent.widget.usage.v2';
const AGENT_KEY = 'pocket-agent.widget.agent';

/** Every agent on a PC with what it reports: Claude Code first, then the others it found. */
export function agentUsages(d: DeviceDto): AgentUsageView[] {
  const u = d.usage;
  const claudeMeters: UsageMeter[] = u
    ? [
        ...(u.session ? [{ label: 'Session (5hr)', ...u.session }] : []),
        ...(u.weekly ? [{ label: 'Weekly (7 day)', ...u.weekly }] : []),
        ...u.models.map((m) => ({ label: `${m.name} limit`, percent: m.percent, resetsAt: m.resetsAt })),
      ].map((m) => ({ label: m.label, percent: m.percent, resetsAt: m.resetsAt }))
    : [];
  const claude: AgentUsageView = {
    provider: 'claude-code',
    name: agentName('claude-code'),
    plan: u?.plan ?? null,
    meters: claudeMeters,
    stats: [],
    updatedAt: claudeMeters.length ? (u?.updatedAt ?? null) : null,
    loginExpiresAt: u?.loginExpiresAt ?? null,
  };
  const others = d.agents.map((a): AgentUsageView => ({
    provider: a.provider,
    name: agentName(a.provider),
    plan: a.account?.plan ?? null,
    meters: a.usage?.meters ?? [],
    stats: a.usage?.stats ?? [],
    updatedAt: a.usage?.updatedAt ?? null,
  }));
  return [claude, ...others];
}

/** The PC to show: online ones first, then the one heard from last. */
function pickDevice(devices: DeviceDto[]): DeviceDto | undefined {
  return devices
    .filter((d) => d.status !== 'Revoked')
    .sort(
      (a, b) =>
        Number(b.status === 'Online') - Number(a.status === 'Online') ||
        Date.parse(b.lastHeartbeatAt ?? '0') - Date.parse(a.lastHeartbeatAt ?? '0'),
    )[0];
}

export function pickUsage(devices: DeviceDto[]): WidgetUsage {
  const d = pickDevice(devices);
  if (!d) return { state: 'none' };
  return { state: 'ok', deviceName: d.name, agents: agentUsages(d) };
}

export async function saveWidgetUsage(usage: WidgetUsage): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify(usage)).catch(() => undefined);
}

export async function cachedWidgetUsage(): Promise<WidgetUsage> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) return JSON.parse(raw) as WidgetUsage;
  } catch {
    /* fall through */
  }
  return { state: 'none' };
}

/** The agent picked on the widget (its chips); Claude Code until one is picked. */
export async function widgetAgent(): Promise<ProviderId> {
  return ((await AsyncStorage.getItem(AGENT_KEY).catch(() => null)) as ProviderId | null) ?? 'claude-code';
}
export async function setWidgetAgent(p: ProviderId): Promise<void> {
  await AsyncStorage.setItem(AGENT_KEY, p).catch(() => undefined);
}

/** Whether the widget's agent select is open (its list showing). */
const PICKING_KEY = 'pocket-agent.widget.picking';
export async function widgetPicking(): Promise<boolean> {
  return (await AsyncStorage.getItem(PICKING_KEY).catch(() => null)) === '1';
}
export async function setWidgetPicking(open: boolean): Promise<void> {
  await AsyncStorage.setItem(PICKING_KEY, open ? '1' : '0').catch(() => undefined);
}

/** GET with the saved sign-in, for code running without the app's screens. */
async function widgetGet(path: string, signal: AbortSignal): Promise<Response | 'signed-out'> {
  const token = await loadToken();
  if (!token) return 'signed-out';
  const res = await fetch(`${API_URL}${path}`, {
    credentials: 'omit',
    signal,
    headers: { 'x-pocket-agent-client': 'mobile', authorization: `Bearer ${token}` },
  });
  return res.status === 401 ? 'signed-out' : res;
}

/**
 * Fresh usage for the widget, fetched by itself (Android runs this without the app's screens).
 * Falls back to what was last saved when offline or slow.
 */
export async function freshWidgetUsage(timeoutMs = 8000): Promise<WidgetUsage> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await widgetGet('/devices', abort.signal);
    if (res === 'signed-out') {
      const out: WidgetUsage = { state: 'signed-out' };
      await saveWidgetUsage(out);
      return out;
    }
    if (!res.ok) return cachedWidgetUsage();
    const parsed = DeviceListResponse.safeParse(await res.json());
    if (!parsed.success) return cachedWidgetUsage();
    const usage = pickUsage(parsed.data.devices);
    await saveWidgetUsage(usage);
    return usage;
  } catch {
    return cachedWidgetUsage();
  } finally {
    clearTimeout(timer);
  }
}

// ── Activity ──────────────────────────────────────────────────────────────────────────────────

/** A chat on the activity widget: which agent, where, what it is doing. */
export interface ActivityChat {
  id: string;
  provider: ProviderId;
  agent: string;
  project: string;
  status: AgentSessionDto['status'];
  /** Its current task, or its state in words. */
  text: string;
  /** The last message in it (your latest prompt), when there is one. */
  task?: string | null;
  /** Requests in it waiting for your OK (the badge). */
  waiting?: number;
  at: string;
}

export type WidgetActivity =
  { state: 'signed-out' } | { state: 'ok'; chats: ActivityChat[]; approvals: number; updatedAt: string };

export const ACTIVITY_WIDGET = 'Activity';
const ACTIVITY_KEY = 'pocket-agent.widget.activity';

const STATE_TEXT: Partial<Record<AgentSessionDto['status'], string>> = {
  Starting: 'Starting…',
  Running: 'Working…',
  WaitingForInput: 'Waiting for your next message',
  WaitingForPermission: 'Needs your OK',
  Disconnected: 'PC offline',
};

/** Order on the widget: what needs you first, then what is working, then the rest. */
const RANK: Partial<Record<AgentSessionDto['status'], number>> = {
  WaitingForPermission: 0,
  Running: 1,
  Starting: 1,
  WaitingForInput: 2,
};

/** The chats still going (any agent), and how many requests wait for an answer. */
export function pickActivity(
  sessions: AgentSessionDto[],
  approvals: ApprovalDto[],
  now = Date.now(),
): WidgetActivity {
  const chats = sessions
    .filter((s) => !s.endedAt && !s.archived)
    .sort(
      (a, b) =>
        (RANK[a.status] ?? 3) - (RANK[b.status] ?? 3) ||
        Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt),
    )
    .slice(0, 6)
    .map((s): ActivityChat => ({
      id: s.id,
      provider: s.provider,
      agent: agentName(s.provider),
      project: s.projectName,
      status: s.status,
      text:
        (s.status === 'WaitingForPermission' ? STATE_TEXT[s.status] : s.currentTask) ||
        STATE_TEXT[s.status] ||
        '',
      task: s.currentTask,
      waiting: approvals.filter((a) => a.status === 'Pending' && a.sessionId === s.id).length,
      at: s.lastActivityAt,
    }));
  return {
    state: 'ok',
    chats,
    approvals: approvals.filter((a) => a.status === 'Pending').length,
    updatedAt: new Date(now).toISOString(),
  };
}

export async function saveWidgetActivity(a: WidgetActivity): Promise<void> {
  await AsyncStorage.setItem(ACTIVITY_KEY, JSON.stringify(a)).catch(() => undefined);
}

export async function cachedWidgetActivity(): Promise<WidgetActivity | null> {
  try {
    const raw = await AsyncStorage.getItem(ACTIVITY_KEY);
    if (raw) return JSON.parse(raw) as WidgetActivity;
  } catch {
    /* fall through */
  }
  return null;
}

/** Fresh activity for the widget, fetched by itself; the last saved when offline or slow. */
export async function freshWidgetActivity(timeoutMs = 8000): Promise<WidgetActivity | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const [s, a] = await Promise.all([
      widgetGet('/sessions?scope=active', abort.signal),
      widgetGet('/approvals?status=pending', abort.signal),
    ]);
    if (s === 'signed-out' || a === 'signed-out') {
      const out: WidgetActivity = { state: 'signed-out' };
      await saveWidgetActivity(out);
      return out;
    }
    if (!s.ok || !a.ok) return cachedWidgetActivity();
    const sessions = SessionListResponse.safeParse(await s.json());
    const approvals = ApprovalListResponse.safeParse(await a.json());
    if (!sessions.success || !approvals.success) return cachedWidgetActivity();
    const out = pickActivity(sessions.data.sessions, approvals.data.approvals);
    await saveWidgetActivity(out);
    return out;
  } catch {
    return cachedWidgetActivity();
  } finally {
    clearTimeout(timer);
  }
}
