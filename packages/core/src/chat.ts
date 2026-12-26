import type { AgentEventDto, CommandDto } from '@pocket-agent/protocol';
import { isControl, neverRan } from './commands.js';
import { spanText } from './format.js';
import { AttachmentRefs, WITHDRAWN, type AttachmentRef } from '@pocket-agent/protocol';
import {
  bridgeToolOf,
  isToolPermissionRequest,
  QUIET_NOTE,
  ranInForeground,
  splitActivityBlocks,
} from './activity-blocks.js';
import { outputLinks, outputResult } from './activity-highlights.js';
import type { ExecutionIndicator } from './execution-activity.js';

type P = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Context the editor or Claude Code adds to a prompt; the person never typed it. */
const INJECTED =
  /<(ide_opened_file|ide_selection|ide_diagnostics|system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-message)>[\s\S]*?<\/\1>/g;
/** Prompts that are entirely an automatic event (a background task finishing), not the person. */
const AUTOMATIC = /^\s*<(task-notification|bash-notification)>[\s\S]*<\/\1>\s*$/;

/**
 * What the person actually wrote in a prompt: injected context removed, a slash command shown as
 * typed (`/model opus`). Null when nothing of theirs is left (an automatic notification).
 */
export function cleanPrompt(text: string): string | null {
  if (AUTOMATIC.test(text)) return null;
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return [command[1]!.trim(), args].filter(Boolean).join(' ');
  }
  return text.replace(INJECTED, '').trim();
}

function parsedToolInput(input: unknown): P {
  try {
    return (JSON.parse(str(input)) as P | null) ?? {};
  } catch {
    return {};
  }
}

function targetFromInput(i: P, includeDescription: boolean): string {
  return (
    str(i['command']) ||
    str(i['file_path']) ||
    str(i['pattern']) ||
    str(i['url']) ||
    str(i['query']) ||
    (includeDescription ? str(i['description']) : '') ||
    str(i['notebook_path']) ||
    ''
  );
}

/** The single most useful field of a summarised tool input. */
export function toolTarget(input: unknown): string {
  return targetFromInput(parsedToolInput(input), true);
}

/**
 * What a permission request is about, as shown with Allow/Deny: the command or file, or for
 * Codex's sandbox requests ("Sandbox") the access asked for, one per line.
 */
export function requestTarget(toolName: string, input: unknown): string {
  if (toolName !== 'Sandbox') return toolTarget(input);
  try {
    const i = JSON.parse(str(input)) as P;
    const list = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    return [
      ...(str(i['network']) ? [str(i['network'])] : []),
      ...list(i['write']).map((p) => `Write: ${p}`),
      ...list(i['read']).map((p) => `Read: ${p}`),
    ].join('\n');
  } catch {
    return '';
  }
}

export const PERMISSION_OUTCOME: Record<string, string> = {
  local: 'Answered on the PC',
  remote: 'Answered in Pocket Agent',
  auto_denied: 'Denied automatically — no approval channel yet',
  timeout: 'Timed out',
  cancelled: 'Cancelled',
};

export interface AskedQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
}

export function parseQuestions(input: string): AskedQuestion[] {
  try {
    const raw = (JSON.parse(input) as P)['questions'];
    if (!Array.isArray(raw)) return [];
    return raw.map((q: P) => ({
      question: str(q['question']),
      header: str(q['header']),
      multiSelect: q['multiSelect'] === true,
      options: Array.isArray(q['options'])
        ? q['options'].map((o: P) => ({ label: str(o['label']), description: str(o['description']) }))
        : [],
    }));
  } catch {
    return [];
  }
}

function parseAnswers(output: string): Record<string, string> {
  try {
    const a = (JSON.parse(output) as P)['answers'];
    return a && typeof a === 'object'
      ? Object.fromEntries(Object.entries(a as P).map(([k, v]) => [k, str(v)]))
      : {};
  } catch {
    return {};
  }
}

export type ToolState = 'running' | 'done' | 'failed';

/** Tokens a turn (or a chat) used: input newly sent (cache reads left out), and output. */
export interface TurnTokens {
  input: number;
  output: number;
}

/** "12.4k tokens": a count of tokens, short (one decimal under 100 of a unit). */
export function tokensText(n: number): string {
  const units: [number, string][] = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'k'],
  ];
  const round = (v: number) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  let short = `${n}`;
  for (let i = units.length - 1; i >= 0; i--) {
    const [size, unit] = units[i]!;
    if (n < size) break;
    const v = round(n / size);
    // 999,999 rounds to 1000k: that is 1M.
    short = v >= 1000 && i > 0 ? `${round(n / units[i - 1]![0])}${units[i - 1]![1]}` : `${v}${unit}`;
  }
  return `${short} ${n === 1 ? 'token' : 'tokens'}`;
}

export type ChatItem =
  | {
      kind: 'user';
      key: string;
      at: string;
      text: string;
      /** Set when the message was sent from Pocket Agent (carries its delivery status). */
      command?: CommandDto;
      /** The PC's echo of a message sent from the app: the command it ran (PC agents from 3.16.2). */
      commandId?: string;
      /** Photos/PDFs sent with it (from the app, or attached in the editor). */
      attachments?: AttachmentRef[];
      /**
       * Files still uploading from this phone (sent before they finished): shown in the bubble
       * with their progress; the message goes once they are all stored.
       */
      uploading?: { key: string; name: string; mime: string; size: number; uri: string; progress: number }[];
      /**
       * Sent from this app and not confirmed by the server yet ('sending'), kept on the phone
       * until the connection or the PC is back ('waiting': it goes by itself), or not sent at
       * all ('failed': it can be sent again). Absent for everything the server knows.
       */
      local?: 'sending' | 'waiting' | 'failed';
    }
  | {
      kind: 'assistant';
      key: string;
      at: string;
      text: string;
      /** Still being written (M10's draft): drawn as it streams in. */
      live?: boolean;
      /** On a turn's last reply: the tokens the turn used (input without cache reads, output). */
      tokens?: TurnTokens;
    }
  | {
      kind: 'tool';
      key: string;
      at: string;
      toolName: string;
      target: string;
      state: ToolState;
      output: string;
      /** Summarised tool input as sent by the PC (JSON). */
      input: string;
      /** When it finished (or failed); absent while it runs. */
      endedAt?: string;
    }
  | {
      kind: 'question';
      key: string;
      at: string;
      /** Empty when the PC's Local Agent is too old to send the question text. */
      questions: AskedQuestion[];
      /** Question text -> the answer given on the PC. */
      answers: Record<string, string>;
      state: ToolState;
      /** The tool call's id: the phone's approval for this question has it as its request id. */
      toolUseId?: string;
    }
  | {
      kind: 'permission';
      key: string;
      at: string;
      toolName: string;
      target: string;
      /** Human-readable reason supplied by the provider. Separate from the technical target. */
      reason?: string;
      outcome: string | null;
      decision?: 'allow' | 'allow-session' | 'deny';
      /** Asked on the PC only (not held for Pocket Agent): it is answered there. */
      onPc?: boolean;
    }
  /**
   * The agent asked the user to connect a service (`suggest_connector`): a Connect card in the chat until it is
   * answered (`outcome` set; connected: the connection and whether its tools came to this chat).
   */
  | {
      kind: 'connector';
      key: string;
      at: string;
      requestId: string;
      need: string;
      reason?: string;
      expiresAt: string;
      outcome: 'connected' | 'declined' | 'unavailable' | 'timeout' | 'cancelled' | null;
      integrationId?: string;
      live?: boolean;
      /** Connected: when the chat gets its tools (older PCs: from `live` only). */
      when?: 'now' | 'next-message' | 'next-chat';
    }
  | { kind: 'control'; key: string; at: string; command: CommandDto }
  /** "Thought for 2s": how long Claude thought before its next step (never the thinking itself). */
  | { kind: 'thought'; key: string; at: string; text: string }
  | { kind: 'notice'; key: string; at: string; text: string; tone: 'muted' | 'danger' | 'success' }
  | ExecutionActivity
  /** A turn finished: what it did, at a glance (only for turns that used tools). */
  | {
      kind: 'summary';
      key: string;
      at: string;
      /** From your message (or the turn's first step) to Claude finishing. */
      durationMs: number;
      /** Files it edited or wrote, in the order first touched. */
      files: string[];
      /** Shell commands it ran. */
      commands: number;
      /** Tool steps in all, and how many of them failed. */
      steps: number;
      failed: number;
    };

type ExecutionStep = Extract<
  ChatItem,
  { kind: 'tool' | 'thought' | 'notice' | 'assistant' | 'permission' | 'question' }
>;

export interface ExecutionActivity {
  kind: 'activity';
  key: string;
  at: string;
  state: 'running' | 'completed' | 'failed';
  title: string;
  failed: number;
  errorPreview?: string;
  /** Result links its output printed (package, pull request, deploy), shown under the folded row. */
  links?: string[];
  /** The one link its output asked the person to open ("Login at: …"). */
  actionLink?: string;
  /** How it ended in one line ("Published pkg@1.2.0", "12 passed"), shown under the folded row. */
  result?: string;
  /** Pocket Agent connections (`pa_<id>` handles) whose tools ran in it, in order of first use. */
  connectors?: string[];
  steps: ExecutionStep[];
  indicator?: ExecutionIndicator;
  /** What its latest described step was doing, in the agent's words ("Run the tests"): the row's label. */
  description?: string;
  detail?: { sessionId: string; turnId: string; version: string; block?: boolean };
  /** Folded from several runs of the same connections (groupConnectorRuns): each run in order. */
  parts?: { notes: Extract<ChatItem, { kind: 'assistant' }>[]; activity: ExecutionActivity }[];
  /** The latest short note written between those runs, shown under the folded row. */
  note?: string;
}

export function executionStepText(step: Exclude<ExecutionStep, { kind: 'tool' }>): string {
  if (step.kind === 'permission') {
    const message = permissionMessage(step, 'the agent');
    return `${message.heading} · ${message.status.label}`;
  }
  if (step.kind === 'question')
    return (
      step.questions
        .map((question) => [question.question, step.answers[question.question]].filter(Boolean).join(' · '))
        .join('\n') || 'Question for the user'
    );
  return step.text;
}

/** Presentation for read-only permission messages in conversation history. */
export function permissionMessage(item: Extract<ChatItem, { kind: 'permission' }>, agent: string) {
  const tool = item.toolName.toLowerCase();
  const shell = /^(bash|powershell|shell|terminal|exec_command|run_command)$/.test(tool);
  let action = 'use a tool';
  if (shell) action = 'run a command';
  else if (tool === 'sandbox') action = 'request additional access';
  else if (/^(edit|multiedit|notebookedit|apply_patch)$/.test(tool)) action = 'edit a file';
  else if (tool === 'write') action = 'write a file';
  else if (tool === 'read') action = 'read a file';
  else if (tool === 'webfetch') action = 'open a web page';
  else if (/^(grep|glob|websearch)$/.test(tool)) action = 'run a search';
  else if (tool.startsWith('mcp__')) action = 'use an integration';

  const decisions = {
    allow: { label: 'Allowed', tone: 'success' },
    'allow-session': { label: 'Allowed for this session', tone: 'success' },
    deny: { label: 'Denied', tone: 'danger' },
  } as const;
  const status = item.decision
    ? decisions[item.decision]
    : {
        label: item.outcome ?? (item.onPc ? 'Waiting on the PC' : 'Waiting for a decision…'),
        tone: item.outcome === PERMISSION_OUTCOME.auto_denied ? ('danger' as const) : ('muted' as const),
      };
  return {
    heading: item.reason || `Allow ${agent} to ${action}?`,
    shell,
    status,
    hasDisclosure:
      !!item.target || (item.reason?.length ?? 0) > 120 || (item.reason?.split('\n').length ?? 0) > 3,
    openLabel: item.target && shell ? 'View command' : 'View details',
    closeLabel: item.target && shell ? 'Hide command' : 'Hide details',
  };
}

/** Tools that change a file (their target is the file). */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** The PC reports thinking time as a system note with exactly this shape. */
const THOUGHT = /^Thought for (\d+m )?\d+s$/;

/**
 * A message sent from the app that Claude hasn't picked up yet. It has no place in the conversation
 * so far: it waits at the bottom until it is delivered.
 */
export function isQueued(item: ChatItem): boolean {
  if (item.kind !== 'user') return false;
  // Not confirmed yet (or not sent): it waits with the others, under everything.
  if (item.local) return true;
  // Drawn from its command (`cmd-`), or that row under the key of the bubble shown while sending
  // (`out-`, see the outbox's rekey): not the PC's echo of it (the agent has started on an echo).
  return (
    !!item.command &&
    (item.key.startsWith('cmd-') || item.key.startsWith('out-')) &&
    (item.command.status === 'Pending' ||
      item.command.status === 'Delivered' ||
      item.command.status === 'Accepted')
  );
}

/**
 * The messages still waiting for Claude (drawn under everything), by key: those `isQueued` says
 * are waiting, unless a message sent AFTER them has already been taken. Messages reach Claude in
 * the order they were sent, so such a one can't still be waiting: its status was left behind (the
 * PC restarted while it was queued, or its update was lost), and it belongs in the conversation at
 * its own time, not stuck at the bottom. Compared by when the server made each command, never by
 * when the PC reported it. Messages not confirmed by the server yet always wait.
 */
export function waitingMessages(items: readonly ChatItem[]): Set<string> {
  const created = (i: Extract<ChatItem, { kind: 'user' }>) => Date.parse(i.command?.createdAt ?? i.at);
  let taken = -Infinity;
  for (const i of items)
    if (i.kind === 'user' && i.command && !isQueued(i)) taken = Math.max(taken, created(i));
  const out = new Set<string>();
  for (const i of items)
    if (i.kind === 'user' && isQueued(i) && (i.local || !(created(i) < taken))) out.add(i.key);
  return out;
}

const byTime = (a: { at: string }, b: { at: string }) => Date.parse(a.at) - Date.parse(b.at);

/** The PC truncates long texts ("…" at the end); a command matches its echo either way. */
export function sameText(eventText: string, commandText: string): boolean {
  const e = eventText.trim();
  const c = commandText.trim();
  if (e === c) return true;
  const cut = e.replace(/…$/, '');
  return cut.length > 0 && cut !== e && c.startsWith(cut);
}

/**
 * Turns a session's event feed (any order) and the commands sent to it into one conversation,
 * oldest first:
 * - a tool call's started/completed/failed events become a single row with its final state;
 * - a permission request and its resolution become a single row;
 * - an instruction sent from Pocket Agent is shown once: as its echo in the session when Claude
 *   received it, or on its own (with its delivery status) while it is still on the way or failed;
 * - status changes are left out (the header and the "working…" indicator show the live status).
 */
export function buildChat(
  events: AgentEventDto[],
  commands: CommandDto[] = [],
  { compact = false }: { compact?: boolean } = {},
): ChatItem[] {
  if (compact) return buildBlockChat(events, commands);
  const sorted = [...events].sort(byEvent);
  const items: ChatItem[] = [];
  const tools = new Map<string, Extract<ChatItem, { kind: 'tool' }>>();
  const toolIds = new Map<Extract<ChatItem, { kind: 'tool' }>, string>();
  const permissions = new Map<string, Extract<ChatItem, { kind: 'permission' }>>();
  const connectors = new Map<string, Extract<ChatItem, { kind: 'connector' }>>();
  const userItems: Extract<ChatItem, { kind: 'user' }>[] = [];
  let started = false;
  let ended = false;
  // The turn in progress: when it began and its tool steps (finished turns get a summary).
  type Tool = Extract<ChatItem, { kind: 'tool' }>;
  let turnStart: string | null = null;
  let turnTools: Tool[] = [];
  const turns: { key: string; at: string; startedAt: string; tools: Tool[] }[] = [];
  // A turn's tokens that came before its last reply: that reply takes them.
  const pending: { tokens: TurnTokens | null } = { tokens: null };
  for (const e of sorted) {
    const p = e.payload;
    const at = e.createdAt;
    switch (e.eventType) {
      case 'agent.output': {
        if (p['role'] === 'user') {
          const files = AttachmentRefs.safeParse(p['attachments']);
          const attachments = files.success && files.data.length ? files.data : undefined;
          const cleaned = cleanPrompt(str(p['text']));
          // Only editor context or an automatic notice: nothing the person said.
          if (cleaned === null || (!cleaned && !attachments)) break;
          const text = cleaned;
          // The PC uploads files attached in the editor a moment after the prompt: they belong to it.
          const previous = userItems.at(-1);
          if (!text && attachments && previous && Date.parse(at) - Date.parse(previous.at) < 10 * 60_000) {
            previous.attachments = [...(previous.attachments ?? []), ...attachments];
            break;
          }
          const commandId = str(p['commandId']);
          const item: Extract<ChatItem, { kind: 'user' }> = {
            kind: 'user',
            key: e.id,
            at,
            text,
            ...(commandId ? { commandId } : {}),
            ...(attachments ? { attachments } : {}),
          };
          userItems.push(item);
          items.push(item);
          turnStart ??= at;
          pending.tokens = null;
          break;
        }
        const text = str(p['text']);
        if (p['role'] === 'assistant') {
          if (text.trim()) {
            items.push({
              kind: 'assistant',
              key: e.id,
              at,
              text,
              ...(pending.tokens ? { tokens: pending.tokens } : {}),
            });
            pending.tokens = null;
          }
        } else if (THOUGHT.test(text)) {
          items.push({ kind: 'thought', key: e.id, at, text });
        } else if (text) {
          items.push({ kind: 'notice', key: e.id, at, text, tone: 'muted' });
        }
        break;
      }
      case 'agent.tool.started':
      case 'agent.tool.completed':
      case 'agent.tool.failed': {
        const id = str(p['toolUseId']) || e.id;
        const state: ToolState =
          e.eventType === 'agent.tool.started'
            ? 'running'
            : e.eventType === 'agent.tool.completed'
              ? 'done'
              : 'failed';
        const output = str(p['output']) || str(p['error']);
        const existing = tools.get(id);
        if (existing) {
          if (state !== 'running') {
            existing.state = state;
            existing.output = output;
            existing.endedAt = at;
          }
          existing.target ||= toolTarget(p['input']);
          existing.input ||= str(p['input']);
        } else {
          const item: Extract<ChatItem, { kind: 'tool' }> = {
            kind: 'tool' as const,
            key: e.id,
            at,
            toolName: str(p['toolName']) || 'Tool',
            target: toolTarget(p['input']),
            state,
            output,
            input: str(p['input']),
            ...(state !== 'running' ? { endedAt: at } : {}),
          };
          tools.set(id, item);
          toolIds.set(item, id);
          items.push(item);
          turnStart ??= at;
          turnTools.push(item);
        }
        break;
      }
      case 'agent.connector.requested': {
        const requestId = str(p['requestId']);
        const need = str(p['need']).trim();
        if (!requestId || !need || connectors.has(requestId)) break;
        const reason = str(p['reason']).trim();
        const item: Extract<ChatItem, { kind: 'connector' }> = {
          kind: 'connector',
          key: e.id,
          at,
          requestId,
          need,
          ...(reason ? { reason } : {}),
          expiresAt: str(p['expiresAt']) || at,
          outcome: null,
        };
        connectors.set(requestId, item);
        items.push(item);
        break;
      }
      case 'agent.connector.resolved': {
        const item = connectors.get(str(p['requestId']));
        const outcome = str(p['outcome']);
        if (!item || !['connected', 'declined', 'unavailable', 'timeout', 'cancelled'].includes(outcome))
          break;
        item.outcome = outcome as NonNullable<typeof item.outcome>;
        const integrationId = str(p['integrationId']);
        if (integrationId) item.integrationId = integrationId;
        if (typeof p['live'] === 'boolean') item.live = p['live'];
        if (p['when'] === 'now' || p['when'] === 'next-message' || p['when'] === 'next-chat')
          item.when = p['when'];
        break;
      }
      case 'agent.permission.requested': {
        const toolName = str(p['toolName']) || 'a tool';
        const input = parsedToolInput(p['input']);
        const target =
          toolName === 'Sandbox' ? requestTarget(toolName, p['input']) : targetFromInput(input, false);
        const reason = str(input['description']).trim();
        const item: Extract<ChatItem, { kind: 'permission' }> = {
          kind: 'permission',
          key: e.id,
          at,
          toolName,
          target,
          ...(reason && reason !== target.trim() ? { reason } : {}),
          outcome: null,
          onPc: p['awaitingRemote'] !== true,
        };
        permissions.set(str(p['requestId']) || e.id, item);
        // Claude's question is shown as the question itself (and answered there), not as a permission.
        if (item.toolName !== 'AskUserQuestion') items.push(item);
        break;
      }
      case 'agent.permission.resolved': {
        const label = PERMISSION_OUTCOME[str(p['outcome'])] ?? 'Permission resolved';
        const req = permissions.get(str(p['requestId']));
        if (req) {
          req.outcome = label;
          const decision = p['decision'];
          if (decision === 'allow' || decision === 'allow-session' || decision === 'deny')
            req.decision = decision;
        } else {
          const decision = p['decision'];
          const text =
            decision === 'allow'
              ? 'Allowed'
              : decision === 'allow-session'
                ? 'Allowed for this session'
                : decision === 'deny'
                  ? 'Denied'
                  : label;
          items.push({ kind: 'notice', key: e.id, at, text, tone: 'muted' });
        }
        break;
      }
      case 'agent.session.started':
        // Each message sent from the phone to an editor session runs as its own Claude process on
        // the PC, and each reports a start. The conversation goes on: mark only its beginning, and
        // a real comeback after it ended.
        if (started && !ended) break;
        items.push({
          kind: 'notice',
          key: e.id,
          at,
          text: started || p['startSource'] === 'resume' ? 'Session resumed' : 'Session started',
          tone: 'muted',
        });
        started = true;
        ended = false;
        break;
      case 'agent.session.ended':
        ended = true;
        // A request still open when the session ended can't be answered any more.
        for (const req of permissions.values()) req.outcome ??= 'Not answered: the session ended';
        items.push({
          kind: 'notice',
          key: e.id,
          at,
          text: `Session ended${p['reason'] ? ` (${str(p['reason']).replaceAll('_', ' ')})` : ''}`,
          tone: 'muted',
        });
        break;
      case 'agent.turn.usage': {
        const input = Number(p['inputTokens']) || 0;
        const output = Number(p['outputTokens']) || 0;
        if (!input && !output) break;
        // The turn's last reply (after your last message) shows them; none yet: the next one.
        let reply: Extract<ChatItem, { kind: 'assistant' }> | undefined;
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i]!;
          if (it.kind === 'user') break;
          if (it.kind === 'assistant') {
            reply = it;
            break;
          }
        }
        const tokens = {
          input: (reply?.tokens?.input ?? 0) + input,
          output: (reply?.tokens?.output ?? 0) + output,
        };
        if (reply) reply.tokens = tokens;
        else
          pending.tokens = {
            input: (pending.tokens?.input ?? 0) + input,
            output: (pending.tokens?.output ?? 0) + output,
          };
        break;
      }
      case 'agent.session.updated':
        // A terminal status closes the activity window for every provider.
        if (p['status'] === 'Failed')
          items.push({ kind: 'notice', key: e.id, at, text: 'Turn failed', tone: 'danger' });
        if (p['status'] === 'WaitingForInput' && turnStart) {
          if (turnTools.length)
            turns.push({ key: `sum-${e.id}`, at, startedAt: turnStart, tools: turnTools });
          turnStart = null;
          turnTools = [];
        }
        break;
      case 'agent.worker.updated': {
        // A background command or agent finished while Claude went on: say so where it happened.
        // (A command that ran in the foreground is no news: its run already shows it.)
        if (ranInForeground(tools.get(str(p['toolUseId'])))) break;
        const note = workerNotice(p, tools.get(str(p['toolUseId'])));
        if (note) items.push({ kind: 'notice', key: e.id, at, ...note });
        break;
      }
      case 'agent.error':
        items.push({ kind: 'notice', key: e.id, at, text: str(p['message']) || 'Error', tone: 'danger' });
        break;
    }
  }

  // Attach each instruction to its echo in the session; the rest are shown where they were sent.
  const extra = reconcileChatCommands(userItems, commands);
  // Each finished turn's summary, made now that its steps' final states are known.
  for (const t of turns) {
    const files = [
      ...new Set(
        t.tools.filter((x) => EDIT_TOOLS.has(x.toolName) && x.state === 'done').map((x) => x.target),
      ),
    ].filter(Boolean);
    items.push({
      kind: 'summary',
      key: t.key,
      at: t.at,
      durationMs: Math.max(0, Date.parse(t.at) - Date.parse(t.startedAt)),
      files,
      commands: t.tools.filter((x) => x.toolName === 'Bash' || x.toolName === 'PowerShell').length,
      steps: t.tools.length,
      failed: t.tools.filter((x) => x.state === 'failed').length,
    });
  }

  // Claude's questions to the user read as questions, not as tool calls.
  const shaped = items.map((i): ChatItem =>
    i.kind === 'tool' && i.toolName === 'AskUserQuestion'
      ? {
          kind: 'question',
          key: i.key,
          at: i.at,
          questions: parseQuestions(i.input),
          answers: i.state === 'done' ? parseAnswers(i.output) : {},
          state: i.state,
          ...(toolIds.get(i) ? { toolUseId: toolIds.get(i)! } : {}),
        }
      : i,
  );

  return extra.length || turns.length ? [...shaped, ...extra].sort(byTime) : shaped;
}

/** Statuses an echoed message has outgrown: the PC only echoes it once Claude runs it. */
const TAKEN_BY_ECHO = new Set<CommandDto['status']>(['Pending', 'Delivered', 'Accepted']);

/**
 * Attaches each command to its echo among `userItems` (mutated in place) and returns the rows of the
 * commands that have none: controls, and messages still on the way or failed.
 *
 * An echo that names its command (`commandId`, PC agents from 3.16.2) belongs to that command,
 * whatever its words. Only echoes without one (older PCs) are matched by their words, and there a
 * message the PC never ran (`neverRan`: refused before it started, or expired) claims none, and
 * messages that failed while running claim theirs only after every message that ran: otherwise a
 * failed message took the echo of an identical later resend (the same words, no upper bound on the
 * time) and the resend was drawn as an extra bubble, as if sent twice.
 */
export function reconcileChatCommands(
  userItems: Extract<ChatItem, { kind: 'user' }>[],
  commands: CommandDto[],
): ChatItem[] {
  const claimed = new Set<object>();
  const extra: ChatItem[] = [];
  const own = (c: CommandDto): ChatItem => ({
    kind: 'user',
    key: `cmd-${c.id}`,
    at: c.createdAt,
    text: c.text ?? '',
    command: c,
    ...(c.attachments.length ? { attachments: c.attachments } : {}),
  });
  const take = (echo: Extract<ChatItem, { kind: 'user' }>, c: CommandDto) => {
    claimed.add(echo);
    // The PC echoes a message when Claude starts on it: it is running, even if a status report
    // that says so hasn't reached this list yet (it isn't "Sending…", or waiting at the bottom).
    echo.command = TAKEN_BY_ECHO.has(c.status) ? { ...c, status: 'Executing' } : c;
    // The same message keeps the same key before and after the PC echoes it (a new key would
    // redraw its bubble: a flicker).
    echo.key = `cmd-${c.id}`;
    if (c.attachments.length) echo.attachments = c.attachments;
  };
  const byWords = (c: CommandDto) => {
    const text = c.text ?? '';
    const echo = userItems.find(
      (u) =>
        !claimed.has(u) &&
        !u.command &&
        !u.commandId &&
        Date.parse(u.at) >= Date.parse(c.createdAt) - 60_000 &&
        sameText(u.text, text),
    );
    if (echo) take(echo, c);
    else extra.push(own(c));
  };
  const ordered = [...commands].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const unmatched: CommandDto[] = [];
  for (const c of ordered) {
    // Taken back to be edited: it is in the message box again, not in the chat.
    if (c.status === 'Failed' && c.error === WITHDRAWN) continue;
    if (isControl(c)) {
      extra.push({ kind: 'control', key: `cmd-${c.id}`, at: c.createdAt, command: c });
      continue;
    }
    const named = userItems.find((u) => !claimed.has(u) && !u.command && u.commandId === c.id);
    if (named) take(named, c);
    else unmatched.push(c);
  }
  const failedWhileRunning: CommandDto[] = [];
  for (const c of unmatched) {
    if (neverRan(c)) extra.push(own(c));
    else if (c.status === 'Failed') failedWhileRunning.push(c);
    else byWords(c);
  }
  failedWhileRunning.forEach(byWords);
  return extra;
}

const byEvent = (a: AgentEventDto, b: AgentEventDto) =>
  Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id);

export function summarizeActivityBlock(events: AgentEventDto[], open: boolean): ExecutionActivity {
  const first = events[0]!;
  const steps = buildChat(events).filter(
    (item): item is Extract<ExecutionStep, { kind: 'tool' }> => item.kind === 'tool',
  );
  const failed = steps.filter((step) => step.state === 'failed');
  const lastFailure = failed.at(-1);
  const reads = steps.filter((step) => /^(read|read[_ ]?file)$/i.test(step.toolName)).length;
  const commands = steps.filter(
    (step) => SHELL_TOOLS.has(step.toolName) || /^(exec_command|run_command)$/i.test(step.toolName),
  ).length;
  const edits = steps.filter((step) => EDIT_TOOLS.has(step.toolName)).length;
  const other = steps.length - reads - commands - edits;
  const connectors = [
    ...new Set(steps.flatMap((step) => bridgeToolOf(step.toolName)?.connection ?? [])),
  ].slice(0, 8);
  const outputs = steps.filter((step) => step.state !== 'running').map((step) => step.output);
  const { links } = outputLinks(outputs);
  // What is still open is decided by the last step: a sign-in it asked for, or the error it ended on.
  // A link answered or an error fixed by a later step is history (it stays in the steps).
  const last = steps.at(-1);
  const actionLink = last && last.state !== 'running' ? outputLinks([last.output]).action : undefined;
  const result = outputResult(outputs);
  // The agent's own words for its latest step (Bash's `description`): reads better than "Ran 2 commands".
  const description = steps
    .map((step) => firstLine(str(parsedToolInput(step.input)['description'])))
    .findLast(Boolean)
    ?.slice(0, 120);
  const title =
    [
      reads ? `Read ${reads} ${reads === 1 ? 'file' : 'files'}` : '',
      commands ? `Ran ${commands} ${commands === 1 ? 'command' : 'commands'}` : '',
      edits ? `Edited ${edits} ${edits === 1 ? 'file' : 'files'}` : '',
      other ? `${other} ${other === 1 ? 'tool call' : 'tool calls'}` : '',
    ]
      .filter(Boolean)
      .join(' · ') || 'Execution activity';
  return {
    kind: 'activity',
    key: `activity-${first.id}`,
    at: first.createdAt,
    title,
    failed: failed.length,
    state:
      open && steps.some((step) => step.state === 'running')
        ? 'running'
        : failed.length
          ? 'failed'
          : 'completed',
    ...(lastFailure && last?.state === 'failed' ? { errorPreview: errorLine(lastFailure) } : {}),
    ...(links.length ? { links } : {}),
    ...(actionLink ? { actionLink } : {}),
    ...(result ? { result } : {}),
    ...(connectors.length ? { connectors } : {}),
    ...(description ? { description } : {}),
    steps,
  };
}

/**
 * The line that says what went wrong. A command's output usually ends with it (the first lines are
 * its progress), so the last line naming an error wins; else the first line.
 */
function errorLine(tool: Extract<ChatItem, { kind: 'tool' }>): string {
  const lines = tool.output
    .replace(/<\/?tool_use_error>/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[stderr\]$/.test(l) && !/^Exit code (-?\d+|\?)$/i.test(l));
  // A cause ("Push cannot contain secrets", "Cannot find module x") beats the generic last word
  // ("error: failed to push some refs"); the first cause is usually the one that started it.
  const cause = lines.find((l) =>
    /\b(cannot|can't|denied|declined|rejected|violations?|not found|no such|unauthori[sz]ed|forbidden)\b/i.test(
      l,
    ),
  );
  const named = lines.findLast((l) => /\b(error|failed|failure|fatal|unable)\b/i.test(l));
  return (cause ?? named ?? lines[0] ?? `${tool.toolName} failed`).slice(0, 180);
}

/**
 * Claude Code names a background command by its description, or by the command itself when it has
 * none: a shell line ("until grep -qE … do sleep 3; done") is no name to read in a chat.
 */
function quietSummary(summary: string): string {
  const m = /^(Background command) "(.*)" (.+)$/.exec(summary);
  if (!m) return summary;
  const name = m[2]!;
  const looksLikeShell = name.length > 60 || /[|;&$<>`\\]|\/\S|\s-{1,2}\w/.test(name);
  return looksLikeShell ? `${m[1]} ${m[3]}` : summary;
}

/** A background task's end as a line in the chat ("Background task failed: pnpm build"). */
export function workerNotice(
  p: P,
  tool: Extract<ChatItem, { kind: 'tool' }> | undefined,
): { text: string; tone: 'muted' | 'danger' | 'success' } | null {
  const status = str(p['status']);
  if (status !== 'done' && status !== 'failed' && status !== 'stopped') return null;
  const summary = quietSummary(str(p['summary']).trim().replace(/\s+/g, ' '));
  const what = tool?.target.split(/\r?\n/, 1)[0]?.trim().slice(0, 80) ?? '';
  const verb = status === 'done' ? 'finished' : status;
  const text = summary || (what ? `Background task ${verb}: ${what}` : `Background task ${verb}`);
  return {
    text: text.slice(0, 240),
    tone: status === 'failed' ? 'danger' : status === 'done' ? 'success' : 'muted',
  };
}

/** A thinking-time or subagent note: part of the work, folded into the run of calls around it. */
const isQuietRow = (row: ChatItem) =>
  (row.kind === 'thought' || row.kind === 'notice') && QUIET_NOTE.test(row.text);

function buildBlockChat(events: AgentEventDto[], commands: CommandDto[]): ChatItem[] {
  const sorted = [...events].sort(byEvent);
  const base = new Map(buildChat(sorted).map((row) => [row.key, row]));
  // What each non-tool event shows on its own; an event that shows nothing doesn't split a run of calls.
  const own = new Map<string, ChatItem[]>();
  // A tool's permission request is part of its run: neither the request nor its answer is a row.
  const foldedRequests = new Set<string>();
  const rowsOf = (event: AgentEventDto): ChatItem[] => {
    let rows = own.get(event.id);
    if (!rows) {
      const row = base.get(event.id);
      const request = str(event.payload['requestId']);
      if (isToolPermissionRequest(event)) foldedRequests.add(request);
      rows =
        isToolPermissionRequest(event) ||
        (event.eventType === 'agent.permission.resolved' && foldedRequests.has(request))
          ? []
          : row && row.kind !== 'tool' && row.kind !== 'summary' && !isQuietRow(row)
            ? [row]
            : event.eventType === 'agent.permission.resolved'
              ? buildChat([event])
              : [];
      own.set(event.id, rows);
    }
    return rows;
  };
  const rows = splitActivityBlocks(sorted, (event) => rowsOf(event).length > 0).flatMap((segment) =>
    segment.kind === 'activity'
      ? ([summarizeActivityBlock(segment.events, segment.open)] as ChatItem[])
      : segment.kind === 'event'
        ? rowsOf(segment.event)
        : [],
  );
  const users = rows.filter((row): row is Extract<ChatItem, { kind: 'user' }> => row.kind === 'user');
  const extras = reconcileChatCommands(users, commands);
  return extras.length ? [...rows, ...extras].sort(byTime) : rows;
}

/** Tools whose step shows an IN/OUT block (the command, then its output). */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'BashOutput']);

/** A tool step's state, as read out to screen readers. */
export const TOOL_STATE: Record<Extract<ChatItem, { kind: 'tool' }>['state'], string> = {
  running: 'running',
  done: 'finished',
  failed: 'failed',
};

/**
 * What an answer to Claude's question picked: the options (an answer joins their labels with
 * ", ", and a label may itself contain a comma, so whole labels are matched, longest first) and
 * the user's own words, if any were added.
 */
export function readAnswer(
  q: Pick<AskedQuestion, 'options'>,
  answer: string | undefined,
): { chosen: Set<string>; own: string | null } {
  const chosen = new Set<string>();
  if (!answer) return { chosen, own: null };
  let rest = `, ${answer.trim()}, `;
  for (const o of [...q.options].sort((a, b) => b.label.length - a.label.length)) {
    const piece = `, ${o.label}, `;
    if (o.label && rest.includes(piece)) {
      chosen.add(o.label);
      rest = rest.replace(piece, ', ');
    }
  }
  const own = rest.replace(/^[,\s]+|[,\s]+$/g, '');
  return { chosen, own: own || null };
}

/**
 * The usual one-tap replies, when there is nothing in the conversation to suggest better ones (see
 * `quickReplies`). Each is sent as it reads.
 */
export const QUICK_REPLIES = [
  'Continue',
  'Run the tests',
  'Commit this',
  'Explain what you changed',
] as const;

/** A one-tap reply: what the chip says, and the message it sends. */
export type QuickReply = { label: string; message: string };

const MAX_REPLIES = 4;
const MAX_LABEL = 30;

// Words that show a reply is written in Hinglish (Hindi in Latin letters), so the chips answer in kind.
const HINGLISH =
  /\b(hai|hain|kar|karo|karke|kardo|kar do|dun|du|dunga|bolo|batao|chaho|chahiye|nahi|abhi|aur|kya|ke|ki|ko|mein|tum|tumhare|ho|gaya|raha|rahe)\b/gi;

// Claude offering to do something next.
const OFFER_EN =
  /\b(?:should i|shall i|do you want me to|would you like me to|want me to|i can also|i could also|i can|let me know if you(?:'d| would)? (?:like|want) me to)\s+([^?.!\n]{3,80})/i;
const OFFER_HI =
  /\b(?:bolo|batao|chaho|chahiye|kaho)\s+to\b|\b(?:kar|bhej|chala|bana|laga|hata|daal|de)\s+(?:dun|du|doon|dunga|dein|den)\b/i;

const clip = (s: string, n = MAX_LABEL) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The end of a reply, where the offer or the question is: its last paragraph or two. */
function tailOf(text: string): string {
  const parts = text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const last = parts.at(-1) ?? '';
  return last.length < 120 && parts.length > 1 ? `${parts.at(-2)}\n${last}` : last;
}

/** Numbered choices near the end ("1. …", "2) …"): one chip each. */
function choices(text: string): QuickReply[] {
  const lines = text.trim().split('\n').slice(-14);
  const found: { n: string; text: string }[] = [];
  for (const line of lines) {
    const m = /^\s*(?:\*\*)?(\d{1,2})[.)](?:\*\*)?\s+(.+)$/.exec(line);
    if (m) found.push({ n: m[1]!, text: m[2]!.replace(/[*_`]/g, '').trim() });
  }
  if (found.length < 2 || found.length > 5) return [];
  return found.map(({ n, text }) => ({
    label: clip(`${n}. ${text.split(/[:—–(]| - /)[0]!.trim()}`),
    message: `Option ${n}: ${text}`,
  }));
}

/**
 * The replies to offer when Claude has finished and waits for you, from what it just said and did:
 * an answer to its offer ("Want me to commit?" → "Yes, commit"), its numbered choices, then next
 * steps that fit the turn (it changed files: test, commit; a step failed: fix it). With nothing to
 * go on, the usual four.
 */
export function quickReplies(items: readonly ChatItem[]): QuickReply[] {
  let reply = '';
  let summary: Extract<ChatItem, { kind: 'summary' }> | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') break;
    if (it.kind === 'summary' && !summary) summary = it;
    if (it.kind === 'assistant' && !reply) reply = it.text;
  }

  const out: QuickReply[] = [];
  const add = (label: string, message = label) => {
    if (out.length >= MAX_REPLIES) return;
    if (out.some((r) => r.label.toLowerCase() === label.toLowerCase())) return;
    out.push({ label, message });
  };

  if (reply) {
    const tail = tailOf(reply);
    const hinglish = (tail.match(HINGLISH)?.length ?? 0) >= 3;
    const offer = OFFER_EN.exec(tail);
    const asks = /\?\s*$/m.test(tail) || !!offer || OFFER_HI.test(tail);
    const options = choices(reply);
    if (options.length) for (const o of options) add(o.label, o.message);
    else if (asks) {
      if (hinglish) {
        add('Haan, kar do');
        add('Nahi, rehne do');
      } else {
        const action = offer?.[1]?.replace(/\s+(?:for you|now|too|as well)$/i, '').trim();
        add(action ? clip(`Yes, ${action}`) : 'Yes, go ahead', 'Yes, go ahead');
        add('No, thanks');
      }
    }
  }

  if (summary?.failed) add('Fix the failures', 'Fix what failed.');
  if (summary?.files.length) {
    add('Run the tests');
    add('Commit this');
    add('Explain what you changed');
  } else if (reply) {
    add('Continue');
    add('Explain more', 'Explain that in more detail.');
  }
  if (!out.length) for (const r of QUICK_REPLIES) add(r);
  return out.map((r) => ({ ...r, label: capital(r.label) }));
}

/** A finished turn in a few words: "2m 14s · 3 files changed · 5 commands · 1 failed". */
export function summaryParts(s: Extract<ChatItem, { kind: 'summary' }>): string[] {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return [
    spanText(s.durationMs),
    ...(s.files.length ? [plural(s.files.length, 'file changed', 'files changed')] : []),
    ...(s.commands ? [plural(s.commands, 'command', 'commands')] : []),
    ...(!s.files.length && !s.commands ? [plural(s.steps, 'step', 'steps')] : []),
    ...(s.failed ? [`${s.failed} failed`] : []),
  ];
}

/** What a chat item says, for searching inside the chat (the words shown for it). */
function searchableText(i: ChatItem): string {
  switch (i.kind) {
    case 'user':
    case 'assistant':
    case 'thought':
    case 'notice':
      return i.text;
    case 'tool':
      return `${i.toolName} ${i.target} ${i.output}`;
    case 'permission':
      return `${i.toolName} ${i.target}`;
    case 'connector':
      return `${i.need} ${i.reason ?? ''}`;
    case 'question':
      return [
        ...i.questions.flatMap((q) => [q.question, ...q.options.map((o) => o.label)]),
        ...Object.values(i.answers),
      ].join(' ');
    case 'summary':
      return i.files.join(' ');
    case 'activity':
      return [i.title, ...i.steps.map(searchableText)].join(' ');
    case 'control':
      return '';
  }
}

/**
 * Search inside a chat: the keys of the items whose words contain the query (case aside), oldest
 * first. Fewer than 2 characters finds nothing.
 */
export function chatMatches(items: readonly ChatItem[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  return items.filter((i) => searchableText(i).toLowerCase().includes(q)).map((i) => i.key);
}

/** The first line of a text, trimmed. */
function firstLine(text: string): string {
  return (text.split('\n', 1)[0] ?? '').trim();
}
