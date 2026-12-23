/**
 * Loads a restored Postgres backup into a LOCAL, EMPTY MongoDB, applies the retention rule with the
 * API's own code, and checks every row against Postgres. Copy the result to Atlas with
 * mongodump/mongorestore once it passes. Usage (the backup restored in the dev Postgres container):
 *   DATABASE_URL=mongodb://127.0.0.1:27018/<empty db>?replicaSet=rs0 \
 *     pnpm exec tsx scripts/import-postgres-backup.ts <postgres db> <as-of ISO time> [verify]
 * With `verify`, nothing is written: only the check runs (a local copy or a remote database).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ensureIndexes } from '../src/db/indexes.js';
import { loadEnv } from '../src/env.js';
import { createPrisma } from '../src/infra.js';
import { pruneEvents, pruneNotifications } from '../src/jobs/retention.js';

type Row = Record<string, unknown>;
type Table = {
  findMany(a?: object): Promise<Row[]>;
  createMany(a: { data: Row[] }): Promise<{ count: number }>;
  count(): Promise<number>;
};
const [pgDb, asOfArg, mode] = process.argv.slice(2);
if (!pgDb || !/^\w+$/.test(pgDb) || !asOfArg || Number.isNaN(Date.parse(asOfArg)))
  throw new Error('usage: import-postgres-backup.ts <postgres db> <as-of ISO time> [verify]');
const url = process.env['DATABASE_URL'] ?? '';
const local = ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);
if (mode !== 'verify' && !local) throw new Error('Importing only writes to a local MongoDB.');
const asOf = new Date(asOfArg);
const prisma = createPrisma(url);
// The models as prisma/schema.prisma declares them (the generated client doesn't expose them).
const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8').replace(/\r/g, '');
const blocks = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)\n\}/gm)];
const names = new Set(blocks.map(([, name]) => name!));
const models = blocks.map(([, name, body]) => ({
  name: name!,
  dbName: body!.match(/@@map\("(\w+)"\)/)![1]!,
  fields: [...body!.matchAll(/^ {2}(\w+)\s+(\w+)(.*)$/gm)].map(([, field, type, rest]) => {
    const relation = rest!.match(/fields: \[(\w+)\], references: \[(\w+)\]/);
    return { name: field!, type: type!, object: names.has(type!), from: relation?.[1], to: relation?.[2] };
  }),
}));
const table = (name: string) =>
  (prisma as unknown as Record<string, Table>)[name[0]!.toLowerCase() + name.slice(1)]!;
const BATCH = 1_000;

/** Every row of a Postgres table, with values as the Prisma client gives them. */
async function* pgRows(model: (typeof models)[number]): AsyncGenerator<Row> {
  const sql = `select row_to_json(t) from "${model.dbName}" t`;
  const container = process.env['PG_CONTAINER'] ?? 'pocket-agent-dev-postgres-1';
  const p = spawn('docker', ['exec', container, 'psql', '-U', 'pocket_agent', '-d', pgDb!, '-Atc', sql], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = new Promise<number | null>((resolve) => p.on('close', resolve));
  for await (const line of createInterface({ input: p.stdout, crlfDelay: Infinity })) {
    if (!line) continue;
    const raw = JSON.parse(line) as Row;
    const row: Row = {};
    for (const f of model.fields) {
      if (f.object) continue;
      const v = raw[f.name];
      if (v === undefined) continue; // a column newer than the backup: its default applies
      if (v === null) row[f.name] = null;
      else if (f.type === 'DateTime') row[f.name] = new Date(/[Z+]/.test(String(v)) ? String(v) : `${v}Z`);
      else if (f.type === 'BigInt') row[f.name] = BigInt(v as number);
      else if (f.type === 'Bytes') row[f.name] = new Uint8Array(Buffer.from(String(v).slice(2), 'hex'));
      else row[f.name] = v;
    }
    yield row;
  }
  if (await exit) throw new Error(`psql failed for ${model.dbName}`);
}

async function pool<T>(items: readonly T[], run: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) await run(item);
    }),
  );
}

/** One form for equal values, whatever the key order. */
function canonical(v: unknown): unknown {
  if (v instanceof Date) return { date: v.toISOString() };
  // Prisma's JSON writer can change the 17th digit of a fraction: compare 15 (a cost in USD).
  if (typeof v === 'number' && !Number.isInteger(v)) return Number(v.toPrecision(15));
  if (typeof v === 'bigint') return { big: v.toString() };
  if (v instanceof Uint8Array) return { bytes: createHash('sha256').update(v).digest('hex') };
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, canonical(x)]),
    );
  return v;
}
const digest = (row: Row, fields: string[]) =>
  createHash('sha256')
    .update(JSON.stringify(fields.map((f) => canonical(row[f] ?? null))))
    .digest('base64');

async function load() {
  for (const m of models)
    if (await table(m.name).count()) throw new Error(`${m.dbName} is not empty: refusing to import`);
  await ensureIndexes(prisma);
  await pool(models, async (m) => {
    let batch: Row[] = [];
    let n = 0;
    const flush = async () => {
      if (batch.length) n += (await table(m.name).createMany({ data: batch })).count;
      batch = [];
    };
    for await (const row of pgRows(m)) if (batch.push(row) >= BATCH) await flush();
    await flush();
    console.log(`loaded ${m.dbName}: ${n}`);
  });
  const env = {
    ...loadEnv({ REDIS_URL: 'redis://unused', WEB_ORIGINS: 'http://localhost', ...process.env }),
    EVENT_RETENTION_DAYS: 7,
    CHAT_PROJECTION_SHADOW_ENABLED: true,
  };
  const ctx = { env, prisma, now: () => asOf } as unknown as Parameters<typeof pruneEvents>[0];
  console.log(`pruned events: ${await pruneEvents(ctx)}, notifications: ${await pruneNotifications(ctx)}`);
}

async function verify(): Promise<boolean> {
  const cutoff = new Date(asOf.getTime() - 7 * 86_400_000);
  const pg = new Map<string, Row[]>();
  await pool(models, async (m) => {
    const rows: Row[] = [];
    for await (const row of pgRows(m)) rows.push(row);
    pg.set(m.name, rows);
  });
  // What should be left, worked out from Postgres alone.
  const archived = new Set(pg.get('AgentSession')!.flatMap((s) => (s['archivedAt'] ? [s['id']] : [])));
  const kept = new Set<unknown>();
  const touched = new Set<unknown>();
  for (const e of pg.get('AgentEvent')!)
    if ((e['createdAt'] as Date) >= cutoff || archived.has(e['sessionId'])) kept.add(e['id']);
    else touched.add(e['sessionId']);
  const keep = (name: string, f: (r: Row) => boolean) => pg.set(name, pg.get(name)!.filter(f));
  keep('AgentEvent', (r) => kept.has(r['id']));
  keep('Notification', (r) => (r['createdAt'] as Date) >= cutoff);
  for (const name of ['ChatMessage', 'ChatTurn', 'ChatTimelineEntry']) keep(name, (r) => kept.has(r['id']));
  keep('ChatTurnEvent', (r) => kept.has(r['eventId']) && kept.has(r['turnId']));
  for (const r of pg.get('ChatMessage')!) if (!kept.has(r['turnId'])) r['turnId'] = null;
  for (const r of pg.get('ChatProjectionWork')!)
    if (touched.has(r['sessionId'])) Object.assign(r, { pending: true, fullReplay: true, revision: null });

  const mongo = new Map<string, Row[]>();
  await pool(models, async (m) => {
    mongo.set(m.name, await table(m.name).findMany());
  });
  let ok = true;
  for (const m of models) {
    const want = pg.get(m.name)!;
    const got = mongo.get(m.name)!;
    if (m.name === 'ChatProjectionWork')
      for (const r of got) if (touched.has(r['sessionId'])) r['revision'] = null;
    const scalar = m.fields.filter((f) => !f.object).map((f) => f.name);
    const fields = want.length ? scalar.filter((f) => f in want[0]!) : scalar;
    const left = new Map<string, number>();
    for (const r of want) left.set(digest(r, fields), (left.get(digest(r, fields)) ?? 0) + 1);
    let extra = 0;
    for (const r of got) {
      const h = digest(r, fields);
      const n = left.get(h);
      if (!n) extra++;
      else if (n === 1) left.delete(h);
      else left.set(h, n - 1);
    }
    const missing = [...left.values()].reduce((a, b) => a + b, 0);
    if (missing || extra) ok = false;
    const added = scalar.filter((f) => want.length && !fields.includes(f));
    console.log(
      `${missing || extra ? 'DIFF' : 'ok  '} ${m.dbName}: expected ${want.length}, found ${got.length}` +
        (missing || extra ? `, missing or changed ${missing}, unexpected ${extra}` : '') +
        (added.length ? ` (not in the backup, defaults: ${added.join(', ')})` : ''),
    );
  }
  // Every foreign key points at a row that exists.
  for (const m of models)
    for (const f of m.fields) {
      const { from, to } = f;
      if (!from || !to) continue;
      const parents = new Set(mongo.get(f.type)!.map((r) => r[to]));
      const broken = mongo
        .get(m.name)!
        .filter((r) => (r[from] ?? null) !== null && !parents.has(r[from])).length;
      if (!broken) continue;
      ok = false;
      console.log(`DIFF ${m.dbName}.${from}: ${broken} rows point at a missing ${f.type}`);
    }
  const inArchive = mongo.get('AgentEvent')!.filter((e) => archived.has(e['sessionId'])).length;
  console.log(`archived chats: ${archived.size}, their events kept: ${inArchive}`);
  return ok;
}

try {
  if (mode !== 'verify') await load();
  const ok = await verify();
  console.log(ok ? 'VERIFIED: MongoDB matches the backup' : 'FAILED: see the DIFF lines');
  if (!ok) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
