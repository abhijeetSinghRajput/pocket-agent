import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InflightCommands } from '../src/inflight-commands.js';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const message = (commandId: string, at: string) =>
  ({
    eventId: crypto.randomUUID(),
    v: 1,
    eventType: 'command.execute',
    timestamp: at,
    sessionId: crypto.randomUUID(),
    payload: {
      commandId,
      commandType: 'instruction',
      text: 'hello',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  }) as never;

describe('chat messages kept across a restart (phone test 2026-12-18)', () => {
  it('a message taken but never handed over is there after a restart; one with an outcome is not', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'pa-inflight-'));
    dirs.push(home);
    const a = new InflightCommands(home);
    const lost = crypto.randomUUID();
    const done = crypto.randomUUID();
    a.add(message(lost, '2026-12-18T17:23:00.000Z'));
    a.add(message(done, '2026-12-18T17:22:00.000Z'));
    a.settle(lost, 'Delivered'); // delivered to the PC is not handed to the agent
    a.settle(done, 'Executing');
    // The process stops here; a new one starts.
    const b = new InflightCommands(home);
    const left = b.takeLeftovers();
    expect(left.map((m) => (m as { payload: { commandId: string } }).payload.commandId)).toEqual([lost]);
    expect(new InflightCommands(home).takeLeftovers()).toEqual([]);
  });

  it('keeps only chat messages', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'pa-inflight-'));
    dirs.push(home);
    const a = new InflightCommands(home);
    const m = message(crypto.randomUUID(), '2026-12-18T17:23:00.000Z') as {
      payload: { commandType: string };
    };
    m.payload.commandType = 'interrupt';
    a.add(m as never);
    expect(new InflightCommands(home).takeLeftovers()).toEqual([]);
  });
});
