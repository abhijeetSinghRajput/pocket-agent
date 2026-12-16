/**
 * Five-field cron (minute hour day-of-month month day-of-week) evaluated in an IANA time zone.
 * Supports `*`, numbers, ranges `a-b`, lists `a,b`, and steps `*\/n` / `a-b/n`. Day-of-week 0 or 7
 * is Sunday. When both day fields are restricted, either may match (classic cron).
 */

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${part}"`);
    let lo: number;
    let hi: number;
    if (range === '*') [lo, hi] = [min, max];
    else if (range?.includes('-')) {
      const [a, b] = range.split('-').map(Number);
      [lo, hi] = [a!, b!];
    } else {
      lo = Number(range);
      hi = stepText === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi)
      throw new Error(`"${part}" is outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron needs 5 fields: minute hour day month weekday');
  const [mi, ho, dm, mo, dw] = parts as [string, string, string, string, string];
  const dow = field(dw, 0, 7);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: field(mi, 0, 59),
    hour: field(ho, 0, 23),
    dom: field(dm, 1, 31),
    month: field(mo, 1, 12),
    dow,
    domAny: dm === '*',
    dowAny: dw === '*',
  };
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsIn(date: Date, tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(date)) p[x.type] = x.value;
  const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    minute: Number(p['minute']),
    hour: Number(p['hour']),
    day: Number(p['day']),
    month: Number(p['month']),
    dow: dows.indexOf(p['weekday'] ?? ''),
  };
}

export function matches(spec: CronSpec, date: Date, tz: string): boolean {
  const t = partsIn(date, tz);
  if (!spec.minute.has(t.minute) || !spec.hour.has(t.hour) || !spec.month.has(t.month)) return false;
  const domOk = spec.dom.has(t.day);
  const dowOk = spec.dow.has(t.dow);
  if (spec.domAny && spec.dowAny) return true;
  if (spec.domAny) return dowOk;
  if (spec.dowAny) return domOk;
  return domOk || dowOk;
}

/** The first matching minute strictly after `after` (searches up to ~1 year; null if none). */
export function nextCronTime(expr: string, tz: string, after: Date): Date | null {
  const spec = parseCron(expr);
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  const limit = after.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (t.getTime() <= limit) {
    // Skip whole hours quickly when the hour can't match in this zone (zones are whole/half/quarter hours).
    if (matches(spec, t, tz)) return t;
    t.setUTCMinutes(t.getUTCMinutes() + 1);
  }
  return null;
}

/** Occurrences in (from, to], at most `max` (for catch-up decisions). */
export function cronTimesBetween(expr: string, tz: string, from: Date, to: Date, max = 1000): Date[] {
  const out: Date[] = [];
  let cur = from;
  while (out.length < max) {
    const n = nextCronTime(expr, tz, cur);
    if (!n || n.getTime() > to.getTime()) break;
    out.push(n);
    cur = n;
  }
  return out;
}
