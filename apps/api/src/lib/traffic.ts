import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';

/**
 * Counts the bytes this server sends, by operation, so a change in outbound traffic can be traced to
 * its cause. Only names (route, event type, collection and command) and sizes are kept or logged:
 * never an id, a query or any content.
 */
export class Traffic {
  private ops = new Map<string, { n: number; bytes: number }>();
  private seen = new WeakMap<Socket, number>();

  add(op: string, bytes: number): void {
    const o = this.ops.get(op);
    if (o) {
      o.n++;
      o.bytes += bytes;
    } else this.ops.set(op, { n: 1, bytes });
  }

  /**
   * A database command as Prisma reports it. Its text is close to what goes over the wire (within
   * about 15% for large commands; 350 bytes are added for what the driver sends around each).
   */
  query(text: string): void {
    const m = /^db\.(\w+)\.(\w+)\(/.exec(text);
    this.add(m ? `db ${m[1]} ${m[2]}` : 'db other', Buffer.byteLength(text) + COMMAND_OVERHEAD);
  }

  /** The bytes a keep-alive connection sent since its previous response, headers included. */
  response(op: string, socket: Socket): void {
    const total = socket.bytesWritten ?? 0;
    this.add(op, total - (this.seen.get(socket) ?? 0));
    this.seen.set(socket, total);
  }

  /** The totals since the last call, largest first. */
  take(): Array<{ op: string; n: number; bytes: number }> {
    const out = [...this.ops].map(([op, o]) => ({ op, ...o })).sort((a, b) => b.bytes - a.bytes);
    this.ops.clear();
    return out;
  }
}

const COMMAND_OVERHEAD = 350;
const REPORT_MS = 15 * 60_000;
const TOP = 20;

/** Everything the machine sent since it started (Linux), Redis included; undefined elsewhere. */
async function machineSent(): Promise<number | undefined> {
  const text = await readFile('/proc/net/dev', 'utf8').catch(() => '');
  let sum: number | undefined;
  for (const line of text.split('\n')) {
    const [name, rest] = line.split(':');
    if (!rest || name!.trim() === 'lo') continue;
    const sent = Number(rest.trim().split(/\s+/)[8]);
    if (Number.isFinite(sent)) sum = (sum ?? 0) + sent;
  }
  return sum;
}

/** Logs what was sent every 15 minutes: `outbound traffic` with the largest operations. */
export function trafficReport(app: FastifyInstance, traffic: Traffic): void {
  app.addHook('onResponse', async (req) => {
    traffic.response(`http ${req.method} ${req.routeOptions.url ?? 'unknown'}`, req.raw.socket);
  });
  let before: number | undefined;
  void machineSent().then((n) => (before = n));
  const report = async () => {
    const now = await machineSent();
    const machineBytes = now !== undefined && before !== undefined ? now - before : undefined;
    before = now;
    const ops = traffic.take();
    app.log.info(
      {
        minutes: REPORT_MS / 60_000,
        bytes: ops.reduce((sum, o) => sum + o.bytes, 0),
        machineBytes,
        top: ops.slice(0, TOP),
      },
      'outbound traffic',
    );
  };
  const timer = setInterval(() => void report(), REPORT_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
