import { deviceAuthHeader } from '@pocket-agent/protocol';
import { describe, expect, it } from 'vitest';
import { decideGuardian, GUARDIAN_QUESTION } from '../src/connect-guardian.js';
import { decideRevoke, revokeThisDevice, SELF_REVOKE_PATH } from '../src/device-revoke.js';

const never = async () => {
  throw new Error('must not ask');
};
const answering = (answer: boolean) => {
  const asked: Array<[string, boolean]> = [];
  return { asked, ask: async (q: string, def: boolean) => (asked.push([q, def]), answer) };
};

describe('connect: automatic recovery (the Guardian)', () => {
  it('asks a person, recommended Yes (the default), and Yes turns it on', async () => {
    const a = answering(true);
    expect(await decideGuardian({ platform: 'win32', current: undefined, allowed: true, interactive: true, ask: a.ask })).toBe('turn-on');
    expect(a.asked).toEqual([[GUARDIAN_QUESTION, true]]);
  });

  it('Skip (No) is honoured and recorded', async () => {
    const a = answering(false);
    expect(await decideGuardian({ platform: 'win32', current: undefined, allowed: true, interactive: true, ask: a.ask })).toBe('skip');
  });

  it('--yes on a PC that never chose: the recommended (on), without asking', async () => {
    expect(await decideGuardian({ platform: 'win32', current: undefined, allowed: true, interactive: false, ask: never })).toBe('turn-on');
  });

  it('--no-guardian: not turned on, without asking, even interactively', async () => {
    expect(await decideGuardian({ platform: 'win32', current: undefined, allowed: false, interactive: false, ask: never })).toBe('skip');
    expect(await decideGuardian({ platform: 'win32', current: undefined, allowed: false, interactive: true, ask: never })).toBe('skip');
  });

  it('never turns an existing Guardian off, not even with --no-guardian', async () => {
    for (const allowed of [true, false])
      for (const interactive of [true, false])
        expect(await decideGuardian({ platform: 'win32', current: 'on', allowed, interactive, ask: never })).toBe('keep-on');
  });

  it('scripted re-runs keep an earlier off (skip or disconnect); a person is asked again', async () => {
    expect(await decideGuardian({ platform: 'win32', current: 'off', allowed: true, interactive: false, ask: never })).toBe('keep-off');
    expect(await decideGuardian({ platform: 'win32', current: 'off', allowed: true, interactive: true, ask: answering(true).ask })).toBe('turn-on');
  });

  it('not offered outside Windows', async () => {
    for (const platform of ['darwin', 'linux'] as const)
      expect(await decideGuardian({ platform, current: undefined, allowed: true, interactive: true, ask: never })).toBe('unsupported');
  });
});

describe('uninstall: removing the PC from the account', () => {
  it('--revoke revokes without asking; --yes alone never does; a person is asked, default No', async () => {
    expect(await decideRevoke({ revoke: true, yes: true, interactive: false, ask: never })).toBe(true);
    expect(await decideRevoke({ revoke: true, interactive: true, ask: never })).toBe(true);
    expect(await decideRevoke({ yes: true, interactive: true, ask: never })).toBe(false);
    expect(await decideRevoke({ interactive: false, ask: never })).toBe(false);
    const no = answering(false);
    expect(await decideRevoke({ interactive: true, ask: no.ask })).toBe(false);
    expect(no.asked).toHaveLength(1);
    expect(no.asked[0]![1]).toBe(false); // the default is No
    expect(await decideRevoke({ interactive: true, ask: answering(true).ask })).toBe(true);
  });

  const call = (status: number, body?: unknown) => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { seen, fetchFn };
  };

  it('calls the device endpoint with the PC\'s own credentials', async () => {
    const c = call(204);
    const r = await revokeThisDevice({ apiUrl: 'https://api.example.test', deviceId: 'dev-1', secret: 's3cret', fetchFn: c.fetchFn });
    expect(r).toEqual({ ok: true, alreadyRevoked: false });
    expect(c.seen).toHaveLength(1);
    expect(c.seen[0]!.url).toBe(`https://api.example.test${SELF_REVOKE_PATH}`);
    expect(c.seen[0]!.init.method).toBe('POST');
    expect((c.seen[0]!.init.headers as Record<string, string>).authorization).toBe(deviceAuthHeader('dev-1', 's3cret'));
  });

  it('already revoked counts as done; other refusals and network errors are reported, never thrown', async () => {
    expect(await revokeThisDevice({ apiUrl: 'https://a.test', deviceId: 'd', secret: 's', fetchFn: call(401, { error: 'device_revoked' }).fetchFn })).toEqual({
      ok: true,
      alreadyRevoked: true,
    });
    const refused = await revokeThisDevice({ apiUrl: 'https://a.test', deviceId: 'd', secret: 's', fetchFn: call(401, { error: 'unauthorized' }).fetchFn });
    expect(refused).toMatchObject({ ok: false, reason: 'refused', detail: 'HTTP 401 unauthorized' });
    const down = await revokeThisDevice({
      apiUrl: 'https://a.test',
      deviceId: 'd',
      secret: 's',
      fetchFn: (async () => {
        throw new Error('getaddrinfo ENOTFOUND a.test');
      }) as unknown as typeof fetch,
    });
    expect(down).toMatchObject({ ok: false, reason: 'unreachable' });
  });
});
