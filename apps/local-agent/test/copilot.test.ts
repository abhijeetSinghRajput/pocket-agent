import { describe, expect, it } from 'vitest';
import type { Transport } from '../src/providers/codex/rpc.js';
import { COPILOT_PROFILE, detectCopilot } from '../src/providers/copilot/copilot.js';

const CHECK_ID = '0ddf5441-cf57-4eab-9d2e-ba854b586926';

/**
 * A stand-in for `copilot --acp` as the real one (1.0.116) behaves: it lists sessions with or
 * without an account, and refuses to open one without ("Authentication required").
 */
function fakeAcp(signedIn: boolean, seen: string[] = []): () => Transport {
  return () => {
    let onLine: (line: string) => void = () => undefined;
    return {
      write: (line) => {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id === undefined) return;
        seen.push(msg.method ?? '');
        const refused = msg.method === 'session/new' && !signedIn;
        const result = msg.method === 'session/new' ? { sessionId: CHECK_ID } : {};
        queueMicrotask(() =>
          onLine(
            JSON.stringify(
              refused
                ? { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }
                : { jsonrpc: '2.0', id: msg.id, result },
            ),
          ),
        );
      },
      onLine: (l) => void (onLine = l),
      onClose: () => undefined,
      close: () => undefined,
    };
  };
}

describe('GitHub Copilot CLI on the PC', () => {
  const version = async () => ({ stdout: 'GitHub Copilot CLI 1.0.116.\n', missing: false });

  it('signed in only when it opens a session (closed and removed at once); null when not installed', async () => {
    const seen: string[] = [];
    const removed: string[] = [];
    const cleanup = (id: string) => void removed.push(id);
    expect(
      await detectCopilot({ command: 'copilot', run: version, connect: fakeAcp(true, seen), cleanup }),
    ).toEqual({
      provider: 'copilot',
      version: '1.0.116',
      signedIn: true,
      models: [],
    });
    expect(seen).toEqual(['initialize', 'session/new', 'session/close']);
    await new Promise((r) => setTimeout(r, 5));
    expect(removed).toEqual([CHECK_ID]);
    // Without an account it still lists sessions, so only opening one tells (the bug: it looked ready).
    expect(
      (await detectCopilot({ command: 'copilot', run: version, connect: fakeAcp(false), cleanup }))?.signedIn,
    ).toBe(false);
    expect(
      await detectCopilot({ command: 'copilot', run: async () => ({ stdout: '', missing: true }) }),
    ).toBeNull();
  });

  it('modes are Copilot’s own settings; never "allow all" or autopilot', () => {
    const all = (['default', 'acceptEdits', 'auto', 'plan'] as const).map((m) =>
      COPILOT_PROFILE.mode('s', m),
    );
    expect(COPILOT_PROFILE.mode('s', 'default').at(-1)?.params).toMatchObject({
      configId: 'allow_all',
      value: 'off',
    });
    expect(COPILOT_PROFILE.mode('s', 'auto').at(-1)?.params).toMatchObject({
      configId: 'allow_all',
      value: 'auto',
    });
    expect(String(COPILOT_PROFILE.mode('s', 'plan')[0]?.params['modeId'])).toMatch(/#plan$/);
    expect(JSON.stringify(all)).not.toMatch(/autopilot|"value":"on"/);
    expect(COPILOT_PROFILE.resume).toBe('load');
  });
});
