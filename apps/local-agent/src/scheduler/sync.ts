import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createEvent, type SyncItem } from '@pocket-agent/protocol';
import { z } from 'zod';
import { renameRetrying } from '../integrations/atomic-rename.js';
import type { StoreChange, WorkflowStore } from './store.js';

/**
 * The PC's sync outbox (plan §5.2): every store change gets a per-device, increasing `seq` and is
 * appended to `<home>/sync/outbox.jsonl` before it is sent, so nothing is lost across restarts. The
 * cloud applies items in order and acknowledges the highest seq; acknowledged items are dropped.
 *
 * Items are kept inside one frame: logs are already short, and step outputs over the frame budget
 * are replaced by a marker here (the full copy stays in the PC's store).
 */

/** Per-item budget so a batch frame stays under the 256 KB envelope limit. */
export const ITEM_MAX_BYTES = 120 * 1024;
const BATCH_MAX_BYTES = 200 * 1024;
const BATCH_MAX_ITEMS = 400;
const RESEND_AFTER_MS = 30_000;

const State = z.object({
  nextSeq: z.number().int().min(1),
  ackedSeq: z.number().int().min(0),
  /** When the last change was queued (ms): on start, what the store changed after it is queued again. */
  lastAt: z.number().optional(),
});
/** File times and the clock can differ slightly; re-sending a little more is harmless (upserts). */
const RECOVER_MARGIN_MS = 5_000;
type QueuedItem = SyncItem;

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null), 'utf8');

/** Keeps one item inside the frame budget (never drops a revision or a state). */
export function fitItem(change: StoreChange): StoreChange | null {
  if (change.op === 'tombstone' || size(change.data) <= ITEM_MAX_BYTES) return change;
  const data = { ...(change.data as Record<string, unknown>) };
  switch (change.entity) {
    case 'step':
      data['output'] = {
        truncated: true,
        note: 'Too large for the cloud copy; the full output is on the PC.',
      };
      if (typeof data['finalText'] === 'string')
        data['finalText'] = (data['finalText'] as string).slice(0, 20_000) + '\n… (truncated)';
      return size(data) <= ITEM_MAX_BYTES ? { ...change, data } : null;
    case 'log':
      return { ...change, data: { ...data, data: { truncated: true } } };
    default:
      // A skill or revision too large for one frame stays on the PC only (shown as such in the app).
      return null;
  }
}

export class SyncOutbox {
  private state: z.infer<typeof State> = { nextSeq: 1, ackedSeq: 0 };
  private queue: QueuedItem[] = [];
  private inflight: { upTo: number; at: number } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private loaded = false;
  online = false;
  dropped = 0;

  constructor(
    private readonly opts: {
      home: string;
      store: WorkflowStore;
      send: (frame: unknown) => boolean;
      log: (level: 'info' | 'warn', msg: string) => void;
      now?: () => number;
    },
  ) {}

  private get dir() {
    return path.join(this.opts.home, 'sync');
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const raw = await readFile(path.join(this.dir, 'state.json'), 'utf8').catch(() => null);
    const parsed = raw ? State.safeParse(JSON.parse(raw)) : null;
    if (parsed?.success) this.state = parsed.data;
    const lines = (await readFile(path.join(this.dir, 'outbox.jsonl'), 'utf8').catch(() => '')).split('\n');
    this.queue = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line) as QueuedItem;
        if (item.seq > this.state.ackedSeq) this.queue.push(item);
        if (item.seq >= this.state.nextSeq) this.state.nextSeq = item.seq + 1;
      } catch {
        /* torn last line after a crash */
      }
    }
    this.loaded = true;
  }

  private async saveState(): Promise<void> {
    const file = path.join(this.dir, 'state.json');
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), 'utf8');
    await renameRetrying(tmp, file);
  }

  /** Records a store change (called from WorkflowStore.onChange). */
  enqueue(change: StoreChange): Promise<void> {
    return this.locked(async () => {
      if (!this.loaded) await this.load();
      await this.add(change);
    });
  }

  /**
   * On start: queues again whatever the store changed after the last queued change. A change that
   * was written but not yet queued when the agent stopped (a crash, a kill, a power cut) would
   * otherwise never reach the cloud. Returns how many items were queued.
   */
  recover(): Promise<number> {
    return this.locked(async () => {
      if (!this.loaded) await this.load();
      const since = this.state.lastAt;
      if (since === undefined) return 0;
      let n = 0;
      for await (const change of this.opts.store.changedSince(since - RECOVER_MARGIN_MS)) {
        await this.add(change);
        n++;
      }
      if (n) this.opts.log('info', `sync: queued ${n} recent change(s) again after the last stop`);
      return n;
    });
  }

  private async add(change: StoreChange): Promise<void> {
    {
      const fitted = fitItem(change);
      if (!fitted) {
        this.dropped++;
        this.opts.log(
          'warn',
          `sync: ${change.entity} ${change.key} is too large for the cloud copy; kept on this PC only`,
        );
        return;
      }
      const item: QueuedItem = {
        seq: this.state.nextSeq++,
        entity: fitted.entity,
        op: fitted.op,
        key: fitted.key,
        ...(fitted.data !== undefined ? { data: fitted.data } : {}),
      };
      await appendFile(path.join(this.dir, 'outbox.jsonl'), JSON.stringify(item) + '\n', 'utf8');
      this.state.lastAt = this.now();
      await this.saveState();
      this.queue.push(item);
      this.flushSoon();
    }
  }

  private flushTimer: NodeJS.Timeout | null = null;
  private flushSoon() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 250);
    this.flushTimer.unref?.();
  }

  /** Sends the next batch if connected and nothing is waiting for an ack (or the ack is overdue). */
  flush(): void {
    if (!this.online || !this.queue.length) return;
    if (this.inflight && this.now() - this.inflight.at < RESEND_AFTER_MS) return;
    const items: QueuedItem[] = [];
    let bytes = 0;
    for (const item of this.queue) {
      const s = size(item);
      if (items.length && (bytes + s > BATCH_MAX_BYTES || items.length >= BATCH_MAX_ITEMS)) break;
      items.push(item);
      bytes += s;
    }
    if (!items.length) return;
    const sent = this.opts.send(createEvent('workflow.sync', { fromSeq: items[0]!.seq, items }));
    if (sent) this.inflight = { upTo: items.at(-1)!.seq, at: this.now() };
  }

  /** The cloud applied everything up to `seq`. */
  onAck(seq: number, rejected: Array<{ seq: number; error: string }> = []): Promise<void> {
    return this.locked(async () => {
      for (const r of rejected) this.opts.log('warn', `sync item ${r.seq} refused by the cloud: ${r.error}`);
      if (seq > this.state.ackedSeq) {
        this.state.ackedSeq = seq;
        this.queue = this.queue.filter((i) => i.seq > seq);
        await this.saveState();
        await this.compact();
      }
      this.inflight = null;
      this.flush();
    });
  }

  /** After connect: the cloud says how far it got. Behind what the PC dropped → full resync. */
  onState(cloudAcked: number): Promise<void> {
    return this.locked(async () => {
      if (!this.loaded) await this.load();
      this.inflight = null;
      if (cloudAcked < this.state.ackedSeq || cloudAcked >= this.state.nextSeq) {
        // The cloud lost items this PC already dropped, or this PC lost its own outbox: send the whole
        // store again, numbered right after what the cloud has (it upserts, so repeats are harmless).
        this.opts.log(
          'warn',
          `sync: the cloud copy (${cloudAcked}) and this PC (${this.state.ackedSeq}) disagree; sending everything again`,
        );
        await this.rebuild(cloudAcked);
      } else if (cloudAcked > this.state.ackedSeq) {
        this.state.ackedSeq = cloudAcked;
        this.queue = this.queue.filter((i) => i.seq > cloudAcked);
        await this.saveState();
      }
      this.flush();
    });
  }

  /** The cloud asked for everything again (a gap or a reset on its side). */
  onResync(): Promise<void> {
    return this.locked(async () => {
      this.inflight = null;
      await this.rebuild(0);
      this.flush();
    });
  }

  /** Queues the whole store, numbered from `after + 1` (plan §5.2 full resync). */
  private async rebuild(after: number): Promise<void> {
    this.state = { nextSeq: after + 1, ackedSeq: after, lastAt: this.now() };
    this.queue = [];
    await writeFile(path.join(this.dir, 'outbox.jsonl'), '', 'utf8');
    const lines: string[] = [];
    for await (const change of this.opts.store.everything()) {
      const fitted = fitItem(change);
      if (!fitted) continue;
      const item: QueuedItem = {
        seq: this.state.nextSeq++,
        entity: fitted.entity,
        op: fitted.op,
        key: fitted.key,
        ...(fitted.data !== undefined ? { data: fitted.data } : {}),
      };
      this.queue.push(item);
      lines.push(JSON.stringify(item));
    }
    if (lines.length) await appendFile(path.join(this.dir, 'outbox.jsonl'), lines.join('\n') + '\n', 'utf8');
    await this.saveState();
  }

  /** Rewrites the outbox file without acknowledged items once it has grown. */
  private async compact(): Promise<void> {
    const file = path.join(this.dir, 'outbox.jsonl');
    const raw = await readFile(file, 'utf8').catch(() => '');
    if (raw.length < 512 * 1024) return;
    const tmp = `${file}.tmp`;
    await writeFile(
      tmp,
      this.queue.map((i) => JSON.stringify(i)).join('\n') + (this.queue.length ? '\n' : ''),
      'utf8',
    );
    await renameRetrying(tmp, file);
  }

  setOnline(on: boolean): void {
    this.online = on;
    this.inflight = null;
    if (on) this.flush();
  }

  /** For tests and status. */
  get pending(): number {
    return this.queue.length;
  }
  get acked(): number {
    return this.state.ackedSeq;
  }
  /** Waits for queued writes (tests). */
  settle(): Promise<unknown> {
    return this.chain;
  }
}
