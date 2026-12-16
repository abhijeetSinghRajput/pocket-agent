import { readPath, type JsonValue } from '@pocket-agent/protocol';

/**
 * `{{steps.<id>.output.<path>}}` substitution in strings (no code is evaluated). A placeholder that
 * is the whole string keeps the value's type; inside text it is rendered as text (objects as JSON).
 * Unknown paths render as an empty string.
 */
const PLACEHOLDER = /\{\{\s*(steps\.[a-z][a-z0-9_-]*\.output(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g;

export type StepOutputs = Record<string, { output?: unknown }>;

function render(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

export function fillString(text: string, steps: StepOutputs): JsonValue {
  const whole = /^\{\{\s*(steps\.[a-z][a-z0-9_-]*\.output(?:\.[A-Za-z0-9_-]+)*)\s*\}\}$/.exec(text);
  if (whole) {
    const v = readPath({ steps }, whole[1]!);
    return v === undefined ? '' : (v as JsonValue);
  }
  return text.replace(PLACEHOLDER, (_, p: string) => render(readPath({ steps }, p)));
}

export function fillValue(value: JsonValue, steps: StepOutputs): JsonValue {
  if (typeof value === 'string') return fillString(value, steps);
  if (Array.isArray(value)) return value.map((v) => fillValue(v, steps));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillValue(v, steps)]));
  return value;
}

export function evaluateCondition(
  cond: { path: string; op: string; value?: JsonValue },
  steps: StepOutputs,
): boolean {
  const v = readPath({ steps }, cond.path);
  switch (cond.op) {
    case 'exists':
      return v !== undefined && v !== null;
    case 'missing':
      return v === undefined || v === null;
    case 'eq':
      return JSON.stringify(v) === JSON.stringify(cond.value);
    case 'neq':
      return JSON.stringify(v) !== JSON.stringify(cond.value);
    case 'gt':
      return typeof v === 'number' && typeof cond.value === 'number' && v > cond.value;
    case 'lt':
      return typeof v === 'number' && typeof cond.value === 'number' && v < cond.value;
    case 'contains':
      if (typeof v === 'string' && typeof cond.value === 'string') return v.includes(cond.value);
      if (Array.isArray(v)) return v.some((x) => JSON.stringify(x) === JSON.stringify(cond.value));
      return false;
    case 'nonEmpty':
      return Array.isArray(v)
        ? v.length > 0
        : typeof v === 'string'
          ? v.length > 0
          : v !== undefined && v !== null;
    case 'empty':
      return Array.isArray(v)
        ? v.length === 0
        : typeof v === 'string'
          ? v.length === 0
          : v === undefined || v === null;
    default:
      return false;
  }
}
