// Regression (30 Dec 2026): a live test's `pocket-agent connect` with only POCKET_AGENT_HOME set
// (no CLAUDE_CONFIG_DIR) rewrote the user's real ~/.claude/settings.json hooks to point at the
// test install, which was then deleted: every Claude Code session on the PC failed its hooks.
// An isolated home may no longer write the shared settings; the user's default home still does.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installHooks,
  relayCommand,
  SharedSettingsRefused,
  sharedSettingsRefusal,
} from '../src/providers/claude-code/install.js';

let dir: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ['USERPROFILE', 'HOME', 'APPDATA', 'CLAUDE_CONFIG_DIR', 'POCKET_AGENT_HOME', 'XDG_CONFIG_HOME'];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pa-hooks-iso-'));
  for (const k of KEYS) saved[k] = process.env[k];
  // A fake user profile: os.homedir() and the default home follow these.
  process.env['USERPROFILE'] = dir;
  process.env['HOME'] = dir;
  process.env['APPDATA'] = path.join(dir, 'AppData', 'Roaming');
  process.env['XDG_CONFIG_HOME'] = path.join(dir, '.config');
  delete process.env['CLAUDE_CONFIG_DIR'];
  delete process.env['POCKET_AGENT_HOME'];
});
afterEach(() => {
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
  rmSync(dir, { recursive: true, force: true });
});

const shared = () => path.join(os.homedir(), '.claude', 'settings.json');
const defaultHome = () =>
  process.platform === 'win32'
    ? path.join(process.env['APPDATA']!, 'PocketAgent')
    : process.platform === 'darwin'
      ? path.join(dir, 'Library', 'Application Support', 'PocketAgent')
      : path.join(process.env['XDG_CONFIG_HOME']!, 'pocket-agent');
const cmd = (home: string) => relayCommand(process.execPath, path.join(dir, 'pkg', 'dist', 'hook-relay.js'), home);

describe('the shared Claude Code settings belong to the default home', () => {
  it("the user's default home may install its hooks there (production)", async () => {
    expect(sharedSettingsRefusal(shared(), cmd(defaultHome()))).toBeNull();
    const r = await installHooks(shared(), cmd(defaultHome()));
    expect(r.events.length).toBe(12);
    expect(readFileSync(shared(), 'utf8')).toContain('--pocket-agent-hook');
  });

  it('an isolated home (a test install) is refused, and the file is left exactly as it was', async () => {
    mkdirSync(path.dirname(shared()), { recursive: true });
    const before = JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: cmd(defaultHome()) }] }] } });
    writeFileSync(shared(), before);
    const testHome = path.join(dir, 'Temp', 'pa-live-abc123', 'home');
    expect(sharedSettingsRefusal(shared(), cmd(testHome))).toMatch(/CLAUDE_CONFIG_DIR/);
    await expect(installHooks(shared(), cmd(testHome))).rejects.toBeInstanceOf(SharedSettingsRefused);
    expect(readFileSync(shared(), 'utf8')).toBe(before);
  });

  it('an isolated home with its own Claude config (CLAUDE_CONFIG_DIR, as the e2e suites do) may', async () => {
    const testHome = path.join(dir, 'Temp', 'pa-e2e-xyz', 'home');
    process.env['CLAUDE_CONFIG_DIR'] = path.join(dir, 'Temp', 'pa-e2e-xyz', 'profile', '.claude');
    const own = path.join(process.env['CLAUDE_CONFIG_DIR'], 'settings.json');
    expect(sharedSettingsRefusal(own, cmd(testHome))).toBeNull();
    await installHooks(own, cmd(testHome));
    expect(readFileSync(own, 'utf8')).toContain(testHome.replaceAll('\\', '/'));
  });

  it('an explicit settings file other than the shared one is not refused (`hooks install --settings`)', () => {
    expect(sharedSettingsRefusal(path.join(dir, 'elsewhere', 'settings.json'), cmd(path.join(dir, 'other')))).toBeNull();
  });

  it('a command without a --home (not ours) is never refused here', () => {
    expect(sharedSettingsRefusal(shared(), 'node something.js')).toBeNull();
  });
});
