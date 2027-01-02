import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentHome } from '../src/paths.js';

describe('agentHome', () => {
  it('uses %APPDATA%\\PocketAgent on Windows', () => {
    expect(agentHome({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'C:\\Users\\u')).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\PocketAgent',
    );
  });

  it('uses XDG_CONFIG_HOME on Linux', () => {
    expect(agentHome({ XDG_CONFIG_HOME: '/x/cfg' }, 'linux', '/home/u')).toBe('/x/cfg/pocket-agent');
    expect(agentHome({}, 'linux', '/home/u')).toBe('/home/u/.config/pocket-agent');
  });

  it('honours POCKET_AGENT_HOME', () => {
    expect(agentHome({ POCKET_AGENT_HOME: os.tmpdir() }, 'win32')).toBe(path.resolve(os.tmpdir()));
  });
});

describe('cli', () => {
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
  const tsx = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [tsx, cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, POCKET_AGENT_HOME: mkdtempSync(path.join(os.tmpdir(), 'pocket-agent-test-')) },
    });

  it('prints its version', () => {
    // Exactly package.json's: a prerelease too (3.18.4-beta.go.2 failed the old X.Y.Z-only check).
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
    expect(run('--version').trim()).toBe(pkg.version);
  });

  it('reports unpaired status as JSON', () => {
    const s = JSON.parse(run('status', '--json'));
    expect(s).toMatchObject({ protocolVersion: 1, paired: false });
  });
});
