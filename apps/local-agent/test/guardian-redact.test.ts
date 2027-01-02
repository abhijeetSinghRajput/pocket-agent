import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redact } from '../src/guardian/redact.js';

const DEVICE = '0190c1a0-0000-7000-8000-00000000abcd';
const b64url = (n: number) => randomBytes(n).toString('base64url');

/** Realistic fake secrets of every shape the redactor must remove. */
function secrets() {
  const deviceSecret = b64url(32); // 43 characters
  return {
    deviceSecret,
    // Test secrets are built to be obviously fake (a FAKE marker, lengths outside the providers' exact
    // formats) while still matching the redactor's rules, so secret scanning never mistakes them for
    // real ones. AKIAIOSFODNN7EXAMPLE and its secret are AWS's own documented example values.
    list: [
      deviceSecret,
      `ya29.a0AfB_${b64url(60)}`,
      `ghp_FAKE${randomBytes(10).toString('hex')}`,
      `gho_FAKE${'A1b2C3d4E5'.repeat(2)}`,
      `github_pat_FAKE_${b64url(18).replace(/-/g, '_')}`,
      `sk-ant-FAKE-${b64url(24)}`,
      `sk-proj-FAKE${b64url(18)}`,
      `xoxb-FAKE-test-${'a1B2c3D4e5'.repeat(2)}`,
      'xoxp-FAKE-abcdefABCDEF',
      `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${b64url(32)}`,
      'AKIAIOSFODNN7EXAMPLE',
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      randomBytes(32).toString('hex'),
      randomBytes(48).toString('base64'),
      `AIzaFAKE${b64url(21)}`,
      `1//0g${b64url(40)}`,
      'person.name+tag@example.co.uk',
      'hunter2-password-value',
    ],
  };
}

describe('the redactor', () => {
  it('removes every secret shape from realistic log lines', () => {
    const { deviceSecret, list } = secrets();
    const lines = [
      `2026-12-26T10:00:00.000Z INFO  connecting with authorization: PocketAgent-Device ${DEVICE}:${deviceSecret}`,
      `2026-12-26T10:00:01.000Z WARN  standalone secret ${deviceSecret} in a message`,
      `Authorization: Bearer ${list[1]}`,
      `token=${list[2]} other=${list[3]}`,
      `{"access_token":"${list[1]}","refresh_token":"${list[15]}","github":"${list[4]}"}`,
      `anthropic key ${list[5]} and openai ${list[6]}`,
      `slack ${list[7]} ${list[8]}`,
      `jwt ${list[9]}`,
      `aws ${list[10]} secret ${list[11]}`,
      `sha ${list[12]} blob ${list[13]} google ${list[14]}`,
      `mail me at ${list[16]}`,
      `password: ${list[17]}`,
      `https://user:${list[17]}@example.com/path`,
      `Cookie: session=${b64url(20)}; other=abc`,
      `-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEI${b64url(30)}\n-----END PRIVATE KEY-----`,
    ].join('\n');
    const out = redact(lines, { userNames: ['tester'] });
    for (const s of list) expect(out, s).not.toContain(s);
    expect(out).not.toContain('MC4CAQAwBQYDK2VwBCIEI');
    expect(out).toContain(`PocketAgent-Device ${DEVICE}:[redacted]`);
    // Run many device secrets through: none survives (they are random).
    for (let i = 0; i < 2000; i++) {
      const s = b64url(32);
      expect(redact(`x ${s} y`, { userNames: [] })).not.toContain(s);
    }
  });

  it('takes the Windows user name out of paths', () => {
    const out = redact(
      [
        'C:\\Users\\Jane Doe\\AppData\\Roaming\\PocketAgent\\agent.log',
        'C:/Users/tester/AppData/Roaming/npm',
        '{"home":"C:\\\\Users\\\\tester\\\\AppData"}',
        'userId DESKTOP-ABC\\tester',
        'C:\\Users\\someoneelse\\x',
      ].join('\n'),
      { userNames: ['tester', 'Jane Doe'] },
    );
    expect(out).not.toMatch(/tester|Jane|someoneelse/);
    expect(out).toContain('C:\\Users\\<user>\\AppData\\Roaming\\PocketAgent\\agent.log');
    expect(out).toContain('C:/Users/<user>/AppData/Roaming/npm');
    expect(out).toContain('DESKTOP-ABC\\<user>');
  });

  it('leaves ordinary diagnostic text alone', () => {
    const ordinary = [
      '2026-12-26T10:00:00.000Z INFO  guardian 1.1.0 started (PID 1234, home C:\\Users\\<user>\\AppData\\Roaming\\PocketAgent)',
      'state: supervisor-down (the installed 3.17.1 predates the Guardian)',
      `action ${DEVICE}: restart (asked by 0190c1a0-0000-7000-8000-0000000000aa)`,
      "restored the supervisor's code from the installed package",
      'node_modules/@mrcodium/pocket-agent/dist/cli.js',
      'https://api.pocketagent.example/guardian/actions/0190c1a0-0000-7000-8000-00000000abcd/result',
      'agent not responding for 61s; restarting it',
      'Error: ECONNREFUSED 127.0.0.1:443 at TCPConnectWrap.afterConnect [as oncomplete]',
      '"inputTokens": 1234, "outputTokens": 99',
      'pocket-agent-guardian-key-v1',
    ];
    for (const line of ordinary) expect(redact(line, { userNames: ['tester'] })).toBe(line);
  });
});
