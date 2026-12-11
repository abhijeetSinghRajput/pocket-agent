import type { ChatItem, ExecutionActivity } from './chat.js';

type Activity = ExecutionActivity;
type Reply = Extract<ChatItem, { kind: 'assistant' }>;

/** One run inside a group, with the short notes the agent wrote right before it. */
export interface ActivityPart {
  notes: Reply[];
  activity: Activity;
}

/**
 * A short progress note between two runs ("Social: 50. Next."): one line, no link to open and not
 * the reply that ends a turn (that one carries the turn's tokens). Anything longer stays a reply.
 */
export function isProgressNote(item: ChatItem): item is Reply {
  if (item.kind !== 'assistant' || item.tokens) return false;
  const text = item.text.trim();
  return !!text && text.length <= 160 && !text.includes('\n') && !/https?:\/\/|`/.test(text);
}

const connectorKey = (a: Activity) => [...(a.connectors ?? [])].sort().join(' ');

const COUNTS: [RegExp, (n: number) => string][] = [
  [/^Read (\d+) files?$/, (n) => `Read ${n} ${n === 1 ? 'file' : 'files'}`],
  [/^Ran (\d+) commands?$/, (n) => `Ran ${n} ${n === 1 ? 'command' : 'commands'}`],
  [/^Edited (\d+) files?$/, (n) => `Edited ${n} ${n === 1 ? 'file' : 'files'}`],
  [/^(\d+) tool calls?$/, (n) => `${n} ${n === 1 ? 'tool call' : 'tool calls'}`],
];

/** The runs' titles added up ("104 tool calls" + "102 tool calls" → "206 tool calls"). */
function sumTitles(titles: string[]): string {
  const totals = COUNTS.map(() => 0);
  for (const title of titles)
    for (const part of title.split(' · ')) {
      const at = COUNTS.findIndex(([re]) => re.test(part));
      if (at >= 0) totals[at]! += Number(COUNTS[at]![0].exec(part)![1]);
    }
  return (
    COUNTS.flatMap(([, text], i) => (totals[i] ? [text(totals[i]!)] : [])).join(' · ') ||
    titles.at(-1) ||
    'Execution activity'
  );
}

/** Several runs (and the notes between them) folded into one activity row. */
function mergeParts(parts: ActivityPart[]): Activity {
  const first = parts[0]!.activity;
  const last = parts.at(-1)!.activity;
  const links = [...new Set(parts.flatMap((p) => p.activity.links ?? []))];
  const notes = parts.flatMap((p) => p.notes);
  return {
    kind: 'activity',
    key: first.key,
    at: first.at,
    state: last.state,
    title: sumTitles(parts.map((p) => p.activity.title)),
    failed: parts.reduce((n, p) => n + p.activity.failed, 0),
    ...(last.errorPreview ? { errorPreview: last.errorPreview } : {}),
    ...(links.length ? { links } : {}),
    ...(last.actionLink ? { actionLink: last.actionLink } : {}),
    ...(last.result ? { result: last.result } : {}),
    ...(first.connectors ? { connectors: first.connectors } : {}),
    ...(last.indicator ? { indicator: last.indicator } : {}),
    ...(last.description ? { description: last.description } : {}),
    steps: [],
    parts,
    ...(notes.length ? { note: notes.at(-1)!.text.trim() } : {}),
  };
}

/**
 * Runs of the same connections, one after another with only short progress notes between them
 * ("104 calls · Social: 50. Next. · 102 calls · …"), become one row: the calls added up, the latest
 * note under it, and every run and note in order inside it. Runs without connections, longer
 * replies, questions and anything else keep their own rows.
 */
export function groupConnectorRuns(items: ChatItem[]): ChatItem[] {
  const out: ChatItem[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    if (item.kind !== 'activity' || !item.connectors?.length) {
      out.push(item);
      i++;
      continue;
    }
    const key = connectorKey(item);
    const parts: ActivityPart[] = [{ notes: [], activity: item }];
    let j = i + 1;
    for (;;) {
      let k = j;
      while (k < items.length && isProgressNote(items[k]!)) k++;
      const next = items[k];
      if (!next || next.kind !== 'activity' || connectorKey(next) !== key) break;
      parts.push({ notes: items.slice(j, k) as Reply[], activity: next });
      j = k + 1;
    }
    out.push(parts.length > 1 ? mergeParts(parts) : item);
    i = j;
  }
  return out;
}
