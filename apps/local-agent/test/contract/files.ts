// Names, paths and state files: what a port must compute and read exactly as the Node Guardian does.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionJournal } from '../../src/guardian/actions.js';
import { packageFingerprint, packageVersion } from '../../src/guardian/fingerprint.js';
import { guardianTaskName } from '../../src/guardian/paths.js';
import { checkTaskAction } from '../../src/guardian/trust.js';
import {
  forOlderRuntime,
  keepsChats,
  packageKnowsKeepChatsState,
  readDesiredState,
  resumeStarts,
  startsPaused,
} from '../../src/desired-state.js';
import { lockAddress, type LockRole } from '../../src/instance-lock.js';
import { readIntent } from '../../src/intent.js';
import { plain, type Fixture } from './util.js';

const withDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-contract-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// ── lock names ──

const HOMES = [
  'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent',
  'c:\\users\\TESTER\\appdata\\roaming\\pocketagent',
  'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent\\',
  'C:/Users/tester/AppData/Roaming/PocketAgent',
  'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent\\.\\',
  'C:\\Users\\tester\\AppData\\Roaming\\x\\..\\PocketAgent',
  'C:\\\\Users\\\\tester\\AppData\\Roaming\\PocketAgent',
  'D:\\pa-home',
  'C:\\Users\\Ünïcödé Ñame\\PocketAgent',
  'C:\\Users\\İstanbul\\PocketAgent',
  'C:\\Users\\ΟΔΥΣΣΕΥΣ\\PocketAgent',
  'C:\\Users\\STRASSE ẞ\\PocketAgent',
  'C:\\Users\\😀 emoji\\PocketAgent',
  '\\\\server\\share\\PocketAgent',
  'C:\\',
];

export const lockNameFixture: Fixture<{ home: string; role: LockRole }> = {
  name: 'lock-name',
  windowsOnly: true,
  describe:
    'lockAddress(home, role) on Windows: \\\\.\\pipe\\pocket-agent-<role>-<first 16 hex of sha256(utf8(lower(resolve(home))))>.',
  notes: [
    'resolve = node path.win32.resolve on an absolute path: / becomes \\, repeated separators collapse (except a leading \\\\ of a UNC path), . and .. are applied, a trailing \\ is dropped except at a drive root.',
    'lower = JavaScript String.prototype.toLowerCase (full Unicode case mapping, locale independent): "İ" becomes "i̇" (i + U+0307), final Σ becomes ς. Go strings.ToLower differs on both.',
  ],
  inputs: () =>
    HOMES.flatMap((home) =>
      (['agent', 'supervisor', 'guardian', 'update'] as const).map((role) => ({
        name: `${role} ${home}`,
        input: { home, role },
      })),
    ),
  evaluate: ({ home, role }) => ({
    address: lockAddress(home, role, 'win32'),
    resolvedLower: path.resolve(home).toLowerCase(),
  }),
};

export const taskNameFixture: Fixture<{ home: string; defaultHome: string }> = {
  name: 'task-name',
  windowsOnly: true,
  describe:
    'guardianTaskName(home, defaultHome): "Pocket Agent Guardian" for the default home, else "Pocket Agent Guardian <first 8 hex of sha256(lower(resolve(home)))>". Same resolve/lower as lock-name.',
  inputs: () => {
    const def = 'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent';
    return HOMES.map((home) => ({ name: home, input: { home, defaultHome: def } }));
  },
  evaluate: ({ home, defaultHome }) => guardianTaskName(home, defaultHome),
};

// ── package fingerprint ──

interface Tree {
  /** relative path (with /) → file content (utf8), or null for a directory. */
  files: Record<string, string | null>;
}
const pkg = (version: string) => JSON.stringify({ name: '@mrcodium/pocket-agent', version });

export const fingerprintFixture: Fixture<Tree> = {
  name: 'fingerprint',
  windowsOnly: true,
  describe:
    'packageFingerprint(dir) and packageVersion(dir) for small package trees. sha256 over, for each file in order: utf8(rel) 0x00 bytes 0x00. ' +
    'Order: package.json; then every regular file directly in dist/ (sorted); then node_modules/.package-lock.json if present. null when dist/cli.js is missing or anything can not be read.',
  notes: [
    'rel uses the OS separator: on Windows "dist\\cli.js" and "node_modules\\.package-lock.json" (path.join). That is why this fixture is Windows-only.',
    'Sorting is JavaScript Array.prototype.sort on strings: UTF-16 code unit order, not UTF-8 byte order (they differ for characters above U+FFFF vs U+E000–U+FFFF).',
    'Directories inside dist/ are skipped; files in subfolders of dist/ are not hashed.',
  ],
  inputs: (): Array<{ name: string; input: Tree }> => [
    { name: 'minimal', input: { files: { 'package.json': pkg('3.18.2'), 'dist/cli.js': 'console.log(1)' } } },
    {
      name: 'several dist files and a lock',
      input: {
        files: {
          'package.json': pkg('3.18.2'),
          'dist/cli.js': 'cli',
          'dist/supervisor.js': 'sup',
          'dist/guardian.js': 'g',
          'dist/Zeta.js': 'upper sorts first',
          'node_modules/.package-lock.json': '{"lockfileVersion":3}',
        },
      },
    },
    {
      name: 'subfolder of dist is skipped',
      input: {
        files: {
          'package.json': pkg('3.18.2'),
          'dist/cli.js': 'cli',
          'dist/chunks': null,
          'dist/chunks/a.js': 'not hashed',
        },
      },
    },
    {
      name: 'UTF-16 sort order',
      input: {
        files: {
          'package.json': pkg('1.0.0'),
          'dist/cli.js': 'c',
          'dist/\uFF5E.js': 'fullwidth tilde',
          'dist/😀.js': 'emoji',
        },
      },
    },
    { name: 'no cli.js', input: { files: { 'package.json': pkg('3.18.2'), 'dist/other.js': 'x' } } },
    { name: 'no dist', input: { files: { 'package.json': pkg('3.18.2') } } },
    { name: 'no package.json', input: { files: { 'dist/cli.js': 'x' } } },
    {
      name: 'version not a string',
      input: { files: { 'package.json': '{"version":3}', 'dist/cli.js': 'x' } },
    },
    { name: 'package.json not JSON', input: { files: { 'package.json': '{', 'dist/cli.js': 'x' } } },
    {
      name: 'CRLF and BOM bytes are hashed as they are',
      input: { files: { 'package.json': `\uFEFF${pkg('3.18.2')}\r\n`, 'dist/cli.js': 'a\r\nb' } },
    },
  ],
  evaluate: ({ files }) =>
    withDir((dir) => {
      for (const [rel, content] of Object.entries(files)) {
        const p = path.join(dir, ...rel.split('/'));
        if (content === null) mkdirSync(p, { recursive: true });
        else {
          mkdirSync(path.dirname(p), { recursive: true });
          writeFileSync(p, content, 'utf8');
        }
      }
      return { fingerprint: packageFingerprint(dir), version: packageVersion(dir) };
    }),
};

// ── Task Scheduler actions ──

interface TaskInput {
  action: unknown;
  nodePath: string;
  home: string;
  systemRoot: string;
  /** currentRuntimeNodePath(home): the verified runtime's node, if any. */
  runtimeNodePath?: string | null;
}
export const checkTaskActionFixture: Fixture<TaskInput> = {
  name: 'check-task-action',
  windowsOnly: true,
  describe:
    'checkTaskAction(action, {nodePath, home, runtimeNodePath}, systemRoot): {ok:true} or {ok:false, reason}. Paths compare after win32 resolve, trailing separators dropped, lower case.',
  notes: [
    'Two shapes: conhost --headless <nodePath> <script in a slot or the supervisor folder> [args], or the native Guardian <home>\\guardian\\slot-a|slot-b\\guardian.exe with exactly --home <home> (no node).',
    'A node under <home>\\runtime is accepted only when it is runtimeNodePath (the verified current runtime, runtime.json); a node elsewhere is what guardian on wrote, as before. runtimeNodePath absent = null.',
  ],
  inputs: () => {
    const home = 'C:\\Users\\tester\\AppData\\Roaming\\PocketAgent';
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
    const sys = 'C:\\Windows';
    const conhost = 'C:\\Windows\\System32\\conhost.exe';
    const g = `${home}\\guardian\\slot-a\\guardian.js`;
    const c: Array<{ name: string; input: TaskInput }> = [];
    const add = (name: string, action: unknown, over: Partial<TaskInput> = {}) =>
      c.push({ name, input: { action, nodePath, home, systemRoot: sys, ...over } });
    add('ok: guardian slot-a', { command: conhost, args: ['--headless', nodePath, g, '--home', home] });
    add('ok: guardian slot-b', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\guardian\\slot-b\\guardian.js`, '--home', home],
    });
    add('ok: supervisor', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\supervisor\\supervisor.js`],
    });
    add('ok: case and slashes differ', {
      command: 'c:/windows/system32/CONHOST.EXE',
      args: ['--headless', 'c:/program files/NODEJS/node.exe', g.toUpperCase().replace(/\\/g, '/')],
    });
    add(
      'ok: other SystemRoot',
      { command: 'D:\\WIN\\System32\\conhost.exe', args: ['--headless', nodePath, g] },
      { systemRoot: 'D:\\WIN' },
    );
    add('no action', undefined);
    add('args not an array', { command: conhost, args: 'x' });
    add('command not conhost', {
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['--headless', nodePath, g],
    });
    add('conhost elsewhere', { command: 'C:\\Temp\\conhost.exe', args: ['--headless', nodePath, g] });
    add('not headless', { command: conhost, args: ['--minimized', nodePath, g] });
    add('other node', { command: conhost, args: ['--headless', 'C:\\Temp\\node.exe', g] });
    add('no script', { command: conhost, args: ['--headless', nodePath] });
    add('empty script', { command: conhost, args: ['--headless', nodePath, ''] });
    add('script outside', { command: conhost, args: ['--headless', nodePath, 'C:\\Temp\\evil.js'] });
    add('script in guardian state (not a slot)', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\guardian\\state\\x.js`],
    });
    add('script in guardian dir root', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\guardian\\guardian.js`],
    });
    add('slot-x is accepted (prefix slot-)', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\guardian\\slot-x\\guardian.js`],
    });
    add('dot-dot escaping a slot', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\guardian\\slot-a\\..\\..\\..\\evil.js`],
    });
    add('supervisor folder lookalike', {
      command: conhost,
      args: ['--headless', nodePath, `${home}\\supervisor-evil\\x.js`],
    });
    add('newline in an extra argument', {
      command: conhost,
      args: ['--headless', nodePath, g, '--home', 'x\ny'],
    });
    add('extra argument not a string', { command: conhost, args: ['--headless', nodePath, g, 7] });
    // The native Guardian (G4 slots): guardian.exe --home <home>, no console host, no node.
    const exe = (slot: string) => `${home}\\guardian\\${slot}\\guardian.exe`;
    add('ok: native guardian slot-a', { command: exe('slot-a'), args: ['--home', home] });
    add('ok: native guardian slot-b', { command: exe('slot-b'), args: ['--home', home] });
    add('ok: native, case and slashes differ', {
      command: exe('slot-a').toUpperCase().replace(/\\/g, '/'),
      args: ['--home', `${home.toLowerCase()}\\`],
    });
    add('ok: native, dot-dot resolving into a slot', {
      command: `${home}\\guardian\\slot-a\\..\\slot-b\\guardian.exe`,
      args: ['--home', home],
    });
    add('native: slot-x refused', { command: exe('slot-x'), args: ['--home', home] });
    add('native: guardian dir root refused', {
      command: `${home}\\guardian\\guardian.exe`,
      args: ['--home', home],
    });
    add('native: guardian state refused', {
      command: `${home}\\guardian\\state\\guardian.exe`,
      args: ['--home', home],
    });
    add('native: another home', {
      command: exe('slot-a'),
      args: ['--home', 'C:\\Users\\other\\PocketAgent'],
    });
    add('native: no arguments', { command: exe('slot-a'), args: [] });
    add('native: --home without a value', { command: exe('slot-a'), args: ['--home'] });
    add('native: an extra argument', { command: exe('slot-a'), args: ['--home', home, '--debug'] });
    add('native: another flag', { command: exe('slot-a'), args: ['--self-test', home] });
    add('native: home not a string', { command: exe('slot-a'), args: ['--home', 7] });
    add('native: outside the home', {
      command: 'C:\\Temp\\guardian\\slot-a\\guardian.exe',
      args: ['--home', home],
    });
    add('native: through conhost', { command: conhost, args: ['--headless', exe('slot-a'), '--home', home] });
    add('native: another name in a slot', {
      command: `${home}\\guardian\\slot-a\\evil.exe`,
      args: ['--home', home],
    });
    // A provisioned Node runtime: under <home>\runtime only the verified current one.
    const rt = (v: string) => `${home}\\runtime\\node-${v}-win32-x64\\node.exe`;
    const sup = `${home}\\supervisor\\supervisor.js`;
    add(
      'ok: runtime node is the verified current runtime',
      { command: conhost, args: ['--headless', rt('24.12.0'), sup] },
      { nodePath: rt('24.12.0'), runtimeNodePath: rt('24.12.0') },
    );
    add(
      'ok: runtime node, case and slashes differ',
      { command: conhost, args: ['--headless', rt('24.12.0').toUpperCase().replace(/\\/g, '/'), sup] },
      { nodePath: rt('24.12.0'), runtimeNodePath: rt('24.12.0').toLowerCase() },
    );
    add(
      'runtime node without a verified runtime',
      { command: conhost, args: ['--headless', rt('24.12.0'), sup] },
      { nodePath: rt('24.12.0') },
    );
    add(
      'runtime node with runtimeNodePath null',
      { command: conhost, args: ['--headless', rt('24.12.0'), sup] },
      { nodePath: rt('24.12.0'), runtimeNodePath: null },
    );
    add(
      'runtime node not the current one',
      { command: conhost, args: ['--headless', rt('24.11.0'), sup] },
      { nodePath: rt('24.11.0'), runtimeNodePath: rt('24.12.0') },
    );
    add(
      'runtime: another binary in the runtime folder',
      { command: conhost, args: ['--headless', `${home}\\runtime\\evil.exe`, sup] },
      { nodePath: `${home}\\runtime\\evil.exe`, runtimeNodePath: rt('24.12.0') },
    );
    add(
      'ok: system node while a runtime is recorded (switched back)',
      { command: conhost, args: ['--headless', nodePath, sup] },
      { runtimeNodePath: rt('24.12.0') },
    );
    add(
      'runtime: guardian.json nodePath differs from the task node',
      { command: conhost, args: ['--headless', rt('24.12.0'), sup] },
      { runtimeNodePath: rt('24.12.0') },
    );
    return c;
  },
  evaluate: ({ action, nodePath, home, systemRoot, runtimeNodePath }) =>
    checkTaskAction(
      action as { command: string; args: string[] } | undefined,
      { nodePath, home, runtimeNodePath: runtimeNodePath ?? null },
      systemRoot,
    ),
};

// ── desired-state.json and intent.json ──

interface StateInput {
  /** desired-state.json's text, or null for no file. */
  file: string | null;
  now: number;
}
const T = Date.parse('2026-12-27T10:00:00.000Z');
export const desiredStateFixture: Fixture<StateInput> = {
  name: 'desired-state',
  describe:
    'For a desired-state.json text: read = readDesiredState, keepsChats, startsPaused(read, now); ' +
    'afterForOlderRuntime = {rewrote, file (parsed JSON or null)} after forOlderRuntime; afterResumeStarts = the parsed file after resumeStarts (on a fresh copy).',
  notes: [
    'stopped-keep-chats on disk reads as {state:"stopped", reason:"user_stop", keepChats:true} with the other fields kept.',
    'Missing, unreadable or unknown state reads as {state:"running", at:"1970-01-01T00:00:00.000Z"}.',
    'Written files are JSON.stringify(state, null, 2); compare them as parsed JSON.',
  ],
  inputs: () => {
    const c: Array<{ name: string; input: StateInput }> = [];
    const add = (name: string, file: string | null, now = T) => c.push({ name, input: { file, now } });
    const j = (o: object) => JSON.stringify(o, null, 2);
    add('no file', null);
    add('not JSON', '{');
    add('empty', '');
    add('running', j({ state: 'running', reason: 'start', at: '2026-12-27T09:00:00.000Z' }));
    add('stopped user', j({ state: 'stopped', reason: 'user_stop', at: '2026-12-27T09:00:00.000Z' }));
    add(
      'stopped keep chats (new form)',
      j({
        state: 'stopped-keep-chats',
        reason: 'user_stop',
        at: '2026-12-27T09:00:00.000Z',
        keepChats: true,
      }),
    );
    add(
      'stopped keep chats, reason missing',
      j({ state: 'stopped-keep-chats', at: '2026-12-27T09:00:00.000Z' }),
    );
    add(
      'stopped keep chats (legacy form)',
      j({ state: 'stopped', reason: 'user_stop', keepChats: true, at: '2026-12-27T09:00:00.000Z' }),
    );
    add(
      'keepChats on a disconnect does not keep',
      j({ state: 'stopped', reason: 'disconnect', keepChats: true, at: '2026-12-27T09:00:00.000Z' }),
    );
    add('unknown state', j({ state: 'paused', at: '2026-12-27T09:00:00.000Z' }));
    add('state not a string', j({ state: 1 }));
    add(
      'paused until later',
      j({ state: 'running', at: '2026-12-27T09:00:00.000Z', pauseUntil: '2026-12-27T10:05:00.000Z' }),
    );
    add(
      'paused until earlier',
      j({ state: 'running', at: '2026-12-27T09:00:00.000Z', pauseUntil: '2026-12-27T09:55:00.000Z' }),
    );
    add(
      'paused until exactly now',
      j({ state: 'running', at: '2026-12-27T09:00:00.000Z', pauseUntil: '2026-12-27T10:00:00.000Z' }),
    );
    add(
      'keep-chats stop paused (new form)',
      j({
        state: 'stopped-keep-chats',
        reason: 'user_stop',
        keepChats: true,
        at: '2026-12-27T09:00:00.000Z',
        pauseUntil: '2026-12-27T10:05:00.000Z',
      }),
    );
    add(
      'keep-chats stop paused (legacy form)',
      j({
        state: 'stopped',
        reason: 'user_stop',
        keepChats: true,
        at: '2026-12-27T09:00:00.000Z',
        pauseUntil: '2026-12-27T10:05:00.000Z',
      }),
    );
    add(
      'restart request kept',
      j({
        state: 'running',
        reason: 'restart',
        at: '2026-12-27T09:00:00.000Z',
        restart: { id: 'r1', at: '2026-12-27T09:00:00.000Z' },
      }),
    );
    return c;
  },
  evaluate: ({ file, now }) =>
    withDir((dir) => {
      const f = path.join(dir, 'desired-state.json');
      const put = () => {
        rmSync(f, { force: true });
        if (file !== null) writeFileSync(f, file, 'utf8');
      };
      const parsed = () => {
        try {
          return JSON.parse(readFileSync(f, 'utf8')) as unknown;
        } catch {
          return null;
        }
      };
      put();
      const read = readDesiredState(dir);
      const out: Record<string, unknown> = {
        read: plain(read),
        keepsChats: keepsChats(read),
        startsPaused: startsPaused(read, now),
      };
      const rewrote = forOlderRuntime(dir);
      out['afterForOlderRuntime'] = { rewrote, file: parsed() };
      put();
      resumeStarts(dir);
      out['afterResumeStarts'] = parsed();
      return out;
    }),
};

export const intentFixture: Fixture<{ file: string | null }> = {
  name: 'intent',
  describe:
    'readIntent for an intent.json text (null: no file). Only "on"/"off" values are kept; updatedAt only if a string.',
  inputs: () =>
    [
      ['no file', null],
      ['not JSON', '{'],
      [
        'all on',
        '{"supervision":"on","guardian":"on","guardianActions":"on","updatedAt":"2026-12-27T09:00:00.000Z"}',
      ],
      ['mixed', '{"supervision":"off","guardian":"on"}'],
      ['bad values dropped', '{"supervision":"ON","guardian":true,"guardianActions":"yes","updatedAt":5}'],
      ['null JSON', 'null'],
      ['unknown fields dropped', '{"guardian":"on","other":"x"}'],
    ].map(([name, file]) => ({ name: name!, input: { file: file ?? null } })),
  evaluate: ({ file }) =>
    withDir((dir) => {
      if (file !== null) writeFileSync(path.join(dir, 'intent.json'), file, 'utf8');
      return plain(readIntent(dir));
    }),
};

export const keepChatsPackageFixture: Fixture<{ files: Record<string, string> }> = {
  name: 'knows-keep-chats',
  describe:
    'packageKnowsKeepChatsState(dir): true only if dist/cli.js, dist/supervisor.js and dist/guardian.js all contain "stopped-keep-chats".',
  inputs: (): Array<{ name: string; input: { files: Record<string, string> } }> => [
    {
      name: 'all three',
      input: {
        files: {
          'cli.js': 'x stopped-keep-chats',
          'supervisor.js': '"stopped-keep-chats"',
          'guardian.js': 'stopped-keep-chats',
        },
      },
    },
    {
      name: 'guardian missing',
      input: { files: { 'cli.js': 'stopped-keep-chats', 'supervisor.js': 'stopped-keep-chats' } },
    },
    {
      name: 'one without',
      input: {
        files: {
          'cli.js': 'stopped-keep-chats',
          'supervisor.js': 'stopped',
          'guardian.js': 'stopped-keep-chats',
        },
      },
    },
  ],
  evaluate: ({ files }) =>
    withDir((dir) => {
      mkdirSync(path.join(dir, 'dist'));
      for (const [n, t] of Object.entries(files)) writeFileSync(path.join(dir, 'dist', n), t, 'utf8');
      return packageKnowsKeepChatsState(dir);
    }),
};

// ── the action journal ──

type JournalOp =
  | { op: 'started'; actionId: string; type: string }
  | { op: 'outcome'; actionId: string; outcome: 'done' | 'failed' | 'refused'; detail: string }
  | { op: 'acked' | 'resend'; actionId: string }
  | { op: 'dropped'; actionId: string; why: string }
  | { op: 'recoverInterrupted' };
interface JournalInput {
  /** actions.jsonl's text when the Guardian starts (null: none). */
  file: string | null;
  /** Each op runs at now = startMs + index * 1000. */
  startMs: number;
  ops: JournalOp[];
}
const ID = (n: number) => `0190c1a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

export const journalFixture: Fixture<JournalInput> = {
  name: 'journal',
  describe:
    'ActionJournal replay. Load file, run ops (now = startMs + i*1000), then report: seen (per id in the file and the ops), pending(), recent(10), ' +
    'the ids recoverInterrupted returned (per op), and the file lines appended (parsed JSON).',
  notes: [
    'A line that is not JSON (a torn write) or has no string actionId is skipped.',
    'Records: started sets type/started; outcome sets outcome and clears done; acked and dropped set done; last = max(at).',
    'outcome.detail is cut with JavaScript String.slice(0, 500): UTF-16 code units, so a surrogate pair can be split; JSON.stringify then writes a lone surrogate as \\udXXX.',
    'Compaction (files over 256 KiB) is not covered here.',
  ],
  inputs: () => {
    const line = (o: object) => JSON.stringify(o);
    const s = 1_800_000_000_000;
    return [
      {
        name: 'empty',
        input: {
          file: null,
          startMs: s,
          ops: [
            { op: 'started', actionId: ID(1), type: 'restart' },
            { op: 'outcome', actionId: ID(1), outcome: 'done', detail: 'restarted' },
          ],
        },
      },
      {
        name: 'died mid-action: failed, never run again',
        input: {
          file: `${line({ kind: 'started', actionId: ID(2), type: 'stop', at: s - 5000 })}\n`,
          startMs: s,
          ops: [{ op: 'recoverInterrupted' }],
        },
      },
      {
        name: 'torn last line and junk',
        input: {
          file: `${line({ kind: 'started', actionId: ID(3), type: 'status', at: s - 9000 })}\n${line({ kind: 'outcome', actionId: ID(3), outcome: 'done', detail: 'ok', at: s - 8000 })}\nnot json\n${line({ kind: 'acked', at: s })}\n{"kind":"acked","actionId":"${ID(3)}","at":`,
          startMs: s,
          ops: [{ op: 'recoverInterrupted' }],
        },
      },
      {
        name: 'acked result is not pending; resend makes it pending again',
        input: {
          file: [
            line({ kind: 'started', actionId: ID(4), type: 'restart', at: s - 9000 }),
            line({ kind: 'outcome', actionId: ID(4), outcome: 'done', detail: 'ok', at: s - 8000 }),
            line({ kind: 'acked', actionId: ID(4), at: s - 7000 }),
          ].join('\n'),
          startMs: s,
          ops: [{ op: 'resend', actionId: ID(4) }],
        },
      },
      {
        name: 'resend of an unfinished action does nothing',
        input: {
          file: null,
          startMs: s,
          ops: [
            { op: 'started', actionId: ID(5), type: 'stop' },
            { op: 'resend', actionId: ID(5) },
          ],
        },
      },
      {
        name: 'dropped (forged or for another PC) is done',
        input: {
          file: null,
          startMs: s,
          ops: [
            { op: 'outcome', actionId: ID(6), outcome: 'refused', detail: ACTIONS_OFF_TEXT },
            { op: 'dropped', actionId: ID(6), why: 'expired' },
          ],
        },
      },
      {
        name: 'pending order is oldest first; recent is newest first',
        input: {
          file: null,
          startMs: s,
          ops: [
            { op: 'outcome', actionId: ID(9), outcome: 'done', detail: 'a' },
            { op: 'outcome', actionId: ID(7), outcome: 'failed', detail: 'b' },
            { op: 'outcome', actionId: ID(8), outcome: 'refused', detail: 'c' },
            { op: 'acked', actionId: ID(7) },
          ],
        },
      },
      {
        name: 'detail cut at 500 UTF-16 units (splits an emoji)',
        input: {
          file: null,
          startMs: s,
          ops: [{ op: 'outcome', actionId: ID(10), outcome: 'failed', detail: `${'x'.repeat(499)}😀tail` }],
        },
      },
      {
        name: 'detail of exactly 500 with non-ASCII',
        input: {
          file: null,
          startMs: s,
          ops: [{ op: 'outcome', actionId: ID(11), outcome: 'failed', detail: 'é'.repeat(520) }],
        },
      },
      {
        name: 'last is the max at, even out of order in the file',
        input: {
          file: [
            line({ kind: 'outcome', actionId: ID(12), outcome: 'done', detail: 'x', at: s - 1000 }),
            line({ kind: 'started', actionId: ID(12), type: 'status', at: s - 5000 }),
          ].join('\n'),
          startMs: s,
          ops: [],
        },
      },
    ];
  },
  evaluate: ({ file, startMs, ops }) =>
    withDir((dir) => {
      const f = path.join(dir, 'actions.jsonl');
      if (file !== null) writeFileSync(f, file, 'utf8');
      let now = startMs;
      const j = new ActionJournal(f, () => now);
      const before = file === null ? '' : readFileSync(f, 'utf8');
      const recovered: string[][] = [];
      ops.forEach((o, i) => {
        now = startMs + i * 1000;
        if (o.op === 'started') j.started(o.actionId, o.type);
        else if (o.op === 'outcome') j.outcome(o.actionId, { outcome: o.outcome, detail: o.detail });
        else if (o.op === 'acked') j.acked(o.actionId);
        else if (o.op === 'resend') j.resend(o.actionId);
        else if (o.op === 'dropped') j.dropped(o.actionId, o.why);
        else recovered.push(j.recoverInterrupted());
      });
      let after = '';
      try {
        after = readFileSync(f, 'utf8');
      } catch {
        /* none */
      }
      const appended = after
        .slice(before.length)
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as unknown);
      const ids = [
        ...new Set([
          ...Array.from({ length: 20 }, (_, n) => ID(n)),
          ...ops.flatMap((o) => ('actionId' in o ? [o.actionId] : [])),
        ]),
      ];
      return plain({
        seen: ids.filter((id) => j.seen(id)),
        pending: j.pending(),
        recent: j.recent(10),
        recovered,
        appended,
      });
    }),
};
const ACTIONS_OFF_TEXT = 'remote actions are off on this PC';
