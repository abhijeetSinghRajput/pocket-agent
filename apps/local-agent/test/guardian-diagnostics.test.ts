import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDiagnostics,
  capBundle,
  diagnosticsText,
  DIAGNOSTICS_MAX_BYTES,
  type DiagnosticsBundle,
} from '../src/guardian/diagnostics.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const MARK = 'FORBIDDEN-CONTENT-MARKER';

function home() {
  const h = mkdtempSync(path.join(os.tmpdir(), 'pa-gdiag-'));
  dirs.push(h);
  const w = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
    writeFileSync(path.join(h, rel), text);
  };
  // What may go in.
  w('agent.log', Array.from({ length: 800 }, (_, i) => `line ${i}`).join('\n') + '\n');
  w('supervisor.log', 'supervisor started\n');
  w('guardian/guardian.log', 'guardian started\n');
  w('deploy.log', 'deployed\n');
  w('hosts/chat-1.log', 'host started\n');
  w('desired-state.json', '{"state":"running"}');
  w('intent.json', '{"supervision":"on"}');
  w(
    'supervisor.json',
    JSON.stringify({
      version: '1',
      nodePath: 'node',
      cliPath: 'cli.js',
      env: { PATH: 'C:\\x', GH_TOKEN: MARK },
    }),
  );
  w('guardian/guardian.json', '{"schema":1}');
  w('guardian/state/memory.json', '{"starts":[]}');
  w('guardian/state/health.json', '{"condition":"ok"}');
  // What never may.
  for (const rel of [
    'credentials.dpapi',
    'credentials',
    'guardian/state/key.dpapi',
    'config.json',
    'hosts/chat-1.json',
    'hosts/chat-1.env.json',
    'hosts/chat-1.launch',
    'hosts/chat-1.spool.jsonl',
    'vault/secrets.json',
    'integrations/tokens.dpapi',
    'attachments/photo.txt',
    'sessions/transcript.jsonl',
    'env.json',
    'ingest.json',
  ])
    w(rel, MARK);
  return h;
}

describe('the diagnostics bundle', () => {
  it('holds the allowed logs and state files, and nothing from credentials, vault, chats, attachments or env files', async () => {
    const h = home();
    const { bundle, bytes } = await buildDiagnostics({
      home: h,
      cfg: null,
      apiUrl: 'https://api.test',
      guardianVersion: '1.1.0',
      processTable: async () => [
        { pid: 10, ppid: 1, cmd: `"node.exe" "${h}\\npm\\cli.js" start --token ${MARK}` },
        { pid: 11, ppid: 10, cmd: `node.exe ${h}\\supervisor\\supervisor.js` },
        { pid: 12, ppid: 1, cmd: 'notepad.exe' },
      ],
      dnsLookup: async () => ({}),
      fetchFn: (async () => new Response('ok', { status: 200 })) as typeof fetch,
      userNames: ['tester'],
    });
    const text = JSON.stringify(bundle);
    expect(text).not.toContain(MARK);
    expect(Object.keys(bundle.logs).sort()).toEqual(
      ['agent.log', 'deploy.log', 'guardian/guardian.log', 'hosts/chat-1.log', 'supervisor.log'].sort(),
    );
    expect(bundle.logs['agent.log']).toHaveLength(500); // the last 500 lines
    expect(bundle.logs['agent.log']!.at(-1)).toBe('line 799');
    expect(Object.keys(bundle.state)).not.toContain('config.json');
    expect(bundle.state['supervisor.json']).toContain('GH_TOKEN'); // names only
    // Processes: what each is, never their command lines.
    expect(bundle.processes).toEqual([
      { pid: 10, ppid: 1, name: 'agent' },
      { pid: 11, ppid: 10, name: 'supervisor' },
    ]);
    expect(bundle.network).toMatchObject({ dns: { ok: true }, https: { ok: true, status: 200 } });
    expect(bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
  });

  it('is redacted', async () => {
    const h = home();
    const secret = randomBytes(32).toString('base64url');
    writeFileSync(
      path.join(h, 'agent.log'),
      `auth PocketAgent-Device 0190c1a0-0000-7000-8000-000000000001:${secret}\nC:\\Users\\tester\\AppData\nmail a.b@example.com\n`,
    );
    const { bundle } = await buildDiagnostics({
      home: h,
      cfg: null,
      apiUrl: null,
      guardianVersion: '1',
      userNames: ['tester'],
      processTable: async () => [],
    });
    const text = JSON.stringify(bundle);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('tester');
    expect(text).not.toContain('a.b@example.com');
  });

  it('stays under 1 MB: the oldest lines of the biggest logs go first', async () => {
    const h = home();
    const big = (tag: string) =>
      Array.from({ length: 500 }, (_, i) => `${tag} ${i} ${'x'.repeat(3000)}`).join('\n');
    writeFileSync(path.join(h, 'agent.log'), big('agent'));
    writeFileSync(path.join(h, 'supervisor.log'), big('sup'));
    const { bundle, bytes } = await buildDiagnostics({
      home: h,
      cfg: null,
      apiUrl: null,
      guardianVersion: '1',
      processTable: async () => [],
    });
    expect(bytes).toBeLessThanOrEqual(DIAGNOSTICS_MAX_BYTES);
    expect(bytes).toBeGreaterThan(DIAGNOSTICS_MAX_BYTES * 0.9);
    expect(bundle.truncated['agent.log']).toBeGreaterThan(0);
    // The newest lines are kept.
    expect(bundle.logs['agent.log']!.at(-1)).toMatch(/^agent 499 /);
    expect(bundle.logs['supervisor.log']!.at(-1)).toMatch(/^sup 499 /);
    expect(bundle.logs['guardian/guardian.log']).toEqual(['guardian started']); // small logs untouched
  });

  it('the cap works on any bundle', () => {
    const b: DiagnosticsBundle = {
      schema: 1,
      generatedAt: '',
      versions: {},
      state: { a: 'y'.repeat(5000) },
      logs: { x: Array.from({ length: 100 }, () => 'z'.repeat(100)) },
      processes: [],
      disk: { freeMb: null, totalMb: null },
      network: null,
      truncated: {},
    };
    capBundle(b, 3000);
    expect(Buffer.byteLength(JSON.stringify(b))).toBeLessThanOrEqual(3000);
    expect(b.logs['x']).toEqual([]);
    expect(b.state['a']).toBeNull();
  });

  it('what leaves the PC has no user name anywhere (config paths, the state folder, versions)', async () => {
    const h = home();
    const prof = path.win32.join('C:', 'Users', 'tester');
    const { bundle } = await buildDiagnostics({
      home: h,
      cfg: {
        schema: 1,
        slot: 'a',
        version: '1',
        home: path.win32.join(prof, 'AppData', 'Roaming', 'PocketAgent'),
        nodePath: path.win32.join('C:', 'Program Files', 'nodejs', 'node.exe'),
        prefix: path.win32.join(prof, 'AppData', 'Roaming', 'npm'),
        userId: ['PC', 'tester'].join(String.fromCharCode(92)),
        supervisorTask: 'Pocket Agent',
        guardianTask: 'Pocket Agent Guardian',
        guardianAction: { command: 'conhost.exe', args: [path.win32.join(prof, 'x', 'guardian.js')] },
        supervisorAction: { command: 'conhost.exe', args: [] },
      },
      apiUrl: null,
      guardianVersion: '1',
      userNames: ['tester'],
      processTable: async () => [],
    });
    const text = diagnosticsText(bundle, ['tester']);
    expect(text).not.toMatch(/tester/i);
    expect(JSON.parse(text)).toBeTruthy(); // still a readable bundle
  });
});
