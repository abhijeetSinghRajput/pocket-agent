import Fastify from 'fastify';
import type { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Traffic, trafficReport } from '../src/lib/traffic.js';

describe('Traffic', () => {
  it('adds up by operation, largest first, and starts again after a report', () => {
    const t = new Traffic();
    t.add('a', 10);
    t.add('b', 50);
    t.add('a', 5);
    expect(t.take()).toEqual([
      { op: 'b', n: 1, bytes: 50 },
      { op: 'a', n: 2, bytes: 15 },
    ]);
    expect(t.take()).toEqual([]);
  });

  it('names a database command by collection and command, never by its content', () => {
    const t = new Traffic();
    t.query('db.agent_events.insertOne({ payload: "my secret message" })');
    t.query('something else with a secret');
    const report = JSON.stringify(t.take());
    expect(report).toContain('db agent_events insertOne');
    expect(report).toContain('db other');
    expect(report).not.toContain('secret');
  });

  it('counts only what each response added to a keep-alive connection', () => {
    const t = new Traffic();
    const socket = { bytesWritten: 300 } as { bytesWritten: number };
    t.response('http GET /x', socket as Socket);
    socket.bytesWritten = 450;
    t.response('http GET /x', socket as Socket);
    expect(t.take()).toEqual([{ op: 'http GET /x', n: 2, bytes: 450 }]);
  });

  it('counts real responses by route, headers included, without the id in the address', async () => {
    const t = new Traffic();
    const app = Fastify();
    trafficReport(app, t);
    app.get('/chats/:id', async () => ({ text: 'x'.repeat(1_000) }));
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      for (const id of ['one', 'two']) await (await fetch(`${base}/chats/${id}`)).text();
      await new Promise((r) => setTimeout(r, 50)); // the count is taken once the response is out
      const [row] = t.take();
      expect(row).toMatchObject({ op: 'http GET /chats/:id', n: 2 });
      expect(row!.bytes).toBeGreaterThan(2_000);
      expect(row!.bytes).toBeLessThan(3_000);
    } finally {
      await app.close();
    }
  });
});
