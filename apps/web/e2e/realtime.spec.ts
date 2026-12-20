// Real-time end to end (owner request 2026-12-20): a real browser, the real API and real Local Agent processes.
// Measures what the dashboard actually asks the API for while it is live, the live traffic, and how fast events
// reach the screen; checks keepalives, missed-event recovery after a network drop, and Redis recovery.
// Numbers go to test-results/realtime-metrics.json (and the console).
import { expect, test, type Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { agentEnv, cli, hookPayloads, relay, RELAY, startAgent, type AgentProcess } from './agent';
import { API, registerViaApi } from './helpers';

test.describe.configure({ mode: 'serial' });

const METRICS = 'test-results/realtime-metrics.json';
function record(name: string, data: Record<string, unknown>) {
  mkdirSync('test-results', { recursive: true });
  const line = JSON.stringify({ name, project: test.info().project.name, ...data });
  appendFileSync(METRICS, `${line}\n`);
  console.log(`[realtime] ${line}`);
}

/** Every API request the page makes, and every live frame it receives (time, size, text). */
function watch(page: Page) {
  const api: Array<{ path: string; at: number }> = [];
  const frames: Array<{ at: number; size: number; text: string }> = [];
  const sockets: number[] = [];
  page.on('request', (r) => {
    const u = r.url();
    if (u.startsWith(API)) api.push({ path: new URL(u).pathname, at: Date.now() });
  });
  page.on('websocket', (ws) => {
    if (!ws.url().includes('/ws/client')) return;
    sockets.push(Date.now());
    ws.on('framereceived', (f) => {
      const text = typeof f.payload === 'string' ? f.payload : f.payload.toString();
      frames.push({ at: Date.now(), size: text.length, text });
    });
  });
  const between = (from: number, to = Date.now()) => ({
    requests: api.filter((r) => r.at >= from && r.at <= to),
    frames: frames.filter((f) => f.at >= from && f.at <= to),
  });
  const frameAfter = (from: number, match: (text: string) => boolean) =>
    frames.find((f) => f.at >= from && match(f.text));
  return { api, frames, sockets, between, frameAfter };
}

/**
 * Routes the dashboard's live connection through the test: `cut()` closes it (a dropped network), `silence()` stops
 * passing frames both ways without closing (a connection that died silently: only the app's watchdog notices).
 */
async function controlLive(page: Page) {
  let silent = false;
  const open: Array<() => void> = [];
  await page.routeWebSocket(/\/ws\/client/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => {
      if (!silent) ws.send(m);
    });
    ws.onMessage((m) => {
      if (!silent) server.send(m);
    });
    open.push(() => {
      void ws.close();
      void server.close();
    });
  });
  return {
    cut: () => open.splice(0).forEach((close) => close()),
    silence: () => (silent = true),
    restore: () => (silent = false),
  };
}

async function pairedAgent(page: Page): Promise<{ env: ReturnType<typeof agentEnv>; agent: AgentProcess }> {
  const env = agentEnv();
  const res = await page.request.post(`${API}/devices/pairing-codes`, {
    headers: { origin: 'http://localhost:3000' },
  });
  cli(env, 'pair', ((await res.json()) as { code: string }).code, '--api', API, '--name', 'Realtime PC');
  cli(env, 'hooks', 'install');
  cli(env, 'approvals', 'enable');
  const agent = startAgent(env);
  await expect.poll(() => agent.output()).toContain('Connected to');
  return { env, agent };
}

async function setAway(page: Page, agent: AgentProcess) {
  await page.goto('/devices');
  const away = page.getByTestId('away-switch');
  await expect(away).toBeVisible();
  // Already on: switched off and on again, so the PC is seen to take it (as in approvals.spec).
  if ((await away.getAttribute('aria-checked')) === 'true') {
    await away.click();
    await expect(away).toHaveAttribute('aria-checked', 'false');
  }
  await away.click();
  await expect(away).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => agent.output()).toContain('Away mode ON');
}

/** A held permission request (the relay blocks until decided), started without waiting. */
function askPermission(
  env: { POCKET_AGENT_HOME: string },
  h: Record<string, Record<string, unknown>>,
  command: string,
) {
  const id = `toolu_${randomUUID().slice(0, 8)}`;
  const tool_input = { command, description: 'realtime e2e' };
  relay(env, { ...h['PreToolUse']!, tool_use_id: id, tool_input });
  const child = spawn(process.execPath, [RELAY, '--pocket-agent-hook', '--home', env.POCKET_AGENT_HOME], {
    env: { ...process.env, POCKET_AGENT_MANAGED_SESSION: undefined, CLAUDE_ENV_FILE: undefined },
  });
  let stdout = '';
  child.stdout.on('data', (d) => (stdout += d));
  const done = new Promise<string>((r) => child.on('exit', () => r(stdout)));
  child.stdin.end(JSON.stringify({ ...h['PermissionRequest']!, tool_input }));
  return done;
}

const isLive = (w: ReturnType<typeof watch>) => w.sockets.length > 0;

test('a newly paired PC appears live; an idle dashboard asks the API for nothing; keepalives arrive', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await registerViaApi(page.request, 'Realtime E2E');
  const w = watch(page);
  // The first PC (paired through the API, so the dashboard opens), then the one under test.
  const first = await pairedAgent(page);
  try {
    await page.goto('/devices');
    await expect(page.getByTestId('device-row').first()).toBeVisible();
    await page.waitForTimeout(3000); // settle: first loads, the socket opens
    expect(isLive(w)).toBe(true);

    // Pairing: the PC pairs from its own terminal; the dashboard hears it.
    const env = agentEnv();
    const res = await page.request.post(`${API}/devices/pairing-codes`, {
      headers: { origin: 'http://localhost:3000' },
    });
    const code = ((await res.json()) as { code: string }).code;
    const t0 = Date.now();
    cli(env, 'pair', code, '--api', API, '--name', 'Second PC');
    await expect(page.getByTestId('device-row').filter({ hasText: 'Second PC' })).toBeVisible({
      timeout: 15_000,
    });
    const shown = Date.now();
    const event = w.frameAfter(t0, (t) => t.includes('device.status.changed'));
    record('pairing', {
      pairCommandToScreenMs: shown - t0,
      eventArrivedMs: event ? event.at - t0 : null,
      requests: w.between(t0, shown + 2000).requests.map((r) => `${r.path} +${r.at - t0}ms`),
      events: w
        .between(t0, shown + 2000)
        .frames.filter((f) => !f.text.includes('keepalive'))
        .map((f) => {
          const e = JSON.parse(f.text) as { eventType: string; eventId: string };
          return `${e.eventType} ${e.eventId.slice(0, 8)} +${f.at - t0}ms`;
        }),
      openSockets: w.sockets.length,
    });
    expect(event).toBeTruthy();

    // Idle for 30 s while live: no polling; a keepalive frame (every 25 s) keeps the connection checked.
    const idleFrom = Date.now();
    await page.waitForTimeout(30_000);
    const idle = w.between(idleFrom);
    const keepalives = idle.frames.filter((f) => f.text.includes('keepalive'));
    const events = idle.frames.filter((f) => !f.text.includes('keepalive'));
    // A request within 2 s after an event was asked for by that event; anything else is polling.
    const polled = idle.requests.filter((r) => !events.some((e) => r.at >= e.at && r.at - e.at < 2000));
    record('idle-30s-devices', {
      requests: idle.requests.length,
      requestPaths: idle.requests.map((r) => r.path),
      polledPaths: polled.map((r) => r.path),
      frames: idle.frames.length,
      eventTypes: events.map((e) => (JSON.parse(e.text) as { eventType?: string }).eventType),
      bytes: idle.frames.reduce((n, f) => n + f.size, 0),
      keepalives: keepalives.length,
    });
    expect(keepalives.length).toBeGreaterThanOrEqual(1);
    // Only the approvals' 30 s safety net polls while live.
    expect(polled.every((r) => r.path === '/approvals')).toBe(true);
  } finally {
    first.agent.kill();
  }
});

test('an approval arrives whole in its event, is decided in place, and survives a dropped connection', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await registerViaApi(page.request, 'Realtime Approvals');
  const w = watch(page);
  const live = await controlLive(page);
  const { env, agent } = await pairedAgent(page);
  try {
    const h = hookPayloads(randomUUID(), String.raw`C:\work\realtime`);
    relay(env, h['SessionStart']!);
    await setAway(page, agent);
    await page.goto('/approvals');
    await page.waitForTimeout(3000);

    // A new request: on screen from the event alone (no /approvals fetch for it).
    const t0 = Date.now();
    const allowed = askPermission(env, h, 'npm run release');
    const card = page.getByTestId('approval-card').filter({ hasText: 'npm run release' });
    await expect(card).toBeVisible({ timeout: 15_000 });
    const shown = Date.now();
    const created = w.frameAfter(t0, (t) => t.includes('approval.created'));
    const fetchesForNew = w.between(t0, shown).requests.filter((r) => r.path === '/approvals');
    record('approval-created', {
      requestToScreenMs: shown - t0,
      eventArrivedMs: created ? created.at - t0 : null,
      eventCarriesApproval: !!created?.text.includes('"approval":'),
      approvalsFetches: fetchesForNew.length,
      eventBytes: created?.size ?? null,
    });
    expect(created?.text).toContain('"approval":');

    // Decided: the card goes from the event, no fetch of the list.
    const t1 = Date.now();
    await card.getByRole('button', { name: 'Allow', exact: true }).click();
    expect(JSON.parse(await allowed).hookSpecificOutput.decision.behavior).toBe('allow');
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    const gone = Date.now();
    record('approval-decided', {
      clickToGoneMs: gone - t1,
      requests: w.between(t1, gone).requests.map((r) => r.path),
    });

    // Connection cut: a request made right after shows up once the app is back (reconnect + catch-up).
    const cutAt = Date.now();
    live.cut();
    const missed = askPermission(env, h, 'npm run missed-while-cut');
    const missedCard = page.getByTestId('approval-card').filter({ hasText: 'npm run missed-while-cut' });
    await expect(missedCard).toBeVisible({ timeout: 40_000 });
    const reopened = w.sockets.find((t) => t > cutAt);
    record('recovery-after-cut', {
      cutToReconnectMs: reopened ? reopened - cutAt : null,
      cutToShownMs: Date.now() - cutAt,
      requests: w.between(cutAt).requests.map((r) => r.path),
    });
    await missedCard.getByRole('button', { name: 'Deny' }).click();
    await missed;
  } finally {
    agent.kill();
  }
});

test('when the server loses Redis and gets it back, the dashboard catches up and events flow again', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await registerViaApi(page.request, 'Realtime Redis');
  const w = watch(page);
  const { env, agent } = await pairedAgent(page);
  try {
    const h = hookPayloads(randomUUID(), String.raw`C:\work\redis`);
    relay(env, h['SessionStart']!);
    await setAway(page, agent);
    await page.goto('/approvals');
    await page.waitForTimeout(3000);

    const t0 = Date.now();
    // Drops the dev API's pub/sub connection, as a Redis restart would.
    execFileSync('docker', [
      'exec',
      'pocket-agent-dev-redis-1',
      'redis-cli',
      'CLIENT',
      'KILL',
      'TYPE',
      'pubsub',
    ]);
    await expect.poll(() => !!w.frameAfter(t0, (t) => t.includes('resync')), { timeout: 15_000 }).toBe(true);
    const resync = w.frameAfter(t0, (t) => t.includes('resync'))!;
    const after = Date.now();
    const pending = askPermission(env, h, 'npm run after-redis');
    const card = page.getByTestId('approval-card').filter({ hasText: 'npm run after-redis' });
    await expect(card).toBeVisible({ timeout: 15_000 });
    record('redis-recovery', {
      killToResyncMs: resync.at - t0,
      refetchesOnResync: w.between(resync.at, resync.at + 3000).requests.map((r) => r.path),
      requestToScreenAfterMs: Date.now() - after,
    });
    await card.getByRole('button', { name: 'Deny' }).click();
    await pending;
  } finally {
    agent.kill();
  }
});

test('a connection that dies silently is noticed by the watchdog; the app polls, reconnects and catches up', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await registerViaApi(page.request, 'Realtime Watchdog');
  const w = watch(page);
  const live = await controlLive(page);
  const { env, agent } = await pairedAgent(page);
  try {
    const h = hookPayloads(randomUUID(), String.raw`C:\work\watchdog`);
    relay(env, h['SessionStart']!);
    await setAway(page, agent);
    await page.goto('/approvals');
    await page.waitForTimeout(30_000); // a first keepalive: the app now knows the server sends them

    const deadAt = Date.now();
    live.silence();
    const pending = askPermission(env, h, 'npm run during-silence');
    const card = page.getByTestId('approval-card').filter({ hasText: 'npm run during-silence' });
    // Shown by the approvals' 30 s safety net (frames are lost, requests aren't) well before the watchdog fires.
    await expect(card).toBeVisible({ timeout: 120_000 });
    const shown = Date.now();
    // Still silent: the watchdog drops the connection (70 s without a frame) and the app opens a new one.
    await expect.poll(() => w.sockets.some((t) => t > deadAt), { timeout: 120_000 }).toBe(true);
    const reopened = w.sockets.find((t) => t > deadAt)!;
    live.restore();
    record('silent-connection', {
      silenceToShownMs: shown - deadAt,
      silenceToReconnectMs: reopened - deadAt,
      requestsWhileSilent: w.between(deadAt, reopened).requests.map((r) => r.path),
    });
    await card.getByRole('button', { name: 'Deny' }).click();
    await pending;
  } finally {
    agent.kill();
  }
});
