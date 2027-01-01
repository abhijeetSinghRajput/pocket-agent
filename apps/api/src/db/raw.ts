/**
 * Helpers for findRaw / aggregateRaw / $runCommandRaw, which take and return MongoDB Extended JSON
 * (dates as { $date }, 64-bit integers as { $numberLong }). Field names are the stored ones: an
 * `@id` field is `_id`.
 */

/** A Date as Extended JSON, for a raw filter or update. */
export const rawDate = (d: Date) => ({ $date: d.toISOString() });

/** A BigInt as Extended JSON, stored as a 64-bit integer like Prisma stores it. */
export const rawLong = (n: bigint) => ({ $numberLong: String(n) });

/** A Date from a raw result. */
export function fromRawDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (v && typeof v === 'object' && '$date' in v) {
    const d = (v as { $date: unknown }).$date;
    if (typeof d === 'string' || typeof d === 'number') return new Date(d);
    if (d && typeof d === 'object' && '$numberLong' in d) return new Date(Number(d.$numberLong));
  }
  throw new Error('not a raw date');
}

/** A number from a raw result (int, double or { $numberLong }); 0 when absent. */
export function fromRawNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object') {
    for (const k of ['$numberLong', '$numberInt', '$numberDouble'] as const)
      if (k in v) return Number((v as Record<string, unknown>)[k]);
  }
  return 0;
}

/** The `_id`s of raw documents. */
export const rawIds = (docs: unknown): string[] =>
  (Array.isArray(docs) ? docs : []).map((d) => String((d as { _id: unknown })._id));
