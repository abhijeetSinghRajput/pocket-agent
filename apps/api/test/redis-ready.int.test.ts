// The first connection of a busy process: its ready check (INFO) answers after the 3 s commandTimeout.
// 1 Jan 2027, two-instances with files in parallel: `await redis.connect()` rejected with "Connection
// is closed." although the client reconnects and is ready moments later (as the server relies on).
import net from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createRedis } from '../src/infra.js';
import { connectWhenReady } from './helpers.js';

const INFO = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
let server: net.Server;
let port = 0;
let connections = 0;

/** Just enough RESP: INFO (late on the first connection, past the 3 s command timeout), PING, the rest OK. */
beforeAll(async () => {
  server = net.createServer((socket) => {
    const first = ++connections === 1;
    let buf = '';
    socket.on('error', () => undefined);
    socket.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        const m = /^\*(\d+)\r\n/.exec(buf);
        if (!m) return;
        const parts: string[] = [];
        let rest = buf.slice(m[0].length);
        for (let i = 0; i < Number(m[1]); i++) {
          const b = /^\$(\d+)\r\n/.exec(rest);
          if (!b || rest.length < b[0].length + Number(b[1]) + 2) return; // wait for the rest
          parts.push(rest.slice(b[0].length, b[0].length + Number(b[1])));
          rest = rest.slice(b[0].length + Number(b[1]) + 2);
        }
        buf = rest;
        const cmd = parts[0]!.toUpperCase();
        const reply =
          cmd === 'INFO' ? `$${INFO.length}\r\n${INFO}\r\n` : cmd === 'PING' ? '+PONG\r\n' : '+OK\r\n';
        if (cmd === 'INFO' && first) setTimeout(() => socket.destroyed || socket.write(reply), 3_500);
        else socket.write(reply);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});

it('a ready check slower than the command timeout fails `connect()`, but the client recovers', { timeout: 20_000 }, async () => {
  connections = 0;
  const plain = createRedis(`redis://127.0.0.1:${port}`);
  plain.on('error', () => undefined);
  await expect(plain.connect()).rejects.toThrow('Connection is closed.');
  plain.disconnect();

  connections = 0;
  const redis = createRedis(`redis://127.0.0.1:${port}`);
  redis.on('error', () => undefined);
  await connectWhenReady(redis);
  expect(redis.status).toBe('ready');
  expect(connections).toBeGreaterThanOrEqual(2); // the first attempt was the slow one
  expect(await redis.ping()).toBe('PONG');
  redis.disconnect();
});

it('gives up with a clear error when Redis never becomes ready', { timeout: 10_000 }, async () => {
  const dead = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
  const redis = createRedis(`redis://127.0.0.1:${(dead.address() as net.AddressInfo).port}`);
  redis.on('error', () => undefined);
  await expect(connectWhenReady(redis, 2_000)).rejects.toThrow(/Redis not ready within 2000 ms/);
  redis.disconnect();
  await new Promise((r) => dead.close(r));
});
