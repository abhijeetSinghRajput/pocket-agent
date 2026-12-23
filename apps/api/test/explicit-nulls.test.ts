// Guards the explicit-null map against drift from prisma/schema.prisma (see src/db/explicit-nulls.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OPTIONAL_FIELDS, withNulls } from '../src/db/explicit-nulls.js';

const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
const models = new Set([...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]!));

function optionalFields(): Record<string, Record<string, string | null>> {
  const out: Record<string, Record<string, string | null>> = {};
  for (const [, name, body] of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)\n\}/gm)) {
    const lines = body!.split('\n');
    const foreignKeys = new Map<string, string>();
    for (const line of lines) {
      const m = line.match(/^\s+(\w+)\s+\w+\??\s.*@relation\([^)]*fields: \[([^\]]+)\]/);
      if (m) for (const f of m[2]!.split(',')) foreignKeys.set(f.trim(), m[1]!);
    }
    const fields: Record<string, string | null> = {};
    for (const line of lines) {
      const m = line.match(/^\s+(\w+)\s+(\w+)\?(.*)$/);
      if (!m || models.has(m[2]!) || /@default/.test(m[3]!)) continue;
      fields[m[1]!] = foreignKeys.get(m[1]!) ?? null;
    }
    if (Object.keys(fields).length) out[name!] = fields;
  }
  return out;
}

describe('explicit nulls', () => {
  it('lists exactly the optional scalar fields of the schema', () => {
    expect(OPTIONAL_FIELDS).toEqual(optionalFields());
  });

  it('fills unset optional fields with null and keeps set ones', () => {
    expect(withNulls('Notification', { userId: 'u', readAt: new Date(0), title: 't' })).toEqual({
      userId: 'u',
      readAt: new Date(0),
      title: 't',
      data: null,
      dedupeKey: null,
      pushSkipped: null,
    });
  });

  it('leaves a foreign key alone when its relation is given', () => {
    const data = withNulls('AgentEvent', { session: { connect: { id: 's' } } }) as Record<string, unknown>;
    expect(data).not.toHaveProperty('sessionId');
    expect(data['chatSequence']).toBeNull();
  });

  it('ignores models without optional fields', () => {
    const data = { sessionId: 's' };
    expect(withNulls('ChatProjectionWork', data)).toBe(data);
  });
});
