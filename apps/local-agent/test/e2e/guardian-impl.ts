// Which Guardian the e2e suites run: the Node one (default) or the native Go one.
//
//   GUARDIAN_IMPL=go GUARDIAN_GO_BINARY=<guardian.exe> node scripts/e2e.mjs --suites guardian-e2e,...
//
// Build the binary first: cd apps/guardian-go && go build -o <dir>\guardian.exe ./cmd/guardian
// The runtime under test must be built from this branch (it installs the Go Guardian and its
// supervisor restores the native task).
import { existsSync } from 'node:fs';
import path from 'node:path';

export const GUARDIAN_IMPL: 'node' | 'go' = process.env['GUARDIAN_IMPL'] === 'go' ? 'go' : 'node';
export const GO = GUARDIAN_IMPL === 'go';
const BINARY = process.env['GUARDIAN_GO_BINARY'];

if (GO && (!BINARY || !existsSync(BINARY)))
  throw new Error('GUARDIAN_IMPL=go needs GUARDIAN_GO_BINARY=<path to a guardian.exe built from apps/guardian-go>');

/** The CLI arguments that turn the suite's Guardian on. */
export const guardianOn = (): string[] =>
  GO ? ['guardian', 'on', '--impl', 'go', '--binary', path.resolve(BINARY!)] : ['guardian', 'on'];

/** The file the Guardian's task runs: its own copy, outside the npm install. */
export const guardianProgram = (home: string): string =>
  GO
    ? path.join(home, 'guardian', 'slot-b', 'guardian.exe')
    : path.join(home, 'guardian', 'slot-a', 'guardian.js');

/** A PowerShell filter for this home's Guardian processes (node + guardian.js, or guardian.exe). */
export const guardianProcessFilter = (home: string): string =>
  GO
    ? `$_.Name -eq 'guardian.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${home}')`
    : `$_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${home}') -and $_.CommandLine -match 'guardian\\.js'`;

/** This home's supervisor (always node + supervisor.js) and its Guardian, as one PowerShell filter. */
export const supervisorAndGuardianFilter = (home: string): string =>
  `(${guardianProcessFilter(home)}) -or ($_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${home}') -and $_.CommandLine -match 'supervisor\\.js')`;
