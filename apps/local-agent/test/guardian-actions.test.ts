import {
  GUARDIAN_ACTION_TTL_MS as P_TTL,
  GUARDIAN_ACTIONS_POLL_PATH as P_POLL,
  GUARDIAN_ACTIONS_RESULT_PATH as P_RESULT,
  GUARDIAN_DIAGNOSTICS_MAX_BYTES as P_MAX,
  GUARDIAN_DIAGNOSTICS_PATH as P_DIAG,
  GUARDIAN_POLL_HOLD_MS as P_HOLD,
  GUARDIAN_DEVICE_HEADER as P_DEVICE_HEADER,
  GUARDIAN_SIGNATURE_HEADER as P_SIG_HEADER,
  GuardianActionEnvelope,
  GuardianActionResultPayload,
  GuardianDiagnosticsPayload,
  GuardianActionType,
  GuardianPollPayload,
} from '@pocket-agent/protocol';
import { generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { desiredStateFile, readDesiredState, setDesiredStopped } from '../src/desired-state.js';
import {
  ACTION_TYPES,
  ACTIONS_OFF,
  ActionJournal,
  actionsJournalFile,
  GUARDIAN_ACTION_TTL_MS,
  GUARDIAN_ACTIONS_POLL_PATH,
  GUARDIAN_ACTIONS_RESULT_PATH,
  GUARDIAN_DIAGNOSTICS_PATH,
  GUARDIAN_DEVICE_HEADER,
  GUARDIAN_POLL_HOLD_MS,
  GUARDIAN_SIGNATURE_HEADER,
  GuardianActions,
  STOPPED_MID_ACTION,
  STOPPED_ON_PURPOSE,
  UPDATE_RUNNING,
  verifyAction,
  type ActionContext,
} from '../src/guardian/actions.js';
import { actionKeys, PINNED_ACTION_KEYS, testActionKeysFile } from '../src/guardian/action-keys.js';
import { DIAGNOSTICS_MAX_BYTES } from '../src/guardian/diagnostics.js';
import { guardianConfigFile, guardianSlotDir } from '../src/guardian/paths.js';
import type { LockRole, LockState } from '../src/instance-lock.js';
import { readIntent, setIntent } from '../src/intent.js';
import type { Run } from '../src/scheduled-task.js';
import { supervisorScript } from '../src/supervisor-config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DEVICE = '0190c1a0-0000-7000-8000-000000000001';
const OTHER = '0190c1a0-0000-7000-8000-000000000002';
const USER = '0190c1a0-0000-7000-8000-0000000000aa';
const api = generateKeyPairSync('ed25519');
const rogue = generateKeyPairSync('ed25519');
const guardianKey = generateKeyPairSync('ed25519');
const CONHOST = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'conhost.exe');
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');

function signAction(
  over: Partial<GuardianActionEnvelope> & Record<string, unknown> = {},
  now = Date.now(),
  key = api.privateKey,
) {
  const env = {
    v: 1,
    actionId: randomUUID(),
    deviceId: DEVICE,
    type: 'status',
    params: {},
    requestedBy: USER,
    issuedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 110_000).toISOString(),
    keyId: 'test-key',
    ...over,
  };
  const action = JSON.stringify(env);
  return { env, signed: { action, signature: sign(null, Buffer.from(action), key).toString('base64') } };
}

/** A fake schtasks.exe: installed task names, their status, every call. */
function schtasks(installed: Set<string>, status = 'Ready') {
  const calls: string[] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args.slice(0, 2).join(' '));
    const name = args[args.indexOf('/TN') + 1]!;
    if (args[0] === '/Query')
      return installed.has(name)
        ? {
            code: 0,
            stdout: args.includes('CSV') ? `"${name}","N/A","${status}"` : '<Command>c</Command>',
            stderr: '',
          }
        : { code: 1, stdout: '', stderr: '' };
    if (args[0] === '/Create') installed.add(name);
    if (args[0] === '/Delete') installed.delete(name);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

function makeHome() {
  const h = mkdtempSync(path.join(os.tmpdir(), 'pa-gact-unit-'));
  dirs.push(h);
  mkdirSync(guardianSlotDir(h, 'a'), { recursive: true });
  writeFileSync(path.join(guardianSlotDir(h, 'a'), 'supervisor.js'), '// known supervisor');
  writeFileSync(
    guardianConfigFile(h),
    JSON.stringify({
      schema: 1,
      slot: 'a',
      version: 't',
      home: h,
      nodePath: process.execPath,
      prefix: path.join(h, 'npm'),
      userId: 'PC\\me',
      supervisorTask: 'Pocket Agent unit-test',
      guardianTask: 'Pocket Agent Guardian unit-test',
      guardianAction: { command: CONHOST, args: [] },
      supervisorAction: {
        command: CONHOST,
        args: ['--headless', process.execPath, supervisorScript(h), '--home', h],
      },
      // A loopback API: a test on this PC (test keys are honoured only then).
      endpoints: ['http://127.0.0.1:9'],
    }),
  );
  writeFileSync(
    path.join(h, 'supervisor.json'),
    JSON.stringify({ version: 't', nodePath: 'node', cliPath: 'cli.js' }),
  );
  mkdirSync(path.dirname(supervisorScript(h)), { recursive: true });
  writeFileSync(supervisorScript(h), '// known supervisor');
  writeFileSync(testActionKeysFile(h), JSON.stringify({ 'test-key': spki(api.publicKey) }));
  setIntent(h, { supervision: 'on', guardian: 'on', guardianActions: 'on' });
  return h;
}

interface Sent {
  path: string;
  payload: Record<string, unknown>;
  signatureOk: boolean;
  raw: boolean;
  device: string | null;
}
type Revocation401 = '401-signed' | '401-unsigned' | '401-rogue' | '401-wrong-nonce' | '401-other-pc';

/** The fake API: queued poll answers, recorded requests, a fake clock, fake locks. */
function harness(
  home: string,
  opts: Partial<ActionContext> & { resultStatus?: number; onSleep?: () => void } = {},
) {
  let clock = Date.now();
  const sent: Sent[] = [];
  const polls: Array<unknown[] | Error | number | Revocation401> = [];
  const locks: Record<LockRole, LockState> = {
    agent: { state: 'held', info: { role: 'agent', pid: 100, version: '3.17.1', since: 0 } },
    supervisor: { state: 'held', info: { role: 'supervisor', pid: 50, version: '3.17.1', since: 0 } },
    guardian: { state: 'free' },
    update: { state: 'free' },
  };
  let resultStatus = opts.resultStatus ?? 204;
  const fetchFn = (async (url: URL | string, init?: RequestInit) => {
    const u = new URL(String(url));
    // The diagnostics upload is raw bytes, signed in a header; everything else is { payload, signature }.
    const headers = new Headers(init?.headers);
    const raw = headers.get('content-type') === 'application/octet-stream';
    const body = raw
      ? {
          payload: Buffer.from(init!.body as Uint8Array).toString('utf8'),
          signature: headers.get(GUARDIAN_SIGNATURE_HEADER) ?? '',
        }
      : (JSON.parse(String(init?.body ?? '{}')) as { payload: string; signature: string });
    const signatureOk = verify(
      null,
      Buffer.from(body.payload),
      guardianKey.publicKey,
      Buffer.from(body.signature, 'base64'),
    );
    sent.push({
      path: u.pathname,
      payload: JSON.parse(body.payload) as Record<string, unknown>,
      signatureOk,
      raw,
      device: headers.get(GUARDIAN_DEVICE_HEADER),
    });
    if (u.pathname === GUARDIAN_ACTIONS_POLL_PATH) {
      const next = polls.shift() ?? [];
      if (next instanceof Error) throw next;
      if (typeof next === 'string') {
        // A 401 revoked: signed by the API's action key for this poll's nonce, unless the case says not.
        const nonce =
          next === '401-wrong-nonce' ? 'another-nonce-0000000' : String(sent.at(-1)!.payload['nonce']);
        const statement = JSON.stringify({
          kind: 'revocation',
          deviceId: next === '401-other-pc' ? OTHER : DEVICE,
          reason: 'device_revoked',
          nonce,
          ts: new Date().toISOString(),
        });
        const key = next === '401-rogue' ? rogue.privateKey : api.privateKey;
        const revocation = {
          statement,
          signature: sign(null, Buffer.from(statement), key).toString('base64'),
          keyId: 'test-key',
        };
        return new Response(
          JSON.stringify({ error: 'device_revoked', ...(next === '401-unsigned' ? {} : { revocation }) }),
          { status: 401 },
        );
      }
      if (typeof next === 'number') return new Response('{}', { status: next });
      return new Response(JSON.stringify({ actions: next }), { status: 200 });
    }
    if (u.pathname.endsWith('/result')) return new Response(null, { status: resultStatus });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const logs: string[] = [];
  const auth: string[] = [];
  const g = new GuardianActions({
    home,
    guardianVersion: '1.1.0',
    cfg: () => JSON.parse(readFileSync(guardianConfigFile(home), 'utf8')),
    identity: async () => ({ apiUrl: 'https://api.test', deviceId: DEVICE, key: guardianKey.privateKey }),
    log: (_l, m) => logs.push(m),
    onAuth: (o) => void auth.push(o),
    fetchFn,
    lockOf: async (role) => locks[role],
    sleep: async (ms) => {
      clock += ms;
      opts.onSleep?.();
    },
    now: () => clock,
    askAgentToStop: async () => {
      locks.agent = { state: 'free' };
      return true;
    },
    diagnostics: { processTable: async () => [], dnsLookup: async () => ({}), userNames: ['tester'] },
    ...opts,
  } as ActionContext);
  return {
    g,
    sent,
    polls,
    locks,
    logs,
    auth,
    get clock() {
      return clock;
    },
    set clock(v: number) {
      clock = v;
    },
    setResultStatus: (s: number) => (resultStatus = s),
    results: () => sent.filter((s) => s.path.endsWith('/result')).map((s) => s.payload),
  };
}

describe('the contract', () => {
  it('uses the protocol constants and action list (the bundle repeats them)', () => {
    expect([GUARDIAN_ACTIONS_POLL_PATH, GUARDIAN_POLL_HOLD_MS, GUARDIAN_ACTION_TTL_MS]).toEqual([
      P_POLL,
      P_HOLD,
      P_TTL,
    ]);
    const id = randomUUID();
    expect([GUARDIAN_ACTIONS_RESULT_PATH(id), GUARDIAN_DIAGNOSTICS_PATH(id)]).toEqual([
      P_RESULT(id),
      P_DIAG(id),
    ]);
    expect(DIAGNOSTICS_MAX_BYTES).toBe(P_MAX);
    expect([...ACTION_TYPES]).toEqual(GuardianActionType.options);
    expect([GUARDIAN_DEVICE_HEADER, GUARDIAN_SIGNATURE_HEADER]).toEqual([P_DEVICE_HEADER, P_SIG_HEADER]);
  });
  it('production pins only the release action key: a test-signed action never verifies without its test key', () => {
    expect(Object.keys(PINNED_ACTION_KEYS)).toEqual(['ga-2026-12']);
    const h = makeHome();
    rmSync(testActionKeysFile(h));
    expect([...actionKeys(h).keys()]).toEqual(['ga-2026-12']);
    const { signed } = signAction();
    expect(verifyAction(signed, DEVICE, actionKeys(h), Date.now())).toMatchObject({
      ok: false,
      trusted: false,
    });
  });
  it('polls, results and envelopes match the protocol schemas', async () => {
    const h = makeHome();
    const t = harness(h);
    const { env, signed } = signAction({}, t.clock);
    expect(GuardianActionEnvelope.safeParse(env).success).toBe(true);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(t.sent.every((s) => s.signatureOk)).toBe(true);
    expect(GuardianPollPayload.safeParse(t.sent[0]!.payload).success).toBe(true);
    const r = t.results()[0]!;
    expect(GuardianActionResultPayload.safeParse(r).success).toBe(true);
    expect(r).toMatchObject({ actionId: env.actionId, outcome: 'done', deviceId: DEVICE });
  });
});

describe('verification: only signed, current actions for this PC', () => {
  const keys = () => new Map([['test-key', api.publicKey]]);
  it('accepts a good one', () => {
    const { signed } = signAction();
    expect(verifyAction(signed, DEVICE, keys(), Date.now()).ok).toBe(true);
  });
  it('refuses forged, tampered, unknown-key, other-PC, expired, future and long-lived actions', () => {
    const now = Date.now();
    const forged = signAction({}, now, rogue.privateKey).signed;
    expect(verifyAction(forged, DEVICE, keys(), now)).toMatchObject({
      ok: false,
      trusted: false,
      reason: 'bad signature',
    });
    const good = signAction({ type: 'status' }, now).signed;
    const tampered = { ...good, action: good.action.replace('"status"', '"stop"') };
    expect(verifyAction(tampered, DEVICE, keys(), now)).toMatchObject({ ok: false, trusted: false });
    const unknown = signAction({ keyId: 'old-key' }, now).signed;
    expect(verifyAction(unknown, DEVICE, keys(), now)).toMatchObject({ ok: false, trusted: false });
    expect(verifyAction(signAction({ deviceId: OTHER }, now).signed, DEVICE, keys(), now)).toMatchObject({
      ok: false,
      trusted: true,
      forThisDevice: false,
    });
    const expired = signAction(
      { issuedAt: new Date(now - 200_000).toISOString(), expiresAt: new Date(now - 80_000).toISOString() },
      now,
    ).signed;
    expect(verifyAction(expired, DEVICE, keys(), now)).toMatchObject({ ok: false, reason: 'expired' });
    const future = signAction(
      {
        issuedAt: new Date(now + 6 * 60_000).toISOString(),
        expiresAt: new Date(now + 7 * 60_000).toISOString(),
      },
      now,
    ).signed;
    expect(verifyAction(future, DEVICE, keys(), now).ok).toBe(false);
    const long = signAction({ expiresAt: new Date(now + 60 * 60_000).toISOString() }, now).signed;
    expect(verifyAction(long, DEVICE, keys(), now)).toMatchObject({ ok: false, reason: 'lifetime too long' });
    expect(verifyAction(signAction({ v: 2 } as never, now).signed, DEVICE, keys(), now).ok).toBe(false);
    expect(verifyAction(signAction({ type: 'shell' } as never, now).signed, DEVICE, keys(), now).ok).toBe(
      false,
    );
    expect(verifyAction({ action: '{', signature: 'x' }, DEVICE, keys(), now).ok).toBe(false);
    expect(verifyAction(null, DEVICE, keys(), now).ok).toBe(false);
  });

  it('none of them is ever run; forged ones are not even answered', async () => {
    const h = makeHome();
    const t = harness(h);
    const now = t.clock;
    const stop = (o: Record<string, unknown>, key?: KeyObject) =>
      signAction({ type: 'stop', ...o }, now, key).signed;
    t.polls.push([
      stop({}, rogue.privateKey),
      { ...stop({}), action: stop({}).action.replace(DEVICE, OTHER) },
      stop({ keyId: 'nope' }),
      stop({ deviceId: OTHER }),
      stop({ issuedAt: new Date(now - 300_000).toISOString(), expiresAt: new Date(now - 1).toISOString() }),
    ]);
    await t.g.pollOnce();
    expect(readDesiredState(h).state).toBe('running'); // no stop ran
    const results = t.results();
    expect(results).toHaveLength(1); // only the expired one (signed by the API, for this PC) is answered
    expect(results[0]).toMatchObject({ outcome: 'refused', detail: 'expired' });
  });

  it('a replayed actionId is never run twice: the first result is sent again', async () => {
    const h = makeHome();
    const t = harness(h);
    const { signed, env } = signAction({ type: 'stop' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readDesiredState(h)).toMatchObject({ state: 'stopped', reason: 'user_stop' });
    // The user starts it on the PC; the same stop arrives again (a replay): not run again.
    writeFileSync(
      path.join(h, 'desired-state.json'),
      JSON.stringify({ state: 'running', at: new Date().toISOString() }),
    );
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readDesiredState(h).state).toBe('running');
    const rs = t.results().filter((r) => r['actionId'] === env.actionId);
    expect(rs).toHaveLength(2);
    expect(rs[1]!['outcome']).toBe(rs[0]!['outcome']);
    expect(rs[0]!['nonce']).not.toBe(rs[1]!['nonce']);
  });
});

describe('the PC must opt in', () => {
  it('off: nothing is polled; an action that still arrives is refused, never run', async () => {
    const h = makeHome();
    setIntent(h, { guardianActions: 'off' });
    const t = harness(h);
    expect(await t.g.pollOnce()).toBeGreaterThan(0);
    expect(t.sent.filter((s) => s.path === GUARDIAN_ACTIONS_POLL_PATH)).toHaveLength(0);
    const { signed } = signAction({ type: 'stop' }, t.clock);
    await t.g.handle({ apiUrl: 'https://api.test', deviceId: DEVICE, key: guardianKey.privateKey }, [signed]);
    expect(readDesiredState(h).state).toBe('running');
    expect(t.results()[0]).toMatchObject({ outcome: 'refused', detail: ACTIONS_OFF });
  });
  it('never recorded (default): off', async () => {
    const h = makeHome();
    writeFileSync(path.join(h, 'intent.json'), JSON.stringify({ supervision: 'on', guardian: 'on' }));
    expect(readIntent(h).guardianActions).toBeUndefined();
    const t = harness(h);
    await t.g.pollOnce();
    expect(t.sent.filter((s) => s.path === GUARDIAN_ACTIONS_POLL_PATH)).toHaveLength(0);
  });
  it('not ready (unpaired, key not registered): nothing is sent at all', async () => {
    const h = makeHome();
    const t = harness(h, { identity: async () => null });
    await t.g.pollOnce();
    expect(t.sent).toHaveLength(0);
  });
});

describe('exactly once across a Guardian killed mid-action', () => {
  it('started but no outcome: reported failed on the next start, never run again', async () => {
    const h = makeHome();
    const { signed, env } = signAction({ type: 'stop' });
    // A previous Guardian journalled the start, then died.
    new ActionJournal(actionsJournalFile(h)).started(env.actionId, 'stop');
    const t = harness(h);
    t.polls.push([signed]); // the API delivers it again
    await t.g.pollOnce();
    expect(readDesiredState(h).state).toBe('running');
    const rs = t.results().filter((r) => r['actionId'] === env.actionId);
    expect(rs[0]).toMatchObject({ outcome: 'failed', detail: STOPPED_MID_ACTION });
    expect(t.logs.some((l) => l.includes('not run again'))).toBe(true);
  });
  it('a result the API did not take is kept and sent later, also by a new Guardian; given up after a day', async () => {
    const h = makeHome();
    const t = harness(h, { resultStatus: 503 });
    const { signed, env } = signAction({ type: 'status' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(new ActionJournal(actionsJournalFile(h)).pending().map((p) => p.actionId)).toEqual([env.actionId]);
    const t2 = harness(h); // a restarted Guardian, the API fine again
    await t2.g.pollOnce();
    expect(t2.results()[0]).toMatchObject({ actionId: env.actionId, outcome: 'done' });
    expect(new ActionJournal(actionsJournalFile(h)).pending()).toEqual([]);
    // A day old: dropped without sending.
    const t3 = harness(h, { resultStatus: 503 });
    const b = signAction({ type: 'status' }, t3.clock);
    t3.polls.push([b.signed]);
    await t3.g.pollOnce();
    t3.clock += 25 * 60 * 60_000;
    t3.setResultStatus(204);
    const before = t3.results().length;
    await t3.g.flushResults({ apiUrl: 'https://api.test', deviceId: DEVICE, key: guardianKey.privateKey });
    expect(t3.results().length).toBe(before);
    expect(new ActionJournal(actionsJournalFile(h)).pending()).toEqual([]);
  });
});

describe('each action', () => {
  const run = async (h: string, type: string, opts: Parameters<typeof harness>[1] = {}) => {
    const t = harness(h, opts);
    const { signed, env } = signAction({ type: type as never }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    return { t, result: t.results().find((r) => r['actionId'] === env.actionId)! };
  };

  it('status: a fresh health and an immediate heartbeat', async () => {
    const h = makeHome();
    let beats = 0;
    const { result } = await run(h, 'status', {
      heartbeatNow: () => void beats++,
      freshHealth: async () => ({
        schema: 1,
        at: new Date().toISOString(),
        guardian: { version: '1.1.0' },
        condition: 'ok',
        desired: { state: 'running' },
        agent: { state: 'held', pid: 100 },
        supervisor: { state: 'held', pid: 50 },
        installed: { version: '3.17.1' },
        lastKnownGood: null,
        sessionHosts: 0,
        diskFreeMb: 1,
      }),
    });
    expect(result).toMatchObject({ outcome: 'done' });
    expect(result['detail']).toMatch(/^ok; agent running \(PID 100\)/);
    expect(beats).toBe(1);
  });

  it('stop: a user stop recorded, the agent asked to shut down (never killed), chats kept', async () => {
    const h = makeHome();
    let asked = 0;
    const holder: { locks?: Record<LockRole, LockState> } = {};
    const t = harness(h, {
      askAgentToStop: async () => {
        asked++;
        holder.locks!.agent = { state: 'free' };
        return true;
      },
    });
    holder.locks = t.locks;
    const { signed } = signAction({ type: 'stop' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    const result = t.results()[0]!;
    expect(readDesiredState(h)).toMatchObject({ state: 'stopped', reason: 'user_stop', keepChats: true });
    expect(asked).toBe(1);
    expect(result).toMatchObject({ outcome: 'done' });
  });

  // 26 Dec 2026: hosts started by an older version (they keep their code) ended their chats at a
  // stop like this one: they only check `state === 'stopped'` on disk.
  it('stop: on disk it is not "stopped" (hosts of older versions end their chats on that)', async () => {
    const h = makeHome();
    const holder: { locks?: Record<LockRole, LockState> } = {};
    const t = harness(h, {
      askAgentToStop: async () => {
        holder.locks!.agent = { state: 'free' };
        return true;
      },
    });
    holder.locks = t.locks;
    t.polls.push([signAction({ type: 'stop' }, t.clock).signed]);
    await t.g.pollOnce();
    const disk = JSON.parse(readFileSync(desiredStateFile(h), 'utf8')) as { state: string };
    expect(disk.state).toBe('stopped-keep-chats');
    // What a 3.17.1 host does with it (host-main.ts, deliberatelyStopped): not stopped, chats kept.
    expect(disk.state === 'stopped').toBe(false);
  });

  it('after a stop that keeps chats: restart refused (I2), start overrides it', async () => {
    const h = makeHome();
    setDesiredStopped(h, 'user_stop', { keepChats: true });
    expect((await run(h, 'restart')).result).toMatchObject({
      outcome: 'refused',
      detail: STOPPED_ON_PURPOSE,
    });
    expect(readDesiredState(h)).toMatchObject({ state: 'stopped', keepChats: true });
    const { result } = await run(h, 'start');
    expect(readDesiredState(h)).toMatchObject({ state: 'running', reason: 'start' });
    expect(result).toMatchObject({ outcome: 'done' });
  });

  it('stop-all: the same, but the chats end too (no keepChats; the agent is asked not to keep them)', async () => {
    const h = makeHome();
    const keeps: boolean[] = [];
    const holder: { locks?: Record<LockRole, LockState> } = {};
    const t = harness(h, {
      askAgentToStop: async (keep: boolean) => {
        keeps.push(keep);
        holder.locks!.agent = { state: 'free' };
        return true;
      },
    });
    holder.locks = t.locks;
    const { signed } = signAction({ type: 'stop-all' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readDesiredState(h)).toMatchObject({ state: 'stopped', reason: 'user_stop' });
    expect(readDesiredState(h).keepChats).toBeUndefined();
    // On disk "stopped": every host, of any version, ends its chats.
    expect(JSON.parse(readFileSync(desiredStateFile(h), 'utf8'))).toMatchObject({ state: 'stopped' });
    expect(keeps).toEqual([false]);
    expect(t.results()[0]).toMatchObject({ outcome: 'done' });
  });

  it('stop/start/restart never override a disconnect, uninstall or revocation', async () => {
    for (const reason of ['revoked', 'uninstall', 'disconnect'] as const)
      for (const type of ['stop', 'start', 'restart']) {
        const h = makeHome();
        setDesiredStopped(h, reason);
        const { result } = await run(h, type);
        expect(result).toMatchObject({ outcome: 'refused' });
        expect(readDesiredState(h)).toMatchObject({ state: 'stopped', reason });
      }
  });

  it('start: overrides a user stop (a user start from the app)', async () => {
    const h = makeHome();
    setDesiredStopped(h, 'user_stop');
    const { result } = await run(h, 'start');
    expect(readDesiredState(h)).toMatchObject({ state: 'running', reason: 'start' });
    expect(result).toMatchObject({ outcome: 'done', detail: 'started (PID 100)' });
  });

  it('start with the supervisor down: supervision repaired through Task Scheduler, then the agent', async () => {
    const h = makeHome();
    setDesiredStopped(h, 'user_stop');
    const fake = schtasks(new Set()); // the supervisor task is gone too
    const holder: { t?: ReturnType<typeof harness> } = {};
    const opts = {
      run: fake.run,
      onSleep: () => {
        const t = holder.t!;
        if (fake.calls.includes('/Run /TN'))
          t.locks.supervisor = {
            state: 'held',
            info: { role: 'supervisor', pid: 51, version: 'x', since: 0 },
          };
        if (t.locks.supervisor.state === 'held' && readDesiredState(h).state === 'running')
          t.locks.agent = { state: 'held', info: { role: 'agent', pid: 400, version: 'x', since: 0 } };
      },
    };
    const t = harness(h, opts);
    holder.t = t;
    t.locks.agent = { state: 'free' };
    t.locks.supervisor = { state: 'free' };
    const { signed } = signAction({ type: 'start' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(fake.calls).toEqual(expect.arrayContaining(['/Create /TN', '/Run /TN']));
    expect(t.results()[0]).toMatchObject({ outcome: 'done', detail: 'started (PID 400)' });
  });

  it('restart: a restart request for the supervisor; done when the agent PID changed', async () => {
    const h = makeHome();
    const holder: { t?: ReturnType<typeof harness> } = {};
    const t = harness(h, {
      onSleep: () => {
        if (readDesiredState(h).restart)
          holder.t!.locks.agent = {
            state: 'held',
            info: { role: 'agent', pid: 101, version: 'x', since: 0 },
          };
      },
    });
    holder.t = t;
    const { signed } = signAction({ type: 'restart' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readDesiredState(h)).toMatchObject({ state: 'running', reason: 'restart' });
    expect(t.results()[0]).toMatchObject({ outcome: 'done', detail: 'restarted: agent PID 100 → 101' });
  });

  it('restart that nothing carries out: failed after 60 s, saying what it saw', async () => {
    const h = makeHome();
    const { result } = await run(h, 'restart');
    expect(result).toMatchObject({ outcome: 'failed' });
    expect(result['detail']).toMatch(/after 60 s the agent is running \(PID 100.*the same process/);
  });

  it('repair-supervision: corrupt script restored, missing task registered and run, at once', async () => {
    const h = makeHome();
    writeFileSync(supervisorScript(h), 'garbage');
    const fake = schtasks(new Set());
    const holder: { t?: ReturnType<typeof harness> } = {};
    let repaired = 0;
    const t = harness(h, {
      run: fake.run,
      onSupervisorRepair: () => void repaired++,
      onSleep: () => {
        if (fake.calls.includes('/Run /TN'))
          holder.t!.locks.supervisor = {
            state: 'held',
            info: { role: 'supervisor', pid: 52, version: 'x', since: 0 },
          };
      },
    });
    holder.t = t;
    t.locks.supervisor = { state: 'free' };
    const { signed } = signAction({ type: 'repair-supervision' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readFileSync(supervisorScript(h), 'utf8')).toBe('// known supervisor');
    expect(fake.calls).toEqual(expect.arrayContaining(['/Create /TN', '/Run /TN']));
    expect(t.results()[0]).toMatchObject({ outcome: 'done' });
    expect(String(t.results()[0]!['detail'])).toMatch(
      /restored.*re-registered.*started the supervisor.*PID 52/,
    );
    expect(repaired).toBe(1);
    expect(readDesiredState(h).state).toBe('running'); // the agent itself untouched
  });

  it('repair-supervision respects supervision off and a task disabled on the PC', async () => {
    const h = makeHome();
    setIntent(h, { supervision: 'off' });
    const fake = schtasks(new Set());
    const { result } = await run(h, 'repair-supervision', { run: fake.run });
    expect(result).toMatchObject({ outcome: 'refused' });
    expect(fake.calls).toEqual([]);
    const h2 = makeHome();
    const fake2 = schtasks(new Set(['Pocket Agent unit-test']), 'Disabled');
    const r2 = await run(h2, 'repair-supervision', { run: fake2.run });
    expect(r2.result).toMatchObject({ outcome: 'refused' });
    expect(fake2.calls).not.toContain('/Create /TN');
    expect(fake2.calls).not.toContain('/Run /TN');
  });

  it('never while an update holds its lock: waits, and fails "an update was running" once expired', async () => {
    const h = makeHome();
    const t = harness(h);
    t.locks.update = { state: 'held', info: { role: 'update', pid: 9, version: 'x', since: 0 } };
    const { signed } = signAction({ type: 'stop' }, t.clock);
    t.polls.push([signed]);
    await t.g.pollOnce();
    expect(readDesiredState(h).state).toBe('running');
    expect(t.results()[0]).toMatchObject({ outcome: 'failed', detail: UPDATE_RUNNING });
    // An update that ends in time: the action runs after it.
    const h2 = makeHome();
    let n = 0;
    const holder: { t?: ReturnType<typeof harness> } = {};
    const t2 = harness(h2, {
      onSleep: () => {
        if (++n === 3) holder.t!.locks.update = { state: 'free' };
      },
    });
    holder.t = t2;
    t2.locks.update = { state: 'held', info: { role: 'update', pid: 9, version: 'x', since: 0 } };
    const b = signAction({ type: 'stop' }, t2.clock);
    t2.polls.push([b.signed]);
    await t2.g.pollOnce();
    expect(readDesiredState(h2).state).toBe('stopped');
  });

  it('diagnostics: built, signed, uploaded to its own action', async () => {
    const h = makeHome();
    writeFileSync(path.join(h, 'agent.log'), 'started\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
    const { t, result } = await run(h, 'diagnostics');
    const up = t.sent.find((s) => s.path.endsWith('/diagnostics'))!;
    // Raw bytes, the device and the signature over them in headers (the API checks before parsing).
    expect(up.raw).toBe(true);
    expect(up.device).toBe(DEVICE);
    expect(GuardianDiagnosticsPayload.safeParse(up.payload).success).toBe(true);
    expect(up.signatureOk).toBe(true);
    expect(up.payload).toMatchObject({ deviceId: DEVICE });
    expect(up.path).toBe(GUARDIAN_DIAGNOSTICS_PATH(String(up.payload['actionId'])));
    expect(JSON.stringify(up.payload['bundle'])).not.toContain('ghp_abcdefghij');
    expect(result).toMatchObject({ outcome: 'done' });
  });
});

describe('the poll loop never hurts the rest', () => {
  it('network errors, 5xx and 401 back off (5 s doubling to 60 s) and never throw', async () => {
    const h = makeHome();
    const t = harness(h);
    t.polls.push(new Error('ECONNREFUSED'), 503, 500, new Error('x'), 502, 503, 500);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) waits.push(await t.g.pollOnce());
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    t.polls.push([]);
    expect(await t.g.pollOnce()).toBeLessThanOrEqual(5_000); // answered: normal pace again
    t.polls.push(new Error('again'));
    expect(await t.g.pollOnce()).toBe(5_000);
  });
  it('a 401 revoked goes to the shared revocation latch (no shutdown logic of its own)', async () => {
    const h = makeHome();
    const t = harness(h);
    t.polls.push('401-signed');
    expect(await t.g.pollOnce()).toBeGreaterThanOrEqual(60_000);
    expect(t.auth).toEqual(['revoked']);
    t.polls.push([]);
    await t.g.pollOnce();
    expect(t.auth).toEqual(['revoked', 'sent']);
    expect(existsSync(guardianConfigFile(h))).toBe(true);
  });
  it('a revocation counts only when signed by a pinned action key for this very request (M1)', async () => {
    const h = makeHome();
    for (const c of ['401-unsigned', '401-rogue', '401-wrong-nonce', '401-other-pc'] as const) {
      const t = harness(h);
      t.polls.push(c);
      await t.g.pollOnce();
      expect(t.auth).toEqual(['refused']);
    }
    // Without the test key only the pinned production key is in effect: an unsigned revocation is
    // still refused (the no-key fallback applies only to a build that pins no action key).
    rmSync(testActionKeysFile(h));
    const t = harness(h);
    t.polls.push('401-unsigned');
    await t.g.pollOnce();
    expect(t.auth).toEqual(['refused']);
  });
});
