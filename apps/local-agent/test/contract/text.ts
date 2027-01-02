// redact.json: what may leave the PC. The corpus of guardian-redact.test.ts, with fixed "random"
// secrets, plus lines that must survive unchanged.
import { redact } from '../../src/guardian/redact.js';
import { prng, type Fixture } from './util.js';

const DEVICE = '0190c1a0-0000-7000-8000-00000000abcd';

export const redactFixture: Fixture<{ text: string; userNames: string[] }> = {
  name: 'redact',
  describe: 'redact(text, {userNames}): the output text, exactly.',
  notes: [
    'The rules are JavaScript regular expressions applied in order (redact.ts RULES), then the user names, then any other C:\\Users\\<name>.',
    'They use lookbehind and lookahead, which Go regexp (RE2) lacks: port them by hand and let these cases decide.',
    '\\b is the ASCII word boundary; /i is ASCII-plus-Unicode simple case folding as in JS without the u flag.',
  ],
  inputs: () => {
    const r = prng(4242);
    const b64url = (n: number) => r.bytes(n).toString('base64url');
    const hex = (n: number) => r.bytes(n).toString('hex');
    const deviceSecret = b64url(32);
    // Test secrets are built to be obviously fake (a FAKE marker, lengths outside the providers' exact
    // formats) while still matching the redactor's rules, so secret scanning never mistakes them for
    // real ones. AKIAIOSFODNN7EXAMPLE and its secret are AWS's own documented example values.
    const list = [
      deviceSecret,
      `ya29.a0AfB_${b64url(60)}`,
      `ghp_FAKE${hex(10)}`,
      `gho_FAKE${'A1b2C3d4E5'.repeat(2)}`,
      `github_pat_FAKE_${b64url(18).replace(/-/g, '_')}`,
      `sk-ant-FAKE-${b64url(24)}`,
      `sk-proj-FAKE${b64url(18)}`,
      `xoxb-FAKE-test-${'a1B2c3D4e5'.repeat(2)}`,
      'xoxp-FAKE-abcdefABCDEF',
      `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${b64url(32)}`,
      'AKIAIOSFODNN7EXAMPLE',
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      hex(32),
      r.bytes(48).toString('base64'),
      `AIzaFAKE${b64url(21)}`,
      `1//0g${b64url(40)}`,
      'person.name+tag@example.co.uk',
      'hunter2-password-value',
    ];
    const c: Array<{ name: string; input: { text: string; userNames: string[] } }> = [];
    const add = (name: string, text: string, userNames = ['tester']) =>
      c.push({ name, input: { text, userNames } });
    add(
      'device header',
      `2026-12-26T10:00:00.000Z INFO  connecting with authorization: PocketAgent-Device ${DEVICE}:${deviceSecret}`,
    );
    add(
      'standalone device secret',
      `2026-12-26T10:00:01.000Z WARN  standalone secret ${deviceSecret} in a message`,
    );
    add('bearer', `Authorization: Bearer ${list[1]}`);
    add('token= pairs', `token=${list[2]} other=${list[3]}`);
    add('JSON tokens', `{"access_token":"${list[1]}","refresh_token":"${list[15]}","github":"${list[4]}"}`);
    add('anthropic and openai', `anthropic key ${list[5]} and openai ${list[6]}`);
    add('slack', `slack ${list[7]} ${list[8]}`);
    add('jwt', `jwt ${list[9]}`);
    add('aws', `aws ${list[10]} secret ${list[11]}`);
    add('hex, base64, google key', `sha ${list[12]} blob ${list[13]} google ${list[14]}`);
    add('email', `mail me at ${list[16]}`);
    add('password:', `password: ${list[17]}`);
    add('URL credentials', `https://user:${list[17]}@example.com/path`);
    add('cookie', `Cookie: session=${b64url(20)}; other=abc`);
    add('set-cookie JSON', `"set-cookie": "a=b; HttpOnly"`);
    add('PEM key', `-----BEGIN PRIVATE KEY-----\nFAKEtestKEYnotREAL${b64url(30)}\n-----END PRIVATE KEY-----`);
    add('PEM key without end', `x\n-----BEGIN EC PRIVATE KEY-----\nabc\ndef`);
    add('unreadable message', 'WARN sent something unreadable: {"text":"my private words"}');
    add('host start args', 'INFO host claude-1 started (PID 4321): --resume abc --prompt "secret plan"');
    add('text field', '{"type":"assistant","text": "the model said this", "id": 3}');
    add(
      'stripe and npm and gitlab',
      `rk_live_FAKE${'a1B2'.repeat(4)} npm_FAKE${'Ab1'.repeat(9)} glpat-FAKE${'x'.repeat(14)}`,
    );
    add('basic and digest', 'authorization: Basic dXNlcjpwYXNzd29yZA== then Digest abcdefgh12345');
    add(
      'key names in many spellings',
      'api_key=abcd1234 apiKey: "zzzz9999" x-api-key=qwer5678 deviceSecret=QQQQ1111 pwd=secretpw',
    );
    add('already redacted is left', 'token=[redacted] Bearer [redacted]');
    add('short values survive', 'token=abc pwd=x');
    add('UUIDs survive the blob rule', `ids ${DEVICE} and 0190C1A0-0000-7000-8000-00000000ABCD`);
    add('43-char lower-case word survives', `path ${'a'.repeat(43)} end`);
    add('43-char two-class blob is redacted', `x ${'aB'.repeat(21)}a y`);
    add('long base64 with two classes survives', `x ${'abc123'.repeat(6)} y`);
    add('31 hex survive, 32 do not', `${'a'.repeat(31)} ${'b'.repeat(32)}`);
    for (let i = 0; i < 40; i++) add(`random device secret #${i}`, `x ${b64url(32)} y`, []);
    add(
      'user names in paths',
      [
        'C:\\Users\\Jane Doe\\AppData\\Roaming\\PocketAgent\\agent.log',
        'C:/Users/tester/AppData/Roaming/npm',
        '{"home":"C:\\\\Users\\\\tester\\\\AppData"}',
        'userId DESKTOP-ABC\\tester',
        'C:\\Users\\someoneelse\\x',
        'C:\\Users\\Public\\Documents and C:\\Users\\Default\\x',
        '/home/tester/.config and /home/testers/keep',
      ].join('\n'),
      ['tester', 'Jane Doe'],
    );
    add('regex characters in a user name', 'C:\\Users\\a.b(c)\\x and DOMAIN\\a.b(c)', ['a.b(c)']);
    add('one-letter user name is ignored, path still redacted', 'C:\\Users\\z\\x DOMAIN\\z', ['z']);
    for (const line of [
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
      'unicode stays: naïve café 😀 ΟΔΥΣΣΕΥΣ',
    ])
      add(`ordinary: ${line.slice(0, 40)}`, line);
    return c;
  },
  evaluate: ({ text, userNames }) => redact(text, { userNames }),
};
