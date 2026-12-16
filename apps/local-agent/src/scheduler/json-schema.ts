/**
 * A small JSON Schema checker for `report_result` (the subset step authors use): type, properties,
 * required, additionalProperties (false), items, enum, const, minimum/maximum, minLength/maxLength,
 * minItems/maxItems. Returns null when valid, else the first problem as text.
 */
type Schema = Record<string, unknown>;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeOk(want: unknown, v: unknown): boolean {
  const t = typeOf(v);
  const list = Array.isArray(want) ? want : [want];
  return list.some((w) => w === t || (w === 'number' && t === 'integer'));
}

export function validateJsonSchema(schema: Schema, value: unknown, at = '$', depth = 0): string | null {
  if (depth > 32) return `${at}: schema too deep`;
  if (schema['type'] !== undefined && !typeOk(schema['type'], value))
    return `${at} should be ${JSON.stringify(schema['type'])}`;
  if (
    Array.isArray(schema['enum']) &&
    !schema['enum'].some((e) => JSON.stringify(e) === JSON.stringify(value))
  )
    return `${at} should be one of ${JSON.stringify(schema['enum'])}`;
  if ('const' in schema && JSON.stringify(schema['const']) !== JSON.stringify(value))
    return `${at} should be ${JSON.stringify(schema['const'])}`;
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum'])
      return `${at} should be ≥ ${schema['minimum']}`;
    if (typeof schema['maximum'] === 'number' && value > schema['maximum'])
      return `${at} should be ≤ ${schema['maximum']}`;
  }
  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength'])
      return `${at} is too short`;
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength'])
      return `${at} is too long`;
  }
  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems'])
      return `${at} has too few items`;
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems'])
      return `${at} has too many items`;
    const items = schema['items'];
    if (items && typeof items === 'object' && !Array.isArray(items))
      for (let i = 0; i < value.length; i++) {
        const e = validateJsonSchema(items as Schema, value[i], `${at}[${i}]`, depth + 1);
        if (e) return e;
      }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema['properties'] ?? {}) as Record<string, Schema>;
    if (Array.isArray(schema['required']))
      for (const k of schema['required'])
        if (typeof k === 'string' && !(k in obj)) return `${at}.${k} is required`;
    for (const [k, v] of Object.entries(obj)) {
      const sub = props[k];
      if (sub) {
        const e = validateJsonSchema(sub, v, `${at}.${k}`, depth + 1);
        if (e) return e;
      } else if (schema['additionalProperties'] === false) return `${at}.${k} is not allowed`;
    }
  }
  return null;
}

/** Whether a schema uses only what this checker understands (checked when a draft is accepted). */
export function supportedSchema(schema: unknown, depth = 0): boolean {
  if (depth > 32 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const known = new Set([
    'type',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'description',
    'title',
    '$schema',
  ]);
  for (const [k, v] of Object.entries(schema)) {
    if (!known.has(k)) return false;
    if (k === 'properties') {
      if (!v || typeof v !== 'object') return false;
      for (const sub of Object.values(v)) if (!supportedSchema(sub, depth + 1)) return false;
    }
    if (k === 'items' && !supportedSchema(v, depth + 1)) return false;
    if (k === 'additionalProperties' && typeof v !== 'boolean') return false;
  }
  return true;
}
