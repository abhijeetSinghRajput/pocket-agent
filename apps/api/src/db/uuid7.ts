import { randomBytes } from 'node:crypto';

let lastMs = 0;
let seq = 0;

/**
 * A UUIDv7, as Prisma's `uuid(7)` default makes: ids made later sort later, also within one
 * millisecond (events of the same time are ordered by id). For createMany, which doesn't return
 * the ids it made.
 */
export function uuid7(): string {
  const now = Date.now();
  if (now > lastMs) {
    lastMs = now;
    // Leaves room to count up within the millisecond.
    seq = randomBytes(2).readUInt16BE() & 0x3ff;
  } else if (++seq > 0xfff) {
    lastMs++;
    seq = 0;
  }
  const b = randomBytes(16);
  b.writeUIntBE(lastMs, 0, 6);
  b.writeUInt16BE(0x7000 | seq, 6);
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
